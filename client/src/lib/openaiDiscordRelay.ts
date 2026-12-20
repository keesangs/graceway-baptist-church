import {
  RELAY_BASE64_LENGTH,
  RELAY_BATCH_MS,
  RELAY_MAX_BATCHES,
  RELAY_MAX_SECONDS,
  RELAY_MAX_UPLOAD_BATCHES,
  RELAY_PCM_BYTES,
  RELAY_SAMPLE_RATE,
  RELAY_UPLOAD_BODY_BYTES,
  type RelaySnapshot,
} from "@shared/openaiDiscordRelay";
import { TRANSLATION_DURATION_LABEL } from "@shared/openaiTranslationPolicy";

export type { RelaySnapshot } from "@shared/openaiDiscordRelay";

/** Browser transport timings only; never audio, session IDs or provider data. */
export type RelayTransportStats = {
  pendingUploadMs: number;
  lastUploadRttMs: number;
  lastUploadBatchCount: number;
};

const WORKLET_URL = "/openai-discord-capture.js?v=worship-60m";
const WORKLET_NAME = "openai-discord-capture";
const MAX_PENDING_BATCHES = 6;
const UPLOAD_TIMEOUT_MS = 3_000;
const SETUP_TIMEOUT_MS = 10_000;
const MESSAGES = {
  unsupported:
    "Direct Discord audio requires a modern browser with AudioWorklet support over HTTPS. No translation was started.",
  sampleRate:
    "This browser cannot capture Discord audio at 48 kHz. No translation was started.",
  resume:
    "The browser could not enable Discord audio capture. Start again from the Start button in a modern browser.",
  begin:
    "The Discord relay could not be reserved. Check the existing bot connection and administrator session before starting again.",
  setupTimeout:
    "Discord audio setup timed out. The relay was stopped; no automatic retry will occur.",
  capture:
    "The browser could not load or attach remote English audio capture. Translation and the Discord relay must be stopped.",
  invalidBatch:
    "Discord audio capture produced an invalid batch. The relay was stopped; no audio will be replayed.",
  overflow:
    "The Discord audio connection fell behind. The relay was stopped rather than accumulating or replaying audio.",
  upload:
    "Discord audio delivery failed. The relay was stopped; the failed batch will not be retried or replayed.",
  uploadTimeout:
    "Discord audio delivery timed out. The relay was stopped; the pending batch will not be retried or replayed.",
  stopped:
    "Direct Discord audio relay stopped. No automatic reconnect or replay.",
  capped: `The ${TRANSLATION_DURATION_LABEL} Discord audio limit was reached. Start again only when ready.`,
  cancelled:
    "Discord audio relay start was cancelled. No translation should be started.",
  disposed:
    "This Discord audio relay has been disposed. No translation should be started.",
} as const;

const PHASE_MESSAGES: Record<RelaySnapshot["phase"], string> = {
  idle: "Direct Discord audio relay is idle.",
  starting: "Reserving the existing Discord bot for direct English audio…",
  buffering: "Buffering direct English audio for the existing Discord bot…",
  streaming:
    "Sending remote English audio directly to the existing Discord bot.",
  stopped: MESSAGES.stopped,
  error: MESSAGES.upload,
};

class RelayError extends Error {}

type Batch = { sequence: number; pcm: ArrayBuffer };
type Run = {
  generation: number;
  sessionId: string;
  abort: AbortController;
  ready: Promise<void>;
  context: AudioContext | null;
  source: MediaStreamAudioSourceNode | null;
  capture: AudioWorkletNode | null;
  mute: GainNode | null;
  attaching: boolean;
  attached: boolean;
  queue: Batch[];
  inFlight: boolean;
  uploadBatchCount: number;
  lastUploadRttMs: number;
  lastUploadBatchCount: number;
  nextSequence: number;
  cap: ReturnType<typeof setTimeout> | null;
  snapshot: RelaySnapshot;
};

