import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { Worker } from "node:worker_threads";
import { createAudioResource, StreamType, type AudioResource } from "@discordjs/voice";
import { RELAY_PCM_BYTES } from "../shared/openaiDiscordRelay";

const FRAME_BYTES = 3_840;
const FRAMES_PER_BATCH = 10;
const MAX_BUFFER_FRAMES = 60; // 1.2 seconds, including in-flight encoding.
const MAX_PENDING_BATCHES = 3;
const STARVATION_FRAMES = 60;
const ACK_TIMEOUT_MS = 2_000;

// Inline CommonJS survives the single-file server build. This worker owns one
// encoder for its entire lifetime; batches have no fades, padding or new codec.
const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const Opus = require(workerData.codecPath);
let encoder;
try {
  encoder = new Opus(48000, 2, Opus.Application.VOIP);
  encoder.encoderCTL(4002, 64000);
  encoder.encoderCTL(4010, 5);
  encoder.encoderCTL(4012, 1);
  encoder.encoderCTL(4014, 5);
  // Cache real encoded silence for synchronous, timed underrun reads. It is
  // never prepended/appended to a batch or placed in the speech packet queue.
  const silence = Buffer.from(encoder.encode(Buffer.alloc(3840), 960));
  parentPort.postMessage({ type: 'ready', silence });
  parentPort.on('message', ({ id, pcm }) => {
    try {
      const bytes = Buffer.from(pcm);
      if (bytes.length !== 38400) throw new Error('invalid batch');
      const packets = [];
      for (let offset = 0; offset < bytes.length; offset += 3840) {
        packets.push(Buffer.from(encoder.encode(bytes.subarray(offset, offset + 3840), 960)));
      }
      parentPort.postMessage({ type: 'batch', id, packets });
    } catch {
      parentPort.postMessage({ type: 'failure' });
    }
  });
} catch {
  parentPort.postMessage({ type: 'failure' });
}
`;

type Pending = { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type Options = {
  onPlayable: (resource: AudioResource) => void;
  onFailure: (message: string) => void;
};

/** No provider calls, PCM persistence or audio logging. The Discord player's
 * existing 20ms clock is the sole consumer; Node stream prefetch cannot drain
 * the queue or fabricate underrun frames ahead of that clock. */
export class OpenaiDiscordAudio {
  readonly ready: Promise<void>;
  resource: AudioResource | undefined;
  silenceFrames = 0;
  private worker: Worker;
  private packets: Buffer[] = [];
  private pending = new Map<number, Pending>();
  private nextBatch = 0;
  private nextAck = 0;
  private silence: Buffer | undefined;
  private consecutiveSilence = 0;
  private closed = false;
  private closing: Promise<void> | undefined;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readyTimer: NodeJS.Timeout;

  constructor(private options: Options) {
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    // A Stop may arrive before a caller has attached its ready handler.
    void this.ready.catch(() => undefined);
    this.worker = new Worker(workerSource, {
      eval: true, execArgv: [],
      workerData: { codecPath: createRequire(import.meta.url).resolve("opusscript") },
    });
    this.readyTimer = setTimeout(() => this.fail("Discord relay encoder setup timed out."), ACK_TIMEOUT_MS);
    this.worker.on("message", (message: { type: string; silence?: Uint8Array; id?: number; packets?: Uint8Array[] }) => {
      if (this.closed) return;
      if (message.type === "ready" && !this.silence && message.silence?.length) {
        this.silence = Buffer.from(message.silence);
        clearTimeout(this.readyTimer);
        this.readyResolve();
        return;
      }
      if (message.type !== "batch" || message.id !== this.nextAck || !message.packets
        || message.packets.length !== FRAMES_PER_BATCH
        || message.packets.some(packet => !packet.length || packet.length > 1_275)) {
        this.fail("Discord relay encoder failed.");
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) { this.fail("Discord relay encoder failed."); return; }
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      this.nextAck += 1;
      this.packets.push(...message.packets.map(packet => Buffer.from(packet)));
      if (!this.resource && this.packets.length >= 20) this.startResource();
      if (this.closed) pending.reject(new Error("Discord relay has stopped."));
      else pending.resolve();
    });
    this.worker.on("error", () => this.fail("Discord relay encoder failed."));
    this.worker.on("exit", () => { if (!this.closed) this.fail("Discord relay encoder stopped unexpectedly."); });
  }

  get bufferedMs() { return (this.packets.length + this.pending.size * FRAMES_PER_BATCH) * 20; }

  append(pcm: Buffer): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Discord relay has stopped."));
    if (!this.silence) return Promise.reject(new Error("Discord relay encoder is not ready."));
    if (!Buffer.isBuffer(pcm) || pcm.length !== RELAY_PCM_BYTES || pcm.length % FRAME_BYTES !== 0) {
      this.fail("Discord relay received an invalid audio batch.");
      return Promise.reject(new Error("Discord relay received an invalid audio batch."));
    }
    if (this.pending.size >= MAX_PENDING_BATCHES || this.bufferedMs + 200 > MAX_BUFFER_FRAMES * 20) {
      this.fail("Discord relay audio backlog exceeded the safe limit.");
      return Promise.reject(new Error("Discord relay audio backlog exceeded the safe limit."));
    }
    const id = this.nextBatch++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail("Discord relay audio encoding timed out."), ACK_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try { this.worker.postMessage({ id, pcm }); }
      catch { this.fail("Discord relay encoder failed."); }
    });
  }

  private startResource() {
    // The empty, open stream supplies lifecycle/readability, not a prefetch
    // pipeline. read() below is called exactly once per timed Discord frame.
    const stream = new Readable({ objectMode: true, highWaterMark: 1, read() {} });
    const resource = createAudioResource(stream, { inputType: StreamType.Opus, silencePaddingFrames: 0 });
    resource.started = true;
    resource.read = () => {
      if (this.closed || resource.ended) return null;
      const packet = this.packets.shift();
      if (packet) {
        this.consecutiveSilence = 0;
        resource.playbackDuration += 20;
        return packet;
      }
      this.silenceFrames += 1;
      this.consecutiveSilence += 1;
      if (this.consecutiveSilence >= STARVATION_FRAMES) {
        this.fail("Discord relay audio stopped arriving.");
        return null;
      }
      resource.playbackDuration += 20;
      return this.silence!;
    };
    this.resource = resource;
    try { this.options.onPlayable(resource); }
    catch { this.fail("Discord relay player could not start."); }
  }

  private fail(message: string) {
    if (this.closed) return;
    // Close first so callbacks, worker exits and late acks are inert.
    void this.close();
    this.options.onFailure(message);
  }

  /** Resource destruction is synchronous. The returned promise is the lease
   * release barrier: no replacement relay may start before worker exit. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearTimeout(this.readyTimer);
    this.readyReject(new Error("Discord relay has stopped."));
    for (const pending of Array.from(this.pending.values())) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Discord relay has stopped."));
    }
    this.pending.clear();
    this.packets.length = 0;
    this.resource?.playStream.destroy();
    this.silence = undefined;
    this.closing = this.worker.terminate().then(() => undefined);
    return this.closing;
  }
}
