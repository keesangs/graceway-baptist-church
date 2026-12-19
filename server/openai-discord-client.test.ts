// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenaiDiscordRelay } from "../client/src/lib/openaiDiscordRelay";
import type { RelaySnapshot } from "../shared/openaiDiscordRelay";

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

  it("attaches only the passed stream using the fixed worklet URL and a silent graph", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    const context = contexts[0];
    const capture = captures[0];
    expect(load).toHaveBeenCalledWith("/openai-discord-capture.js");
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(remote.stream);
    expect(capture.name).toBe("openai-discord-capture");
    expect(capture.options).toMatchObject({
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCountMode: "max",
      channelInterpretation: "discrete",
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

  it("caps sequences at 0 through 599 without sending batch 600", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    for (let index = 0; index < 600; index++) {
      emit();
      await flush();
    }
    expect(append).toHaveBeenCalledTimes(600);
    expect(append.mock.calls.map(call => call[1])).toEqual(
      Array.from({ length: 600 }, (_, index) => index)
    );
    emit();
    await flush();
    expect(append).toHaveBeenCalledTimes(600);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(onError).not.toHaveBeenCalled();
  });

  it("stops at the wall-clock cap and cleans nodes, port and context without stopping tracks", async () => {
    await relay.start();
    await relay.attach(remote.stream);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(states.at(-1)?.message).toContain("two-minute");
    expect(captures[0].port.postMessage).toHaveBeenCalledWith({ type: "stop" });
    expect(captures[0].port.close).toHaveBeenCalledTimes(1);
    expect(contexts[0].source.disconnect).toHaveBeenCalledTimes(1);
    expect(captures[0].disconnect).toHaveBeenCalledTimes(1);
    expect(contexts[0].mute.disconnect).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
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
  port: {
    postMessage: ReturnType<typeof vi.fn>;
    onmessage: null | ((event: { data: unknown }) => void);
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};
function worklet(rate = 48_000): SyntheticProcessor {
  let Processor!: new () => SyntheticProcessor;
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
  return new Processor();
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

  it("rejects a non-48 kHz context and stops after 600 batches, never emitting batch 601", () => {
    const unsupported = worklet(44_100);
    expect(unsupported.process([[new Float32Array(9_600)]], [])).toBe(false);
    expect(unsupported.port.postMessage).not.toHaveBeenCalled();
    const processor = worklet();
    const pcm = new Float32Array(9_600);
    for (let index = 0; index < 600; index++)
      expect(processor.process([[pcm]], [])).toBe(index !== 599);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(600);
    expect(processor.process([[pcm]], [])).toBe(false);
    expect(processor.port.postMessage).toHaveBeenCalledTimes(600);
  });
});