type Callbacks = {
  begin: (sessionId: string) => Promise<RelaySnapshot>;
  append: (
    sessionId: string,
    sequence: number,
    pcmBase64: string
  ) => Promise<RelaySnapshot>;
  appendBatches?: (
    sessionId: string,
    batches: Array<{ sequence: number; pcmBase64: string }>
  ) => Promise<RelaySnapshot>;
  stop: (sessionId: string) => Promise<RelaySnapshot>;
  onState: (state: RelaySnapshot) => void;
  onError: (safeMessage: string) => void;
  onTransport?: (stats: RelayTransportStats) => void;
};

/** Remote English audio only. The translation controller owns all stream tracks. */
export class OpenaiDiscordRelay {
  private generation = 0;
  private run: Run | null = null;
  private disposed = false;

  constructor(private readonly callbacks: Callbacks) {}

  private current(run: Run) {
    return (
      !this.disposed &&
      this.run === run &&
      this.generation === run.generation &&
      !run.abort.signal.aborted
    );
  }

  private publish(run: Run, snapshot: RelaySnapshot) {
    if (!this.current(run)) return;
    run.snapshot = snapshot;
    // A consumer failure must not strand the reserved bot or browser graph.
    try {
      this.callbacks.onState({ ...snapshot });
    } catch {
      /* Consumer lifetime is independent of media cleanup. */
    }
  }

  private transportStats(run: Run): RelayTransportStats {
    return {
      pendingUploadMs:
        (run.queue.length + run.uploadBatchCount) * RELAY_BATCH_MS,
      lastUploadRttMs: run.lastUploadRttMs,
      lastUploadBatchCount: run.lastUploadBatchCount,
    };
  }

  private notifyTransport(stats: RelayTransportStats) {
    try {
      this.callbacks.onTransport?.({ ...stats });
    } catch {
      /* Optional diagnostics must never strand capture or delivery. */
    }
  }

  private publishTransport(run: Run) {
    if (this.current(run)) this.notifyTransport(this.transportStats(run));
  }

  private snapshot(run: Run, value: RelaySnapshot): RelaySnapshot {
    if (
      !value ||
      value.sessionId !== run.sessionId ||
      !Object.prototype.hasOwnProperty.call(PHASE_MESSAGES, value.phase) ||
      ![value.bufferedMs, value.silenceFrames, value.receivedBatches].every(
        number => Number.isFinite(number) && number >= 0
      )
    ) {
      throw new RelayError(MESSAGES.upload);
    }
    return {
      sessionId: run.sessionId,
      phase: value.phase,
      // Never display arbitrary response messages, tokens or provider bodies.
      message: PHASE_MESSAGES[value.phase],
      bufferedMs: Math.min(120_000, Math.floor(value.bufferedMs)),
      // Cumulative 20 ms silence frames, not a larger audio queue.
      silenceFrames: Math.min(
        (RELAY_MAX_SECONDS * 1_000) / 20,
        Math.floor(value.silenceFrames)
      ),
      receivedBatches: Math.min(
        RELAY_MAX_BATCHES,
        Math.floor(value.receivedBatches)
      ),
    };
  }

  private requestStop(sessionId: string) {
    try {
      void Promise.resolve(this.callbacks.stop(sessionId)).catch(() => {
        /* Best-effort cleanup only; never retry or expose transport errors. */
      });
    } catch {
      /* Also tolerate a synchronous callback failure during page teardown. */
    }
  }

