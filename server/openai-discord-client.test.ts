// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenaiDiscordRelay,
  type RelayTransportStats,
} from "../client/src/lib/openaiDiscordRelay";
import {
  RELAY_BATCH_MS,
  RELAY_MAX_BATCHES,
  RELAY_MAX_SECONDS,
  type RelaySnapshot,
} from "../shared/openaiDiscordRelay";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}
function snapshot(
  sessionId: string,
  phase: RelaySnapshot["phase"] = "buffering",
  receivedBatches = 0
): RelaySnapshot {
  return {
    sessionId,
    phase,
    message: "private-provider-message-and-token",
    bufferedMs: receivedBatches * 200,
    silenceFrames: 0,
    receivedBatches,
  };
}
class NodeMock {
  connect = vi.fn();
  disconnect = vi.fn();
}
const contexts: ContextMock[] = [];
const captures: CaptureMock[] = [];
let actualSampleRate: number;
let hasWorklet: boolean;
let resume: ReturnType<typeof vi.fn>;
let load: ReturnType<typeof vi.fn>;
class ContextMock {
  sampleRate = actualSampleRate;
  state = "suspended";
  destination = new NodeMock();
  source = new NodeMock();
  mute = Object.assign(new NodeMock(), { gain: { value: 1 } });
  audioWorklet = hasWorklet ? { addModule: load } : undefined;
  resume = vi.fn(() => resume(this));
  close = vi.fn(async () => {
    this.state = "closed";
  });
  createMediaStreamSource = vi.fn(() => this.source);
  createGain = vi.fn(() => this.mute);
  constructor(readonly options: AudioContextOptions) {
    contexts.push(this);
  }
}
class CaptureMock extends NodeMock {
  port = {
    onmessage: null as null | ((event: { data: unknown }) => void),
    onmessageerror: null as null | (() => void),
    postMessage: vi.fn(),
    close: vi.fn(),
  };
  onprocessorerror: null | (() => void) = null;
  constructor(
    readonly context: AudioContext,
    readonly name: string,
    readonly options: AudioWorkletNodeOptions
  ) {
    super();
    captures.push(this);
  }
}
const remoteStream = () => {
  const track = { readyState: "live", stop: vi.fn(), onended: null };
  return {
    stream: {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream,
    track,
  };
};
let begin: ReturnType<typeof vi.fn>;
let append: ReturnType<typeof vi.fn>;
let stop: ReturnType<typeof vi.fn>;
let onError: ReturnType<typeof vi.fn>;
let microphone: ReturnType<typeof vi.fn>;
let fetcher: ReturnType<typeof vi.fn>;
let states: RelaySnapshot[];
let relay: OpenaiDiscordRelay;
let remote: ReturnType<typeof remoteStream>;
const batch = () => new ArrayBuffer(38_400);
const emit = (data: unknown = batch()) =>
  captures.at(-1)!.port.onmessage?.({ data });

type UploadBatch = { sequence: number; pcmBase64: string };
function groupedRelay() {
  const transport: RelayTransportStats[] = [];
  const appendBatches = vi.fn(async (id: string, batches: UploadBatch[]) =>
    snapshot(id, "streaming", batches.at(-1)!.sequence + 1)
  );
  const onTransport = vi.fn((stats: RelayTransportStats) => {
    transport.push(stats);
  });
  relay = new OpenaiDiscordRelay({
    begin,
    append,
    appendBatches,
    stop,
    onState: value => states.push(value),
    onError,
    onTransport,
  });
  return { appendBatches, onTransport, transport };
}

beforeEach(() => {
  vi.useFakeTimers();
  contexts.length = captures.length = 0;
  actualSampleRate = 48_000;
  hasWorklet = true;
  resume = vi.fn(async (context: ContextMock) => {
    context.state = "running";
  });
  load = vi.fn().mockResolvedValue(undefined);
  begin = vi.fn(async (id: string) => snapshot(id));
  append = vi.fn(async (id: string, sequence: number) =>
    snapshot(id, "streaming", sequence + 1)
  );
  stop = vi.fn(async (id: string) => snapshot(id, "stopped"));
  onError = vi.fn();
  microphone = vi.fn();
  fetcher = vi.fn();
  states = [];
  remote = remoteStream();
  vi.stubGlobal("AudioContext", ContextMock);
  vi.stubGlobal("AudioWorkletNode", CaptureMock);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: microphone } });
  vi.stubGlobal("fetch", fetcher);
  relay = new OpenaiDiscordRelay({
    begin,
    append,
    stop,
    onState: value => states.push(value),
    onError,
  });
});
afterEach(() => {
  relay.dispose();
  expect(microphone).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(remote.track.stop).not.toHaveBeenCalled();
  expect(remote.track.onended).toBeNull();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("direct remote English Discord audio client", () => {
  it("has no constructor media or reservation side effects; attach before start is inert", async () => {
    await relay.attach(remote.stream);
    relay.stop();
    expect(begin).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(0);
    expect(states).toHaveLength(0);
  });

  it("resumes 48 kHz in the operator gesture and reserves a UUID before the first await", async () => {
    const starting = relay.start();
    expect(contexts[0].options).toEqual({ sampleRate: 48_000 });
    expect(contexts[0].resume).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(begin.mock.calls[0][0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    await starting;
    expect(states.at(-1)?.phase).toBe("buffering");
    expect(JSON.stringify(states)).not.toContain("private-provider");
    expect(load).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it("prevents duplicate reservation and capture while start or module load is pending", async () => {
    const reservation = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(reservation.promise);
    const one = relay.start();
    const two = relay.start();
    expect(begin).toHaveBeenCalledTimes(1);
    reservation.resolve(snapshot(begin.mock.calls[0][0]));
    await Promise.all([one, two]);
    const module = deferred<void>();
    load.mockReturnValueOnce(module.promise);
    const attachOne = relay.attach(remote.stream);
    await relay.attach(remote.stream);
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    module.resolve();
    await attachOne;
    await relay.attach(remote.stream);
    expect(captures).toHaveLength(1);
  });

  it("attaches only the passed stream using the cache-busted worklet URL, shared batch cap and a silent graph", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    const context = contexts[0];
    const capture = captures[0];
    expect(load).toHaveBeenCalledWith(
      "/openai-discord-capture.js?v=worship-60m"
    );
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(remote.stream);
    expect(capture.name).toBe("openai-discord-capture");
    expect(capture.options).toMatchObject({
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCountMode: "max",
      channelInterpretation: "discrete",
      processorOptions: { maxBatches: 18_000 },
    });
    expect(context.source.connect).toHaveBeenCalledWith(capture);
    expect(capture.connect).toHaveBeenCalledWith(context.mute);
    expect(context.mute.gain.value).toBe(0);
    expect(context.mute.connect).toHaveBeenCalledWith(context.destination);
  });

  it("stops a pending begin by the same UUID and cleans up its late success again", async () => {
    const reservation = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(reservation.promise);
    const starting = relay.start();
    const rejected = expect(starting).rejects.toThrow("cancelled");
    const id = begin.mock.calls[0][0];
    relay.stop();
    expect(stop).toHaveBeenCalledWith(id);
    await rejected;
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    reservation.resolve(snapshot(id));
    await flush();
    expect(stop.mock.calls.map(call => call[0])).toEqual([id, id]);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(onError).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(captures).toHaveLength(0);
  });

  it("cleans the same pending UUID after a late begin rejection without another UI error", async () => {
    const reservation = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(reservation.promise);
    const starting = relay.start();
    const rejected = expect(starting).rejects.toThrow("cancelled");
    const id = begin.mock.calls[0][0];
    relay.stop();
    await rejected;
    reservation.reject(new Error("private-late-begin-response"));
    await flush();
    expect(stop.mock.calls.map(call => call[0])).toEqual([id, id]);
    expect(onError).not.toHaveBeenCalled();
    expect(states.at(-1)?.phase).toBe("stopped");
  });

  it("a reentrant state callback cannot attach capture before the reservation finishes", async () => {
    const reservation = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(reservation.promise);
    let attaching: Promise<void> | undefined;
    relay = new OpenaiDiscordRelay({
      begin,
      append,
      stop,
      onError,
      onState: value => {
        states.push(value);
        if (value.phase === "starting") attaching = relay.attach(remote.stream);
      },
    });
    const starting = relay.start();
    await flush();
    expect(load).not.toHaveBeenCalled();
    expect(captures).toHaveLength(0);
    reservation.resolve(snapshot(begin.mock.calls[0][0]));
    await starting;
    await attaching;
    expect(captures).toHaveLength(1);
  });

  it("isolates late old begin cleanup from a new explicitly started session", async () => {
    const old = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(old.promise);
    const starting = relay.start();
    const rejected = expect(starting).rejects.toThrow("cancelled");
    const oldId = begin.mock.calls[0][0];
    relay.stop();
    await rejected;
    await relay.start();
    const newId = begin.mock.calls[1][0];
    expect(newId).not.toBe(oldId);
    old.resolve(snapshot(oldId));
    await flush();
    expect(stop.mock.calls.map(call => call[0])).toEqual([oldId, oldId]);
    expect(states.at(-1)?.sessionId).toBe(newId);
    expect(states.at(-1)?.phase).toBe("buffering");
    await relay.attach(remote.stream);
    emit();
    await flush();
    expect(append.mock.calls[0][0]).toBe(newId);
  });

  it("does not resurrect a disposed relay after pending begin or publish teardown state", async () => {
    const reservation = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(reservation.promise);
    const starting = relay.start();
    const rejected = expect(starting).rejects.toThrow("cancelled");
    const id = begin.mock.calls[0][0];
    const count = states.length;
    relay.dispose();
    await rejected;
    reservation.resolve(snapshot(id));
    await flush();
    expect(states).toHaveLength(count);
    expect(stop.mock.calls.map(call => call[0])).toEqual([id, id]);
    await expect(relay.start()).rejects.toThrow("disposed");
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending resume and ignores its later completion", async () => {
    const resuming = deferred<void>();
    resume.mockReturnValueOnce(resuming.promise);
    const starting = relay.start();
    const rejected = expect(starting).rejects.toThrow("cancelled");
    await flush();
    relay.stop();
    await rejected;
    resuming.resolve();
    await flush();
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(captures).toHaveLength(0);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it("cancels worklet loading without waiting for it or later creating graph nodes", async () => {
    const module = deferred<void>();
    load.mockReturnValueOnce(module.promise);
    await relay.start();
    const attaching = relay.attach(remote.stream);
    await flush();
    relay.stop();
    await attaching;
    module.resolve();
    await flush();
    expect(captures).toHaveLength(0);
    expect(contexts[0].createMediaStreamSource).not.toHaveBeenCalled();
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not attach a stale stream to a new generation after module loading", async () => {
    const module = deferred<void>();
    load.mockReturnValueOnce(module.promise);
    await relay.start();
    const attaching = relay.attach(remote.stream);
    await flush();
    relay.stop();
    await attaching;
    await relay.start();
    module.resolve();
    await flush();
    expect(captures).toHaveLength(0);
    expect(contexts[1].createMediaStreamSource).not.toHaveBeenCalled();
    await relay.attach(remote.stream);
    expect(contexts[1].createMediaStreamSource).toHaveBeenCalledTimes(1);
  });

  for (const unsupported of ["context", "node", "module", "sampleRate"])
    it(`rejects unsupported ${unsupported} before reserving or translating`, async () => {
      if (unsupported === "context") vi.stubGlobal("AudioContext", undefined);
      if (unsupported === "node") vi.stubGlobal("AudioWorkletNode", undefined);
      if (unsupported === "module") hasWorklet = false;
      if (unsupported === "sampleRate") actualSampleRate = 44_100;
      await expect(relay.start()).rejects.toThrow(
        unsupported === "sampleRate" ? "48 kHz" : "AudioWorklet"
      );
      expect(begin).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(states.at(-1)?.phase).toBe("error");
      expect(stop).toHaveBeenCalledTimes(1);
      expect(contexts.at(-1)?.close.mock.calls.length ?? 0).toBe(
        unsupported === "context" || unsupported === "node" ? 0 : 1
      );
    });

  it("rejects safely on reservation and resume errors and never automatically retries", async () => {
    begin.mockRejectedValueOnce(new Error("private-token-discord-error"));
    await expect(relay.start()).rejects.toThrow("could not be reserved");
    await vi.advanceTimersByTimeAsync(300_000);
    expect(begin).toHaveBeenCalledTimes(1);
    resume.mockRejectedValueOnce(new Error("private-resume-error"));
    await expect(relay.start()).rejects.toThrow("could not enable");
    expect(JSON.stringify(states)).not.toContain("private-");
    expect(JSON.stringify(onError.mock.calls)).not.toContain("private-");
    expect(
      contexts.every(context => context.close.mock.calls.length === 1)
    ).toBe(true);
  });

  it("times out pending setup independently and cleans up a late begin with its own UUID", async () => {
    const reservation = deferred<RelaySnapshot>();
    begin.mockReturnValueOnce(reservation.promise);
    const starting = relay.start();
    const rejected = expect(starting).rejects.toThrow("setup timed out");
    const id = begin.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(states.at(-1)?.phase).toBe("error");
    reservation.resolve(snapshot(id));
    await flush();
    expect(stop.mock.calls.map(call => call[0])).toEqual([id, id]);
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it("reports module failure through safe onError and stops the reservation", async () => {
    load.mockRejectedValueOnce(new Error("private-asset-path-and-token"));
    await relay.start();
    await relay.attach(remote.stream);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("could not load or attach")
    );
    expect(stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(states)).not.toContain("private-asset");
    expect(captures).toHaveLength(0);
  });

  it("stops on module loading timeout and an empty remote audio stream", async () => {
    load.mockReturnValueOnce(deferred<void>().promise);
    await relay.start();
    const attaching = relay.attach(remote.stream);
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await attaching;
    expect(onError).toHaveBeenCalledTimes(1);
    await relay.start();
    await relay.attach({ getAudioTracks: () => [] } as unknown as MediaStream);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(captures).toHaveLength(0);
  });

  it("sends exact 51200-character base64 PCM with strictly ordered sequence and one in flight", async () => {
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    const id = begin.mock.calls[0][0];
    const pcm = batch();
    new DataView(pcm).setInt16(0, -32768, true);
    new DataView(pcm).setInt16(2, 32767, true);
    emit(pcm);
    emit();
    emit();
    expect(append).toHaveBeenCalledTimes(1);
    const [sentId, sequence, base64] = append.mock.calls[0];
    expect(sentId).toBe(id);
    expect(sequence).toBe(0);
    expect(base64).toHaveLength(51_200);
    expect(Buffer.from(base64, "base64")).toHaveLength(38_400);
    expect(Buffer.from(base64, "base64").subarray(0, 4)).toEqual(
      Buffer.from([0, 128, 255, 127])
    );
    delivery.resolve(snapshot(id, "streaming", 1));
    await flush();
    expect(append.mock.calls.map(call => call[1])).toEqual([0, 1, 2]);
    expect(states.at(-1)?.receivedBatches).toBe(3);
    expect(JSON.stringify(states)).not.toContain("private-provider");
  });

  for (const [rtt, expectedProduced, expectedRequests, expectedCompleted] of [
    [260, 28, 21, 20],
    [280, 23, 16, 15],
    [300, 20, 13, 12],
  ])
    it(`reproduces bounded legacy overflow with 200 ms capture and ${rtt} ms HTTP RTT`, async () => {
      let completed = 0;
      let active = 0;
      let maximumActive = 0;
      append.mockImplementation((id: string, sequence: number) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        return new Promise<RelaySnapshot>(resolve => {
          setTimeout(() => {
            active -= 1;
            completed += 1;
            resolve(snapshot(id, "streaming", sequence + 1));
          }, rtt);
        });
      });
      await relay.start();
      await relay.attach(remote.stream);
      let produced = 0;
      while (onError.mock.calls.length === 0 && produced < 100) {
        await vi.advanceTimersByTimeAsync(200);
        emit();
        produced += 1;
      }
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("fell behind")
      );
      expect(maximumActive).toBe(1);
      expect(states.at(-1)?.phase).toBe("error");
      expect(produced).toBe(expectedProduced);
      expect(append).toHaveBeenCalledTimes(expectedRequests);
      expect(completed).toBe(expectedCompleted);
      expect(states.at(-1)?.receivedBatches).toBe(expectedCompleted);
      console.info("legacy relay reproducer", {
        rtt,
        elapsedMs: produced * 200,
        produced,
        requests: append.mock.calls.length,
        completed,
        receivedBatches: states.at(-1)?.receivedBatches,
      });
    });

  for (const rtt of [260, 280, 300, 500])
    it(`delivers 64 ordered chunks over 12.8 seconds with grouped uploads and ${rtt} ms RTT`, async () => {
      const { appendBatches, onTransport, transport } = groupedRelay();
      let active = 0;
      let maximumActive = 0;
      let maximumWaiting = 0;
      const received: number[] = [];
      appendBatches.mockImplementation((id: string, batches: UploadBatch[]) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        return new Promise<RelaySnapshot>(resolve => {
          setTimeout(() => {
            active -= 1;
            received.push(...batches.map(value => value.sequence));
            resolve(snapshot(id, "streaming", batches.at(-1)!.sequence + 1));
          }, rtt);
        });
      });
      onTransport.mockImplementation(stats => {
        transport.push(stats);
        // Request reports precede its callback; inspect only queue length, never PCM.
        const run = (relay as unknown as { run: { queue: unknown[] } | null })
          .run;
        maximumWaiting = Math.max(maximumWaiting, run?.queue.length ?? 0);
      });
      await relay.start();
      await relay.attach(remote.stream);
      for (let index = 0; index < 64; index++) {
        await vi.advanceTimersByTimeAsync(200);
        emit();
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onError).not.toHaveBeenCalled();
      expect(maximumActive).toBe(1);
      expect(active).toBe(0);
      expect(maximumWaiting).toBeLessThanOrEqual(6);
      expect(received).toEqual(Array.from({ length: 64 }, (_, index) => index));
      expect(append).not.toHaveBeenCalled();
      expect(
        appendBatches.mock.calls[0][1].map(value => value.sequence)
      ).toEqual([0]);
      const groups = appendBatches.mock.calls.map(call => call[1]);
      expect(groups.some(group => group.length > 1)).toBe(true);
      expect(
        groups.every(group => group.length >= 1 && group.length <= 3)
      ).toBe(true);
      expect(groups.flat().map(value => value.sequence)).toEqual(received);
      expect(
        groups.flat().every(value => value.pcmBase64.length === 51_200)
      ).toBe(true);
      expect(
        appendBatches.mock.calls.every(
          ([sessionId, batches]) =>
            JSON.stringify({ sessionId, batches }).length <= 163_840
        )
      ).toBe(true);
      expect(states.at(-1)?.receivedBatches).toBe(64);
      expect(transport.at(-1)).toMatchObject({
        pendingUploadMs: 0,
        lastUploadRttMs: rtt,
      });
      expect(transport.every(stats => stats.pendingUploadMs <= 1_800)).toBe(
        true
      );
      console.info("grouped relay reproducer", {
        rtt,
        produced: 64,
        received: received.length,
        requests: appendBatches.mock.calls.length,
        maximumWaiting,
        maximumGroup: Math.max(...groups.map(group => group.length)),
        maximumActive,
      });
    });

  it("uploads the first chunk immediately and drains at most three already queued chunks after each acknowledgement", async () => {
    const { appendBatches, transport } = groupedRelay();
    const first = deferred<RelaySnapshot>();
    const second = deferred<RelaySnapshot>();
    appendBatches
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    await relay.start();
    await relay.attach(remote.stream);
    const id = begin.mock.calls[0][0];
    emit();
    expect(appendBatches).toHaveBeenCalledTimes(1);
    expect(appendBatches.mock.calls[0][1].map(value => value.sequence)).toEqual(
      [0]
    );
    for (let index = 0; index < 6; index++) emit();
    expect(appendBatches).toHaveBeenCalledTimes(1);
    expect(transport.at(-1)?.pendingUploadMs).toBe(1_400);
    await vi.advanceTimersByTimeAsync(500);
    first.resolve(snapshot(id, "streaming", 1));
    await flush();
    expect(appendBatches).toHaveBeenCalledTimes(2);
    expect(appendBatches.mock.calls[1][1].map(value => value.sequence)).toEqual(
      [1, 2, 3]
    );
    expect(transport.at(-1)).toEqual({
      pendingUploadMs: 1_200,
      lastUploadRttMs: 500,
      lastUploadBatchCount: 3,
    });
    second.resolve(snapshot(id, "streaming", 4));
    await flush();
    expect(
      appendBatches.mock.calls.map(call => call[1].map(value => value.sequence))
    ).toEqual([[0], [1, 2, 3], [4, 5, 6]]);
    expect(transport.at(-1)?.pendingUploadMs).toBe(0);
    expect(append).not.toHaveBeenCalled();
  });

  it("publishes safe transport stats for the legacy callback and isolates consumer throws", async () => {
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    const transport: RelayTransportStats[] = [];
    relay = new OpenaiDiscordRelay({
      begin,
      append,
      stop,
      onError,
      onState: value => states.push(value),
      onTransport: stats => {
        transport.push(stats);
        throw new Error("private-consumer-error");
      },
    });
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    emit();
    expect(transport.at(-1)?.pendingUploadMs).toBe(400);
    await vi.advanceTimersByTimeAsync(300);
    delivery.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
    await flush();
    expect(append.mock.calls.map(call => call[1])).toEqual([0, 1]);
    expect(transport.some(stats => stats.lastUploadRttMs === 300)).toBe(true);
    expect(transport.at(-1)?.pendingUploadMs).toBe(0);
    expect(
      transport.every(
        stats =>
          Object.keys(stats).sort().join(",") ===
          "lastUploadBatchCount,lastUploadRttMs,pendingUploadMs"
      )
    ).toBe(true);
    expect(JSON.stringify(transport)).not.toContain(begin.mock.calls[0][0]);
    expect(JSON.stringify(states)).not.toContain("private-consumer");
    expect(onError).not.toHaveBeenCalled();
  });

  it("checks every grouped batch encoding independently before making an HTTP call", async () => {
    const { appendBatches } = groupedRelay();
    const first = deferred<RelaySnapshot>();
    appendBatches.mockReturnValueOnce(first.promise);
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    for (let index = 0; index < 3; index++) emit();
    const encode = vi.spyOn(globalThis, "btoa");
    encode
      .mockReturnValueOnce("A".repeat(51_200))
      .mockReturnValueOnce("invalid");
    first.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
    await flush();
    expect(encode).toHaveBeenCalledTimes(2);
    encode.mockRestore();
    expect(appendBatches).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("invalid batch")
    );
    expect(states.at(-1)?.phase).toBe("error");
  });

  it("stops a pending multi-chunk request and prevents its late acknowledgement or old capture changing new stats", async () => {
    const { appendBatches, transport } = groupedRelay();
    const first = deferred<RelaySnapshot>();
    const second = deferred<RelaySnapshot>();
    appendBatches
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    await relay.start();
    await relay.attach(remote.stream);
    const oldId = begin.mock.calls[0][0];
    const oldHandler = captures[0].port.onmessage!;
    emit();
    for (let index = 0; index < 5; index++) emit();
    first.resolve(snapshot(oldId, "streaming", 1));
    await flush();
    expect(appendBatches.mock.calls[1][1]).toHaveLength(3);
    relay.stop();
    expect(transport.at(-1)?.pendingUploadMs).toBe(0);
    await relay.start();
    await relay.attach(remote.stream);
    const newId = begin.mock.calls[1][0];
    const count = transport.length;
    const stateCount = states.length;
    oldHandler({ data: batch() });
    await vi.advanceTimersByTimeAsync(500);
    second.resolve(snapshot(oldId, "streaming", 4));
    await flush();
    expect(transport).toHaveLength(count);
    expect(states).toHaveLength(stateCount);
    expect(appendBatches).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledWith(oldId);
    emit();
    await flush();
    expect(appendBatches.mock.calls[2][0]).toBe(newId);
    expect(appendBatches.mock.calls[2][1].map(value => value.sequence)).toEqual(
      [0]
    );
    expect(states.at(-1)?.receivedBatches).toBe(1);
    expect(onError).not.toHaveBeenCalled();
  });

  for (const invalid of [
    "session",
    "phase",
    "nonfinite",
    "partial",
    "fractional",
    "null",
  ])
    it(`fails safely without replay for a malformed grouped ${invalid} acknowledgement`, async () => {
      const { appendBatches, transport } = groupedRelay();
      const first = deferred<RelaySnapshot>();
      appendBatches.mockReturnValueOnce(first.promise);
      await relay.start();
      await relay.attach(remote.stream);
      const id = begin.mock.calls[0][0];
      emit();
      for (let index = 0; index < 4; index++) emit();
      appendBatches.mockImplementationOnce(async () => {
        const value = snapshot(id, "streaming", 4);
        if (invalid === "session") value.sessionId = "private-wrong-session";
        if (invalid === "phase") value.phase = "stopped";
        if (invalid === "nonfinite") value.bufferedMs = Number.NaN;
        if (invalid === "partial") value.receivedBatches = 2;
        if (invalid === "fractional") value.receivedBatches = 4.5;
        return invalid === "null" ? (null as unknown as RelaySnapshot) : value;
      });
      first.resolve(snapshot(id, "streaming", 1));
      await flush();
      expect(appendBatches).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("delivery failed")
      );
      expect(states.at(-1)?.phase).toBe("error");
      expect(transport.at(-1)?.pendingUploadMs).toBe(800);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(appendBatches).toHaveBeenCalledTimes(2);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(states)).not.toContain("private-wrong-session");
      expect(JSON.stringify(onError.mock.calls)).not.toContain(
        "private-provider"
      );
    });

  it("times out grouped delivery at three seconds and preserves failed pending diagnostics without a late update", async () => {
    const { appendBatches, transport } = groupedRelay();
    const delivery = deferred<RelaySnapshot>();
    appendBatches.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    emit();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("delivery timed out")
    );
    expect(transport.at(-1)?.pendingUploadMs).toBe(400);
    const count = transport.length;
    delivery.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
    await flush();
    expect(transport).toHaveLength(count);
    expect(appendBatches).toHaveBeenCalledTimes(1);
  });

  it("fails closed at six waiting chunks under sustained unserviceable grouped latency instead of growing indefinitely", async () => {
    const { appendBatches, onTransport, transport } = groupedRelay();
    let maximumWaiting = 0;
    onTransport.mockImplementation(stats => {
      transport.push(stats);
      const run = (relay as unknown as { run: { queue: unknown[] } | null })
        .run;
      maximumWaiting = Math.max(maximumWaiting, run?.queue.length ?? 0);
    });
    appendBatches.mockImplementation(
      (id: string, batches: UploadBatch[]) =>
        new Promise<RelaySnapshot>(resolve => {
          setTimeout(
            () =>
              resolve(snapshot(id, "streaming", batches.at(-1)!.sequence + 1)),
            900
          );
        })
    );
    await relay.start();
    await relay.attach(remote.stream);
    const handler = captures[0].port.onmessage!;
    let produced = 0;
    while (onError.mock.calls.length === 0 && produced < 100) {
      await vi.advanceTimersByTimeAsync(200);
      emit();
      produced += 1;
    }
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("fell behind")
    );
    expect(maximumWaiting).toBe(6);
    expect(transport.at(-1)?.pendingUploadMs).toBe(1_800);
    expect(appendBatches.mock.calls.every(call => call[1].length <= 3)).toBe(
      true
    );
    const requests = appendBatches.mock.calls.length;
    const count = transport.length;
    for (let index = 0; index < 100; index++) handler({ data: batch() });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(appendBatches).toHaveBeenCalledTimes(requests);
    expect(transport).toHaveLength(count);
    expect(states.at(-1)?.phase).toBe("error");
    console.info("unserviceable grouped relay reproducer", {
      produced,
      requests,
      maximumWaiting,
    });
  });

  it("reproduces overflow after 27 legacy acknowledgements even when server buffer is 200 ms and silence is 43", async () => {
    const transport: RelayTransportStats[] = [];
    relay = new OpenaiDiscordRelay({
      begin,
      append,
      stop,
      onError,
      onState: value => states.push(value),
      onTransport: stats => {
        transport.push(stats);
      },
    });
    append.mockImplementation(
      (id: string, sequence: number) =>
        new Promise<RelaySnapshot>(resolve => {
          setTimeout(
            () =>
              resolve({
                ...snapshot(id, "streaming", sequence + 1),
                bufferedMs: 200,
                silenceFrames: 43,
              }),
            sequence < 15 ? 200 : 300
          );
        })
    );
    await relay.start();
    await relay.attach(remote.stream);
    let produced = 0;
    while (onError.mock.calls.length === 0 && produced < 100) {
      await vi.advanceTimersByTimeAsync(200);
      emit();
      produced += 1;
    }
    expect(produced).toBe(35);
    expect(append).toHaveBeenCalledTimes(28);
    expect(states.at(-1)).toMatchObject({
      phase: "error",
      receivedBatches: 27,
      bufferedMs: 200,
      silenceFrames: 43,
    });
    expect(transport.at(-1)?.pendingUploadMs).toBe(1_400);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("fell behind")
    );
    console.info("observed legacy diagnostics reproducer", {
      produced,
      elapsedMs: produced * 200,
      requests: append.mock.calls.length,
      receivedBatches: 27,
      serverBufferedMs: 200,
      silenceFrames: 43,
      browserPendingUploadMs: transport.at(-1)?.pendingUploadMs,
    });
  });

  it("delivers 64 grouped chunks under the same latency profile and server diagnostics that overflow legacy after 27 acknowledgements", async () => {
    const { appendBatches, transport } = groupedRelay();
    const received: number[] = [];
    appendBatches.mockImplementation(
      (id: string, batches: UploadBatch[]) =>
        new Promise<RelaySnapshot>(resolve => {
          setTimeout(
            () => {
              received.push(...batches.map(value => value.sequence));
              resolve({
                ...snapshot(id, "streaming", batches.at(-1)!.sequence + 1),
                bufferedMs: 200,
                silenceFrames: 43,
              });
            },
            batches[0].sequence < 15 ? 200 : 300
          );
        })
    );
    await relay.start();
    await relay.attach(remote.stream);
    for (let index = 0; index < 64; index++) {
      await vi.advanceTimersByTimeAsync(200);
      emit();
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(received).toEqual(Array.from({ length: 64 }, (_, index) => index));
    expect(onError).not.toHaveBeenCalled();
    expect(states.at(-1)).toMatchObject({
      phase: "streaming",
      receivedBatches: 64,
      bufferedMs: 200,
      silenceFrames: 43,
    });
    expect(transport.at(-1)?.pendingUploadMs).toBe(0);
    console.info("observed grouped diagnostics after-reproducer", {
      produced: 64,
      received: received.length,
      requests: appendBatches.mock.calls.length,
      serverBufferedMs: 200,
      silenceFrames: 43,
      browserPendingUploadMs: transport.at(-1)?.pendingUploadMs,
    });
  });

  it("delivers all 18,000 real grouped PCM encodings in order and caps before sequence 18,000 without enlarging queues", async () => {
    const received: number[] = [];
    let requests = 0;
    let active = 0;
    let maximumActive = 0;
    let maximumWaiting = 0;
    let maximumGroup = 0;
    let maximumPendingMs = 0;
    let lastTransport: RelayTransportStats | undefined;
    // Keep the real encoder and request path, but do not retain 900 MB of base64
    // in vi.fn call history. Existing small tests inspect every wire field.
    relay = new OpenaiDiscordRelay({
      begin,
      append,
      appendBatches: async (id, batches) => {
        requests += 1;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        maximumGroup = Math.max(maximumGroup, batches.length);
        expect(batches.length).toBeGreaterThanOrEqual(1);
        expect(batches.length).toBeLessThanOrEqual(3);
        expect(
          JSON.stringify({ sessionId: id, batches }).length
        ).toBeLessThanOrEqual(163_840);
        for (const value of batches) {
          expect(value.sequence).toBe(received.length);
          expect(value.pcmBase64).toHaveLength(51_200);
          received.push(value.sequence);
        }
        await Promise.resolve();
        active -= 1;
        return snapshot(id, "streaming", batches.at(-1)!.sequence + 1);
      },
      stop,
      onState: value => states.push(value),
      onError,
      onTransport: stats => {
        lastTransport = stats;
        maximumPendingMs = Math.max(maximumPendingMs, stats.pendingUploadMs);
        const run = (relay as unknown as { run: { queue: unknown[] } | null })
          .run;
        maximumWaiting = Math.max(maximumWaiting, run?.queue.length ?? 0);
      },
    });
    expect(RELAY_MAX_BATCHES).toBe(18_000);
    expect(RELAY_MAX_BATCHES * RELAY_BATCH_MS).toBe(60 * 60_000);
    await relay.start();
    await relay.attach(remote.stream);
    const oldHandler = captures[0].port.onmessage!;
    const pcm = batch();
    // Six live chunks at a time exercise immediate upload and grouped draining;
    // all 18,000 batches still pass through enqueue, encode and acknowledgement.
    for (let index = 0; index < RELAY_MAX_BATCHES; index += 6) {
      for (let offset = 0; offset < 6; offset++) emit(pcm);
      await flush();
    }
    expect(received).toEqual(
      Array.from({ length: 18_000 }, (_, index) => index)
    );
    expect(states.at(-1)).toMatchObject({
      phase: "streaming",
      receivedBatches: 18_000,
    });
    expect(maximumActive).toBe(1);
    expect(active).toBe(0);
    expect(maximumWaiting).toBeLessThanOrEqual(6);
    expect(maximumGroup).toBe(3);
    expect(maximumPendingMs).toBeLessThanOrEqual(1_800);
    expect(stop).not.toHaveBeenCalled();
    const count = requests;
    emit(pcm);
    await flush();
    expect(requests).toBe(count);
    expect(lastTransport?.pendingUploadMs).toBe(0);
    expect(states.at(-1)).toMatchObject({
      phase: "stopped",
      receivedBatches: 18_000,
    });
    expect(states.at(-1)?.message).toContain("60-minute");
    oldHandler({ data: pcm });
    await vi.advanceTimersByTimeAsync(RELAY_MAX_SECONDS * 1_000);
    expect(requests).toBe(count);
    expect(append).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  }, 120_000);

  it("does not let a transport consumer Stop at request publication launch another upload", async () => {
    const { appendBatches, onTransport, transport } = groupedRelay();
    onTransport.mockImplementation(stats => {
      transport.push(stats);
      if (stats.pendingUploadMs > 0 && stats.lastUploadBatchCount > 0)
        relay.stop();
    });
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    await flush();
    expect(appendBatches).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(transport.at(-1)?.pendingUploadMs).toBe(0);
    expect(states.at(-1)?.phase).toBe("stopped");
  });

  it.each(["stop", "transport", "state"])(
    "does not let old terminal %s callbacks overwrite or stop a reentrant new session",
    async origin => {
      let oldId = "";
      let armed = false;
      let restarted = false;
      let nextStart: Promise<void> | undefined;
      const restart = () => {
        if (restarted) return;
        restarted = true;
        nextStart = relay.start();
        void nextStart.catch(() => undefined);
      };
      const appendBatches = vi.fn(
        async (
          id: string,
          batches: Array<{ sequence: number; pcmBase64: string }>
        ) => snapshot(id, "streaming", batches.at(-1)!.sequence + 1)
      );
      relay = new OpenaiDiscordRelay({
        begin,
        append,
        appendBatches,
        stop: id => {
          const response = stop(id);
          if (armed && origin === "stop" && id === oldId) restart();
          return response;
        },
        onTransport: () => {
          if (armed && origin === "transport") restart();
        },
        onState: value => {
          states.push(value);
          if (
            armed &&
            origin === "state" &&
            value.sessionId === oldId &&
            value.phase === "error"
          )
            restart();
        },
        onError: message => {
          onError(message);
          relay.stop();
        },
      });
      await relay.start();
      oldId = begin.mock.calls[0][0];
      await relay.attach(remote.stream);
      armed = true;
      emit(new ArrayBuffer(2));
      expect(restarted).toBe(true);
      await nextStart;
      await flush();
      const newId = begin.mock.calls[1][0];
      expect(newId).not.toBe(oldId);
      const nextIndex = states.findIndex(value => value.sessionId === newId);
      expect(nextIndex).toBeGreaterThanOrEqual(0);
      expect(
        states.slice(nextIndex).every(value => value.sessionId === newId)
      ).toBe(true);
      expect(states.at(-1)).toMatchObject({
        sessionId: newId,
        phase: "buffering",
      });
      expect(onError).not.toHaveBeenCalled();
      expect(stop.mock.calls.map(call => call[0])).toEqual([oldId]);
      await relay.attach(remote.stream);
      emit();
      await flush();
      expect(appendBatches).toHaveBeenCalledTimes(1);
      expect(appendBatches.mock.calls[0][0]).toBe(newId);
      expect(states.at(-1)).toMatchObject({
        sessionId: newId,
        phase: "streaming",
      });
    }
  );

  it("disposes pending grouped delivery without publishing any terminal or late transport stats", async () => {
    const { appendBatches, transport } = groupedRelay();
    const delivery = deferred<RelaySnapshot>();
    appendBatches.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    emit();
    const count = transport.length;
    relay.dispose();
    delivery.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
    await flush();
    expect(transport).toHaveLength(count);
    expect(appendBatches).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("bounds the backlog at six pending batches and stops rather than accumulating", async () => {
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    const handler = captures[0].port.onmessage!;
    emit();
    for (let index = 0; index < 6; index++) emit();
    expect(onError).not.toHaveBeenCalled();
    emit();
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("fell behind")
    );
    for (let index = 0; index < 100; index++) handler({ data: batch() });
    delivery.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
    await flush();
    expect(append).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.phase).toBe("error");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(captures[0].port.onmessage).toBeNull();
  });

  it("times out a hung upload independently, discards backlog and ignores late success", async () => {
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    emit();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("delivery timed out")
    );
    delivery.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
    await flush();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(append).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.phase).toBe("error");
  });

  it("never repeats a failed batch and does not leak arbitrary delivery errors", async () => {
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    emit();
    emit();
    delivery.reject(new Error("private-token-and-audio-content"));
    await flush();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(append).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.stringContaining("delivery failed")
    );
    expect(JSON.stringify(states)).not.toContain("private-token");
    expect(JSON.stringify(onError.mock.calls)).not.toContain("private-token");
  });

  it("ignores a stopped upload and a stale port handler after a new explicit start", async () => {
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    await relay.start();
    await relay.attach(remote.stream);
    const oldId = begin.mock.calls[0][0];
    const oldHandler = captures[0].port.onmessage!;
    emit();
    emit();
    relay.stop();
    await relay.start();
    await relay.attach(remote.stream);
    const newId = begin.mock.calls[1][0];
    oldHandler({ data: batch() });
    delivery.resolve(snapshot(oldId, "streaming", 1));
    await flush();
    expect(append).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.sessionId).toBe(newId);
    emit();
    await flush();
    expect(append.mock.calls.map(call => [call[0], call[1]])).toEqual([
      [oldId, 0],
      [newId, 0],
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  for (const data of [
    null,
    "not-pcm",
    new Uint8Array(38_400),
    new ArrayBuffer(2),
  ])
    it(`rejects invalid worklet payload ${Object.prototype.toString.call(data)}`, async () => {
      await relay.start();
      await relay.attach(remote.stream);
      emit(data);
      expect(onError).toHaveBeenCalledWith(
        expect.stringContaining("invalid batch")
      );
      expect(append).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledTimes(1);
    });

  it("rejects stale or malformed snapshots instead of publishing unsafe transport state", async () => {
    begin.mockImplementationOnce(async () => snapshot("wrong-session"));
    await expect(relay.start()).rejects.toThrow();
    await relay.start();
    await relay.attach(remote.stream);
    append.mockImplementationOnce(async (id: string) => ({
      ...snapshot(id),
      bufferedMs: Number.POSITIVE_INFINITY,
    }));
    emit();
    await flush();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(states.at(-1)?.phase).toBe("error");
    expect(JSON.stringify(states)).not.toContain("private-provider");
  });

  it("continues real legacy delivery beyond 120 seconds and sequence 600, then Stop cancels pending delivery without replay", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    const startedAt = Date.now();
    const handler = captures[0].port.onmessage!;
    const pcm = batch();
    for (let index = 0; index < 605; index++) {
      await vi.advanceTimersByTimeAsync(RELAY_BATCH_MS);
      emit(pcm);
      await flush();
    }
    expect(Date.now() - startedAt).toBe(121_000);
    expect(append.mock.calls.map(call => call[1])).toEqual(
      Array.from({ length: 605 }, (_, index) => index)
    );
    expect(states.at(-1)).toMatchObject({
      phase: "streaming",
      receivedBatches: 605,
    });
    expect(stop).not.toHaveBeenCalled();
    const delivery = deferred<RelaySnapshot>();
    append.mockReturnValueOnce(delivery.promise);
    emit(pcm);
    emit(pcm);
    relay.stop();
    const stateCount = states.length;
    delivery.resolve(snapshot(begin.mock.calls[0][0], "streaming", 606));
    handler({ data: pcm });
    await vi.advanceTimersByTimeAsync(RELAY_MAX_SECONDS * 1_000);
    expect(append).toHaveBeenCalledTimes(606);
    expect(append.mock.calls.at(-1)?.[1]).toBe(605);
    expect(states).toHaveLength(stateCount);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(captures[0].port.postMessage).toHaveBeenCalledWith({ type: "stop" });
    expect(onError).not.toHaveBeenCalled();
  }, 15_000);

  it("caps legacy delivery after sequence 17,999 without sending sequence 18,000", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    // The full grouped test exercises every sequence. Fast-forward this second
    // callback path's counter to check the same final bound without re-encoding.
    const run = (relay as unknown as { run: { nextSequence: number } }).run;
    run.nextSequence = RELAY_MAX_BATCHES - 2;
    for (let index = 0; index < 2; index++) {
      emit();
      await flush();
    }
    expect(append.mock.calls.map(call => call[1])).toEqual([17_998, 17_999]);
    expect(states.at(-1)).toMatchObject({
      phase: "streaming",
      receivedBatches: 18_000,
    });
    emit();
    await flush();
    expect(append).toHaveBeenCalledTimes(2);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(states.at(-1)?.message).toContain("60-minute");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("displays cumulative silence beyond two minutes up to 180,000 frames without expanding the buffer display clamp", async () => {
    begin.mockImplementationOnce(async (id: string) => ({
      ...snapshot(id),
      bufferedMs: 999_999,
      silenceFrames: 6_001.9,
      receivedBatches: 601.9,
    }));
    await relay.start();
    expect(states.at(-1)).toMatchObject({
      bufferedMs: 120_000,
      silenceFrames: 6_001,
      receivedBatches: 601,
    });
    await relay.attach(remote.stream);
    append.mockImplementationOnce(async (id: string) => ({
      ...snapshot(id, "streaming"),
      bufferedMs: 999_999,
      silenceFrames: 999_999,
      receivedBatches: 99_999,
    }));
    emit();
    await flush();
    expect(states.at(-1)).toMatchObject({
      bufferedMs: 120_000,
      silenceFrames: 180_000,
      receivedBatches: 18_000,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("stops at the wall-clock cap and cleans nodes, port and context without stopping tracks", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    expect(RELAY_MAX_SECONDS).toBe(3_600);
    await vi.advanceTimersByTimeAsync(3_600_000 - 1);
    expect(states.at(-1)?.phase).toBe("buffering");
    expect(stop).not.toHaveBeenCalled();
    emit();
    await flush();
    expect(states.at(-1)?.phase).toBe("streaming");
    const handler = captures[0].port.onmessage!;
    await vi.advanceTimersByTimeAsync(1);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(states.at(-1)?.message).toContain("60-minute");
    expect(captures[0].port.postMessage).toHaveBeenCalledWith({ type: "stop" });
    expect(captures[0].port.close).toHaveBeenCalledTimes(1);
    expect(contexts[0].source.disconnect).toHaveBeenCalledTimes(1);
    expect(captures[0].disconnect).toHaveBeenCalledTimes(1);
    expect(contexts[0].mute.disconnect).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    handler({ data: batch() });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(append).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("processor failure stops safely and cleanup survives throwing disconnect, port and close", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    const fail = () => {
      throw new Error("private-browser-teardown");
    };
    contexts[0].source.disconnect.mockImplementationOnce(fail);
    captures[0].port.postMessage.mockImplementationOnce(fail);
    captures[0].port.close.mockImplementationOnce(fail);
    contexts[0].close.mockImplementationOnce(fail);
    captures[0].onprocessorerror?.();
    expect(captures[0].disconnect).toHaveBeenCalledTimes(1);
    expect(contexts[0].mute.disconnect).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(states)).not.toContain("private-browser");
  });

  it("disposes active capture without publishing another state or accepting late messages", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    const handler = captures[0].port.onmessage!;
    const count = states.length;
    relay.dispose();
    handler({ data: batch() });
    await flush();
    expect(states).toHaveLength(count);
    expect(append).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(captures[0].port.close).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});

type SyntheticProcessor = {
  active: boolean;
  batches: number;
  frames: number;
  buffer: ArrayBuffer | null;
  pcm: DataView | null;
  port: {
    postMessage: ReturnType<typeof vi.fn>;
    onmessage: null | ((event: { data: unknown }) => void);
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};
function worklet(
  rate = 48_000,
  ...options: [] | [unknown]
): SyntheticProcessor {
  let Processor!: new (options?: unknown) => SyntheticProcessor;
  class Base {
    port = { postMessage: vi.fn(), onmessage: null };
  }
  runInNewContext(
    readFileSync(
      `${process.cwd()}/client/public/openai-discord-capture.js`,
      "utf8"
    ),
    {
      AudioWorkletProcessor: Base,
      ArrayBuffer,
      DataView,
      Math,
      Number,
      sampleRate: rate,
      registerProcessor: (name: string, constructor: typeof Processor) => {
        expect(name).toBe("openai-discord-capture");
        Processor = constructor;
      },
    }
  );
  return new Processor(
    options.length
      ? options[0]
      : { processorOptions: { maxBatches: RELAY_MAX_BATCHES } }
  );
}

describe("actual remote PCM AudioWorklet (VM, synthetic inputs only)", () => {
  it("emits exactly one transferable 38400-byte stereo PCM16LE batch per 75 128-frame quanta", () => {
    const processor = worklet();
    const left = new Float32Array(128).fill(0.5);
    const right = new Float32Array(128).fill(-0.5);
    const output = [
      new Float32Array(128).fill(1),
      new Float32Array(128).fill(1),
    ];
    for (let quantum = 0; quantum < 74; quantum++)
      expect(processor.process([[left, right]], [output])).toBe(true);
    expect(processor.port.postMessage).not.toHaveBeenCalled();
    processor.process([[left, right]], [output]);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(1);
    const [pcm, transfers] = processor.port.postMessage.mock.calls[0];
    expect(pcm).toBeInstanceOf(ArrayBuffer);
    expect(pcm.byteLength).toBe(38_400);
    expect(transfers).toEqual([pcm]);
    const view = new DataView(pcm);
    expect(view.getInt16(0, true)).toBe(16_384);
    expect(view.getInt16(2, true)).toBe(-16_384);
    expect(view.getInt16(38_396, true)).toBe(16_384);
    expect(view.getInt16(38_398, true)).toBe(-16_384);
    expect(output.every(channel => channel.every(value => value === 0))).toBe(
      true
    );
    for (let quantum = 0; quantum < 75; quantum++)
      processor.process([[left, right]], [output]);
    const next = processor.port.postMessage.mock.calls[1][0];
    expect(next).not.toBe(pcm);
    expect(view.getInt16(0, true)).toBe(16_384);
  });

  it("duplicates mono, sanitizes non-finite values and clamps PCM boundaries", () => {
    const processor = worklet();
    const mono = new Float32Array(9_600);
    mono.set([-2, -1, -0.5, 0, 0.5, 1, 2, NaN, Infinity, -Infinity]);
    processor.process([[mono]], []);
    const view = new DataView(processor.port.postMessage.mock.calls[0][0]);
    const expected = [-32768, -32768, -16384, 0, 16384, 32767, 32767, 0, 0, 0];
    expected.forEach((value, frame) => {
      expect(view.getInt16(frame * 4, true)).toBe(value);
      expect(view.getInt16(frame * 4 + 2, true)).toBe(value);
    });
  });

  it("uses only the first two channels without surround downmix or monitor output", () => {
    const processor = worklet();
    const left = new Float32Array(9_600).fill(1);
    const right = new Float32Array(9_600).fill(-1);
    const ignored = new Float32Array(9_600).fill(0.75);
    processor.process([[left, right, ignored]], []);
    const view = new DataView(processor.port.postMessage.mock.calls[0][0]);
    expect(view.getInt16(0, true)).toBe(32767);
    expect(view.getInt16(2, true)).toBe(-32768);
  });

  it("preserves an exact batch boundary across irregular render sizes", () => {
    const processor = worklet();
    processor.process([[new Float32Array(9_599).fill(1)]], []);
    expect(processor.port.postMessage).not.toHaveBeenCalled();
    processor.process([[new Float32Array([0.5, -1])]], []);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(1);
    const first = new DataView(processor.port.postMessage.mock.calls[0][0]);
    expect(first.getInt16(38_396, true)).toBe(16_384);
    processor.process([[new Float32Array(9_599)]], []);
    const second = new DataView(processor.port.postMessage.mock.calls[1][0]);
    expect(second.getInt16(0, true)).toBe(-32768);
    expect(second.getInt16(4, true)).toBe(0);
  });

  it("does not accumulate empty input or emit a partial batch after stop", () => {
    const processor = worklet();
    expect(processor.process([], [])).toBe(true);
    processor.process([[new Float32Array(9_599)]], []);
    processor.port.onmessage?.({ data: { type: "stop" } });
    expect(processor.process([[new Float32Array(128)]], [])).toBe(false);
    expect(processor.port.postMessage).not.toHaveBeenCalled();
    expect(processor.port.onmessage).toBeNull();
  });

  it("rejects a non-48 kHz context without emitting audio", () => {
    const unsupported = worklet(44_100);
    expect(unsupported.process([[new Float32Array(9_600)]], [])).toBe(false);
    expect(unsupported.port.postMessage).not.toHaveBeenCalled();
    expect(unsupported.buffer).toBeNull();
  });

  it.each([
    { label: "missing constructor options", options: undefined },
    { label: "null constructor options", options: null },
    { label: "missing processor options", options: {} },
    { label: "null processor options", options: { processorOptions: null } },
    { label: "missing maxBatches", options: { processorOptions: {} } },
    ...[
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      "18000",
      true,
      {},
      null,
      undefined,
    ].map(maxBatches => ({
      label: `invalid maxBatches ${String(maxBatches)}`,
      options: { processorOptions: { maxBatches } },
    })),
  ])(
    "fails closed for $label instead of silently falling back to 600",
    ({ options }) => {
      const processor = worklet(48_000, options);
      const output = new Float32Array(128).fill(1);
      expect(processor.process([[new Float32Array(9_600)]], [[output]])).toBe(
        false
      );
      expect(processor.port.postMessage).not.toHaveBeenCalled();
      expect(processor.active).toBe(false);
      expect(processor.buffer).toBeNull();
      expect(processor.pcm).toBeNull();
      expect(output.every(value => value === 0)).toBe(true);
    }
  );

  it.each([1, 2, Number.MAX_SAFE_INTEGER])(
    "honors a positive safe integer maxBatches=%s",
    maxBatches => {
      const processor = worklet(48_000, { processorOptions: { maxBatches } });
      const pcm = new Float32Array(9_600);
      expect(processor.process([[pcm]], [])).toBe(maxBatches !== 1);
      expect(processor.port.postMessage).toHaveBeenCalledTimes(1);
      if (maxBatches === 2) {
        expect(processor.process([[pcm]], [])).toBe(false);
        expect(processor.port.postMessage).toHaveBeenCalledTimes(2);
      }
    }
  );

  it("actually emits beyond batch 600, then stops exactly at the configured 18,000 bound without an extra or partial batch", () => {
    const processor = worklet();
    const pcm = new Float32Array(9_600);
    for (let index = 0; index < 601; index++)
      expect(processor.process([[pcm]], [])).toBe(true);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(601);
    expect(processor.batches).toBe(601);
    expect(processor.active).toBe(true);
    expect(processor.buffer?.byteLength).toBe(38_400);
    // Exercise the real final two emissions without rendering 172 million
    // synthetic frames solely to advance a monotonic counter.
    processor.batches = RELAY_MAX_BATCHES - 2;
    processor.port.postMessage.mockClear();
    expect(processor.process([[pcm]], [])).toBe(true);
    expect(processor.batches).toBe(17_999);
    expect(processor.process([[new Float32Array(9_728)]], [])).toBe(false);
    expect(processor.batches).toBe(18_000);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(2);
    for (const [buffer, transfers] of processor.port.postMessage.mock.calls) {
      expect(buffer.byteLength).toBe(38_400);
      expect(transfers).toEqual([buffer]);
    }
    expect(processor.frames).toBe(0);
    expect(processor.buffer).toBeNull();
    expect(processor.pcm).toBeNull();
    expect(processor.process([[pcm]], [])).toBe(false);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(2);
  }, 15_000);
});