  private finish(
    run: Run,
    phase: "stopped" | "error",
    message: string,
    notify = true
  ) {
    if (this.run !== run) return;
    // Preserve the failed backlog for diagnosis, but release every PCM buffer.
    const transport = this.transportStats(run);
    if (phase === "stopped") transport.pendingUploadMs = 0;
    this.run = null;
    this.generation += 1;
    const finishedGeneration = this.generation;
    run.abort.abort();
    if (run.cap !== null) clearTimeout(run.cap);
    run.cap = null;
    run.queue.length = 0;
    run.uploadBatchCount = 0;
    run.attached = run.attaching = false;
    if (run.capture) {
      run.capture.onprocessorerror = null;
      run.capture.port.onmessage = null;
      run.capture.port.onmessageerror = null;
      try {
        run.capture.port.postMessage({ type: "stop" });
      } catch {
        /* A closed port is already stopped. */
      }
      try {
        run.capture.port.close();
      } catch {
        /* Continue disconnecting the graph even if a browser port is gone. */
      }
    }
    for (const node of [run.source, run.capture, run.mute]) {
      try {
        node?.disconnect();
      } catch {
        /* Disconnect every node independently during browser teardown. */
      }
    }
    run.source = run.capture = run.mute = null;
    const context = run.context;
    run.context = null;
    try {
      if (context && context.state !== "closed")
        void Promise.resolve(context.close()).catch(() => {});
    } catch {
      /* Closing must not prevent server reservation cleanup. */
    }
    // This UUID exists before any asynchronous start work, even pending begin.
    this.requestStop(run.sessionId);
    if (
      notify &&
      !this.disposed &&
      this.run === null &&
      this.generation === finishedGeneration
    ) {
      this.notifyTransport(transport);
    }
    if (
      notify &&
      !this.disposed &&
      this.run === null &&
      this.generation === finishedGeneration
    ) {
      try {
        this.callbacks.onState({ ...run.snapshot, phase, message });
      } catch {
        /* Do not let a detached UI prevent the error callback. */
      }
      if (
        phase === "error" &&
        !this.disposed &&
        this.run === null &&
        this.generation === finishedGeneration
      ) {
        try {
          this.callbacks.onError(message);
        } catch {
          /* Resources and reservation are already stopped. */
        }
      }
    }
  }

  private wait<T>(
    run: Run,
    operation: Promise<T>,
    timeoutMs: number,
    timeoutMessage: string
  ): Promise<T> {
    // Callback transports cannot be physically aborted through this contract.
    // Race them against an independent timer and cancellation, consuming late
    // resolutions/rejections without publishing state or sending another batch.
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (error: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        run.abort.signal.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve(value as T);
      };
      const cancel = () => done(new RelayError(MESSAGES.cancelled));
      const timer = setTimeout(
        () => done(new RelayError(timeoutMessage)),
        timeoutMs
      );
      operation.then(
        value => done(null, value),
        error => done(error)
      );
      run.abort.signal.addEventListener("abort", cancel, { once: true });
      if (run.abort.signal.aborted) cancel();
    });
  }

  /** Call directly from the operator's Start gesture, before translation start. */
  async start(): Promise<void> {
    if (this.disposed) throw new Error(MESSAGES.disposed);
    if (this.run) return this.run.ready;
    let sessionId: string;
    try {
      sessionId = globalThis.crypto.randomUUID();
    } catch {
      throw new Error(MESSAGES.unsupported);
    }
    const run: Run = {
      generation: ++this.generation,
      sessionId,
      abort: new AbortController(),
      ready: Promise.resolve(),
      context: null,
      source: null,
      capture: null,
      mute: null,
      attaching: false,
      attached: false,
      queue: [],
      inFlight: false,
      uploadBatchCount: 0,
      lastUploadRttMs: 0,
      lastUploadBatchCount: 0,
      nextSequence: 0,
      cap: null,
      snapshot: {
        sessionId,
        phase: "starting",
        message: PHASE_MESSAGES.starting,
        bufferedMs: 0,
        silenceFrames: 0,
        receivedBatches: 0,
      },
    };
    this.run = run;
    // prepare calls resume synchronously, before its first await, preserving the
    // user gesture rather than attempting autoplay only after remote ontrack.
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    run.ready = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    void this.prepare(run).then(resolve, reject);
    return run.ready;
  }

  private async prepare(run: Run): Promise<void> {
    let failure: string = MESSAGES.unsupported;
    try {
      if (
        typeof globalThis.AudioContext !== "function" ||
        typeof globalThis.AudioWorkletNode !== "function"
      ) {
        throw new RelayError(MESSAGES.unsupported);
      }
      const context = new AudioContext({ sampleRate: RELAY_SAMPLE_RATE });
      run.context = context;
      if (context.sampleRate !== RELAY_SAMPLE_RATE)
        throw new RelayError(MESSAGES.sampleRate);
      if (typeof context.audioWorklet?.addModule !== "function")
        throw new RelayError(MESSAGES.unsupported);
      failure = MESSAGES.resume;
      const resume = Promise.resolve(context.resume()).catch(() => {
        throw new RelayError(MESSAGES.resume);
      });
      // Observe resume immediately if begin throws synchronously.
      void resume.catch(() => {});
      failure = MESSAGES.begin;
      const begin = Promise.resolve(this.callbacks.begin(run.sessionId)).then(
        value => {
          if (!this.current(run)) {
            // A prior Stop may have reached the server before begin reserved it.
            // Clean up this exact old UUID, never the current/new reservation.
            this.requestStop(run.sessionId);
            throw new RelayError(MESSAGES.cancelled);
          }
          return value;
        },
        () => {
          if (!this.current(run)) this.requestStop(run.sessionId);
          throw new RelayError(MESSAGES.begin);
        }
      );
      if (this.current(run))
        run.cap = setTimeout(() => {
          if (this.current(run)) this.finish(run, "stopped", MESSAGES.capped);
        }, RELAY_MAX_SECONDS * 1_000);
      this.publishTransport(run);
      this.publish(run, run.snapshot);
      const [, response] = await this.wait(
        run,
        Promise.all([resume, begin]),
        SETUP_TIMEOUT_MS,
        MESSAGES.setupTimeout
      );
      if (!this.current(run)) throw new RelayError(MESSAGES.cancelled);
      if (context.state !== "running") throw new RelayError(MESSAGES.resume);
      const snapshot = this.snapshot(run, response);
      if (!["starting", "buffering", "streaming"].includes(snapshot.phase))
        throw new RelayError(MESSAGES.begin);
      this.publish(run, snapshot);
      this.publishTransport(run);
    } catch (error) {
      const message = error instanceof RelayError ? error.message : failure;
      if (this.current(run)) this.finish(run, "error", message);
      throw new Error(message);
    }
  }

  /** Attach only the remote English stream supplied by the translation peer. */
  async attach(stream: MediaStream): Promise<void> {
    const run = this.run;
    if (!run || !this.current(run) || run.attaching || run.attached) return;
    run.attaching = true;
    try {
      await run.ready;
      if (!this.current(run)) return;
      const context = run.context;
      if (
        !context ||
        !stream ||
        stream.getAudioTracks().length === 0 ||
        stream.getAudioTracks().every(track => track.readyState === "ended")
      ) {
        throw new RelayError(MESSAGES.capture);
      }
      await this.wait(
        run,
        context.audioWorklet.addModule(WORKLET_URL),
        SETUP_TIMEOUT_MS,
        MESSAGES.capture
      );
      if (!this.current(run)) return;
      run.source = context.createMediaStreamSource(stream);
      run.capture = new AudioWorkletNode(context, WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: "max",
        channelInterpretation: "discrete",
        processorOptions: { maxBatches: RELAY_MAX_BATCHES },
      });
      run.mute = context.createGain();
      run.mute.gain.value = 0;
      run.capture.port.onmessage = event => {
        if (this.current(run)) this.enqueue(run, event.data);
      };
      run.capture.port.onmessageerror = () => {
        if (this.current(run)) this.finish(run, "error", MESSAGES.capture);
      };
      run.capture.onprocessorerror = () => {
        if (this.current(run)) this.finish(run, "error", MESSAGES.capture);
      };
      run.source.connect(run.capture);
      run.capture.connect(run.mute);
      // Silent sink keeps processing alive without duplicate monitoring/feedback.
      run.mute.connect(context.destination);
      run.attached = true;
      run.attaching = false;
      this.publishTransport(run);
    } catch {
      if (this.current(run)) this.finish(run, "error", MESSAGES.capture);
      // Errors are reported through onError so an ontrack handler can safely use
      // void attach(stream); the parent stops its owning translation controller.
    }
  }

  private enqueue(run: Run, data: unknown) {
    if (!(data instanceof ArrayBuffer) || data.byteLength !== RELAY_PCM_BYTES) {
      this.finish(run, "error", MESSAGES.invalidBatch);
      return;
    }
    if (run.nextSequence >= RELAY_MAX_BATCHES) {
      this.finish(run, "stopped", MESSAGES.capped);
      return;
    }
    if (run.queue.length >= MAX_PENDING_BATCHES) {
      this.finish(run, "error", MESSAGES.overflow);
      return;
    }
    run.queue.push({ sequence: run.nextSequence++, pcm: data });
    this.publishTransport(run);
    if (this.current(run) && !run.inFlight) void this.drain(run);
  }

  private encode(pcm: ArrayBuffer) {
    const bytes = new Uint8Array(pcm);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000)
      binary += String.fromCharCode(
        ...Array.from(bytes.subarray(offset, offset + 0x8000))
      );
    const encoded = btoa(binary);
    if (encoded.length !== RELAY_BASE64_LENGTH)
      throw new RelayError(MESSAGES.invalidBatch);
    return encoded;
  }

  private async drain(run: Run) {
    run.inFlight = true;
    try {
      while (this.current(run) && run.queue.length > 0) {
        // First capture is immediate. Only chunks already waiting for the prior
        // acknowledgement are grouped; never delay capture to coalesce uploads.
        const batches = run.queue.splice(
          0,
          this.callbacks.appendBatches ? RELAY_MAX_UPLOAD_BATCHES : 1
        );
        run.uploadBatchCount = batches.length;
        const encoded = batches.map(batch => ({
          sequence: batch.sequence,
          pcmBase64: this.encode(batch.pcm),
        }));
        if (
          this.callbacks.appendBatches &&
          JSON.stringify({ sessionId: run.sessionId, batches: encoded })
            .length > RELAY_UPLOAD_BODY_BYTES
        ) {
          throw new RelayError(MESSAGES.invalidBatch);
        }
        const startedAt = Date.now();
        run.lastUploadBatchCount = batches.length;
        this.publishTransport(run);
        if (!this.current(run)) return;
        const response = await this.wait(
          run,
          Promise.resolve(
            this.callbacks.appendBatches
              ? this.callbacks.appendBatches(run.sessionId, encoded)
              : this.callbacks.append(
                  run.sessionId,
                  encoded[0].sequence,
                  encoded[0].pcmBase64
                )
          ),
          UPLOAD_TIMEOUT_MS,
          MESSAGES.uploadTimeout
        );
        if (!this.current(run)) return;
        const snapshot = this.snapshot(run, response);
        if (
          !["starting", "buffering", "streaming"].includes(snapshot.phase) ||
          (this.callbacks.appendBatches &&
            response.receivedBatches !== encoded.at(-1)!.sequence + 1)
        ) {
          throw new RelayError(MESSAGES.upload);
        }
        run.uploadBatchCount = 0;
        run.lastUploadRttMs = Math.max(0, Date.now() - startedAt);
        this.publishTransport(run);
        this.publish(run, snapshot);
      }
    } catch (error) {
      if (this.current(run))
        this.finish(
          run,
          "error",
          error instanceof RelayError ? error.message : MESSAGES.upload
        );
    } finally {
      run.inFlight = false;
    }
  }

  stop(): void {
    if (this.run) this.finish(this.run, "stopped", MESSAGES.stopped);
  }

  dispose(): void {
    this.disposed = true;
    if (this.run) this.finish(this.run, "stopped", MESSAGES.stopped, false);
  }
}
