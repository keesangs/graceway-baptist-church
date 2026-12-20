// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenaiMicrophoneCheck,
  type MicrophoneCheckState,
} from "../client/src/lib/openaiMicrophoneCheck";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class Track extends EventTarget {
  readyState: "live" | "ended" = "live";
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  addEventListener = vi.fn(
    (type: string, listener: EventListenerOrEventListenerObject | null) => {
      super.addEventListener(type, listener);
    }
  );
  removeEventListener = vi.fn(
    (type: string, listener: EventListenerOrEventListenerObject | null) => {
      super.removeEventListener(type, listener);
    }
  );
  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}
function stream(...tracks: Track[]) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
    track: tracks[0],
  };
}
class Node {
  disconnect = vi.fn();
  connect = vi.fn((target: unknown) => {
    // A destination connection is never audible, including during setup.
    if (target === destination)
      expect((this as unknown as Gain).gain.value).toBe(0);
    return target;
  });
}
class Analyser extends Node {
  fftSize = 0;
  getFloatTimeDomainData = vi.fn((samples: Float32Array) => {
    sampleBuffers.push(samples);
    samples.fill(0);
    writeSamples(samples);
  });
}
class Gain extends Node {
  gain = { value: 1 };
}
const destination = {};
let contexts: Context[];
let resume: () => Promise<void>;
let close: () => Promise<void>;
let writeSamples: (samples: Float32Array) => void;
let sampleBuffers: Float32Array[];
let constructorFailure: boolean;
class Context {
  destination = destination;
  source = new Node();
  analyser = new Analyser();
  mute = new Gain();
  resume = vi.fn(() => resume());
  close = vi.fn(() => close());
  createMediaStreamSource = vi.fn((_stream: unknown) => this.source);
  createAnalyser = vi.fn(() => this.analyser);
  createGain = vi.fn(() => this.mute);
  constructor() {
    if (constructorFailure) throw new Error("private browser failure");
    contexts.push(this);
  }
}
let input: ReturnType<typeof stream>;
let getUserMedia: ReturnType<typeof vi.fn>;
let fetcher: ReturnType<typeof vi.fn>;
let forbidden: ReturnType<typeof vi.fn>;
let states: MicrophoneCheckState[];
let check: OpenaiMicrophoneCheck;
let checks: OpenaiMicrophoneCheck[];
function createCheck(callback: (state: MicrophoneCheckState) => void) {
  const value = new OpenaiMicrophoneCheck(callback);
  checks.push(value);
  return value;
}
async function flush() {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
}
function last() {
  return states.at(-1)!;
}
function expectReleased(context = contexts[0], audio = input) {
  for (const track of audio.getTracks()) {
    expect(track.stop).toHaveBeenCalledTimes(1);
    for (const [type, listener] of track.addEventListener.mock.calls) {
      expect(track.removeEventListener).toHaveBeenCalledWith(type, listener);
    }
  }
  expect(context.source.disconnect).toHaveBeenCalledTimes(1);
  expect(context.analyser.disconnect).toHaveBeenCalledTimes(1);
  expect(context.mute.disconnect).toHaveBeenCalledTimes(1);
  expect(context.close).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  contexts = [];
  checks = [];
  states = [];
  sampleBuffers = [];
  writeSamples = () => {};
  resume = async () => {};
  close = async () => {};
  constructorFailure = false;
  input = stream(new Track());
  getUserMedia = vi.fn().mockResolvedValue(input);
  fetcher = vi.fn(() => {
    throw new Error("External fetch is forbidden");
  });
  forbidden = vi.fn(() => {
    throw new Error("External/audio recording API is forbidden");
  });
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("fetch", fetcher);
  for (const name of [
    "MediaRecorder",
    "RTCPeerConnection",
    "WebSocket",
    "XMLHttpRequest",
    "Audio",
  ]) {
    vi.stubGlobal(name, forbidden);
  }
  check = createCheck(state => states.push(state));
});
afterEach(() => {
  for (const value of checks) value.dispose();
  expect(fetcher).not.toHaveBeenCalled();
  expect(forbidden).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("explicit local-only microphone signal check", () => {
  it("does nothing on construction, only opens the exact selected mic after start, and resumes synchronously", async () => {
    expect(contexts).toHaveLength(0);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(states).toEqual([]);
    const starting = check.start("private-device-id");
    expect(contexts[0].resume).toHaveBeenCalledTimes(1);
    expect(getUserMedia).not.toHaveBeenCalled();
    await starting;
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        deviceId: { exact: "private-device-id" },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    expect(contexts[0].analyser.fftSize).toBe(2048);
    expect(contexts[0].createMediaStreamSource).toHaveBeenCalledWith(input);
    expect(contexts[0].source.connect).toHaveBeenCalledWith(
      contexts[0].analyser
    );
    expect(contexts[0].analyser.connect).toHaveBeenCalledWith(contexts[0].mute);
    expect(contexts[0].mute.connect).toHaveBeenCalledWith(destination);
    expect(last().phase).toBe("listening");
    expect(last().message).toContain(
      "Local only: no recording, no upload, no provider charge"
    );
    expect(last().message).toContain("not translation");
    expect(JSON.stringify(states)).not.toContain("private-device-id");
  });

  it("uses default input only when no device ID was supplied, with no device enumeration", async () => {
    await check.start();
    expect(getUserMedia.mock.calls[0][0].audio).not.toHaveProperty("deviceId");
    expect(Object.keys(navigator.mediaDevices)).toEqual(["getUserMedia"]);
  });

  it("treats the default-selector empty string as default input, not an exact empty device ID", async () => {
    await check.start("");
    expect(getUserMedia.mock.calls[0][0].audio).not.toHaveProperty("deviceId");
    expect(last().phase).toBe("listening");
  });

  it("measures silence on a reusable 2048-sample buffer, then auto-stops at 10 seconds", async () => {
    await check.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(last()).toMatchObject({
      phase: "listening",
      level: 0,
      peak: 0,
      signalDetected: false,
    });
    expect(input.track.stop).not.toHaveBeenCalled();
    expect(new Set(sampleBuffers).size).toBe(1);
    expect(sampleBuffers[0]).toHaveLength(2048);
    expect(contexts[0].analyser.getFloatTimeDomainData).toHaveBeenCalledTimes(
      99
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(last()).toMatchObject({
      phase: "stopped",
      level: 0,
      peak: 0,
      signalDetected: false,
    });
    expect(last().message).toContain("no microphone signal");
    expectReleased();
    const count = states.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states).toHaveLength(count);
  });

  it("derives RMS, preserves maximum RMS, and treats a noise-floor threshold as energy rather than speech", async () => {
    writeSamples = samples => {
      for (let index = 0; index < samples.length / 2; index += 1)
        samples[index] = 0.02;
    };
    await check.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(last().level).toBeCloseTo(Math.sqrt(0.02 ** 2 / 2), 6);
    expect(last().peak).toBe(last().level);
    expect(last().signalDetected).toBe(true);
    expect(last().message).toContain("not proof of speech");
    const peak = last().peak;
    writeSamples = samples => samples.fill(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(last()).toMatchObject({ level: 0, peak, signalDetected: true });
    await vi.advanceTimersByTimeAsync(9_800);
    expect(last()).toMatchObject({
      phase: "stopped",
      level: 0,
      peak,
      signalDetected: true,
    });
    expectReleased();
  });

  it("does not detect nonzero energy below 0.005 but does detect a value above it", async () => {
    writeSamples = samples => samples.fill(0.004);
    await check.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(last().level).toBeCloseTo(0.004);
    expect(last().signalDetected).toBe(false);
    writeSamples = samples => samples.fill(0.0051);
    await vi.advanceTimersByTimeAsync(100);
    expect(last().signalDetected).toBe(true);
  });

  it("clamps invalid and out-of-range float samples to finite bounded energy", async () => {
    writeSamples = samples => {
      samples.fill(Number.NaN);
      samples[0] = Number.POSITIVE_INFINITY;
      samples[1] = Number.NEGATIVE_INFINITY;
    };
    await check.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(last()).toMatchObject({ level: 0, peak: 0, signalDetected: false });
    writeSamples = samples => {
      samples.fill(4);
      samples[0] = -4;
    };
    await vi.advanceTimersByTimeAsync(100);
    expect(last()).toMatchObject({ level: 1, peak: 1, signalDetected: true });
  });

  it("zeros the working sample buffer and releases every track, listener, graph node, context and timer on stop", async () => {
    input = stream(new Track(), new Track());
    getUserMedia.mockResolvedValue(input);
    writeSamples = samples => samples.fill(0.5);
    await check.start();
    await vi.advanceTimersByTimeAsync(100);
    const samples = sampleBuffers[0];
    expect(samples[0]).toBe(0.5);
    check.stop();
    expect(samples.every(value => value === 0)).toBe(true);
    expect(last()).toMatchObject({
      phase: "stopped",
      level: 0,
      peak: 0.5,
      signalDetected: true,
    });
    expectReleased();
    check.stop();
    check.dispose();
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it("bounds a hung permission setup at 20 seconds and stops a late stream without reviving it", async () => {
    const permission = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValue(permission.promise);
    const started = check.start();
    await flush();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(last().phase).toBe("checking");
    await vi.advanceTimersByTimeAsync(1);
    await started;
    expect(last().phase).toBe("error");
    expect(last().message).toContain("timed out");
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(check.hasPendingPermission()).toBe(true);
    const terminal = { ...last() };
    const count = states.length;
    permission.resolve(input);
    await flush();
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].createMediaStreamSource).not.toHaveBeenCalled();
    expect(states).toHaveLength(count + 1);
    expect(last()).toEqual(terminal);
    expect(check.hasPendingPermission()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a hung context resume at 20 seconds and ignores its eventual resolution", async () => {
    const resuming = deferred<void>();
    resume = () => resuming.promise;
    const started = check.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await started;
    expect(last().phase).toBe("error");
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    const count = states.length;
    resuming.resolve();
    await flush();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(states).toHaveLength(count);
  });

  it.each([
    ["NotAllowedError", "permission was denied"],
    ["SecurityError", "permission was denied"],
    ["NotFoundError", "selected microphone is unavailable"],
    ["OverconstrainedError", "selected microphone is unavailable"],
    ["NotReadableError", "selected microphone is unavailable"],
    ["AbortError", "selected microphone is unavailable"],
    ["UnknownPrivateError", "could not start"],
  ])("uses only a safe fixed message for %s", async (name, message) => {
    getUserMedia.mockRejectedValue({
      name,
      message: "private secret device label",
      constraint: "private-device",
    });
    await check.start("private-device-id");
    expect(last().phase).toBe("error");
    expect(last().message).toContain(message);
    expect(JSON.stringify(states)).not.toContain("private");
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not leak arbitrary thrown objects or exception getters", async () => {
    getUserMedia.mockRejectedValue({
      get name() {
        throw new Error("private");
      },
    });
    await check.start();
    expect(last().phase).toBe("error");
    expect(last().message).not.toContain("private");
  });

  it("stops promptly while resume is pending, and a late old resume cannot affect a new listening check", async () => {
    const resuming = deferred<void>();
    resume = () => resuming.promise;
    const old = check.start();
    check.stop();
    await old;
    expect(getUserMedia).not.toHaveBeenCalled();
    resume = async () => {};
    await check.start("new-input");
    expect(last().phase).toBe("listening");
    const count = states.length;
    resuming.resolve();
    await flush();
    expect(states).toHaveLength(count);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(input.track.stop).not.toHaveBeenCalled();
    check.stop();
    expectReleased(contexts[1]);
  });

  it("allows restart while an old permission is pending, keeps one prompt open, and stops only the stale stream", async () => {
    const permission = deferred<ReturnType<typeof stream>>();
    const oldInput = input;
    const newInput = stream(new Track());
    getUserMedia
      .mockReturnValueOnce(permission.promise)
      .mockResolvedValueOnce(newInput);
    const old = check.start("old-input");
    await flush();
    check.stop();
    await old;
    const next = check.start("new-input");
    expect(contexts[1].resume).toHaveBeenCalledTimes(1);
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(last().phase).toBe("checking");
    permission.resolve(oldInput);
    await next;
    expect(oldInput.track.stop).toHaveBeenCalledTimes(1);
    expect(newInput.track.stop).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia.mock.calls[1][0].audio.deviceId).toEqual({
      exact: "new-input",
    });
    expect(contexts[0].createMediaStreamSource).not.toHaveBeenCalled();
    expect(last().phase).toBe("listening");
    check.stop();
    expectReleased(contexts[1], newInput);
  });

  it("does not accumulate permission requests across repeated stopped and timed-out restarts", async () => {
    const permission = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValue(permission.promise);
    const first = check.start();
    await flush();
    check.stop();
    await first;
    const second = check.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await second;
    const third = check.start();
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    check.stop();
    await third;
    permission.resolve(input);
    await flush();
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("consumes a late permission rejection after stop without notifying or touching a waiting restart", async () => {
    const permission = deferred<ReturnType<typeof stream>>();
    getUserMedia
      .mockReturnValueOnce(permission.promise)
      .mockResolvedValueOnce(input);
    const first = check.start();
    await flush();
    check.stop();
    await first;
    const second = check.start();
    permission.reject(new Error("private permission failure"));
    await second;
    expect(last().phase).toBe("listening");
    expect(input.track.stop).not.toHaveBeenCalled();
    expect(JSON.stringify(states)).not.toContain("private");
  });

  it("double start cannot create duplicate contexts, prompts, graphs or timers", async () => {
    const permission = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValue(permission.promise);
    const first = check.start();
    await check.start("ignored");
    await flush();
    expect(contexts).toHaveLength(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    permission.resolve(input);
    await first;
    await check.start();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].createMediaStreamSource).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2);
  });

  it("releases resources and removes its ended listeners when the microphone ends", async () => {
    await check.start();
    input.track.end();
    expect(last().phase).toBe("error");
    expect(last().message).toContain("input ended");
    expectReleased();
    const count = states.length;
    input.track.dispatchEvent(new Event("ended"));
    expect(states).toHaveLength(count);
  });

  it("does not begin analysis on an already-ended or missing audio track", async () => {
    input.track.readyState = "ended";
    await check.start();
    expect(last().phase).toBe("error");
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].createMediaStreamSource).not.toHaveBeenCalled();
    getUserMedia.mockResolvedValue(stream());
    await check.start();
    expect(last().phase).toBe("error");
  });

  it("dispose releases a listening check, zeroes samples, prevents notifications and is terminal", async () => {
    writeSamples = samples => samples.fill(0.25);
    await check.start();
    await vi.advanceTimersByTimeAsync(100);
    const count = states.length;
    check.dispose();
    expectReleased();
    expect(sampleBuffers[0].every(value => value === 0)).toBe(true);
    check.stop();
    await check.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states).toHaveLength(count);
    expect(contexts).toHaveLength(1);
  });

  it("dispose while permission is pending resolves start and stops any late stream without callbacks", async () => {
    const permission = deferred<ReturnType<typeof stream>>();
    getUserMedia.mockReturnValue(permission.promise);
    const started = check.start();
    await flush();
    const count = states.length;
    check.dispose();
    await started;
    permission.resolve(input);
    await flush();
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
    expect(states).toHaveLength(count);
  });

  it.each(["checking", "listening", "sample", "stopped"])(
    "callback throws during %s cannot strand resources or reject start",
    async stage => {
      const callback = vi.fn((state: MicrophoneCheckState) => {
        if (
          state.phase === stage ||
          (stage === "sample" && state.phase === "listening" && state.level > 0)
        )
          throw new Error("UI failure");
      });
      check = createCheck(callback);
      writeSamples = samples => samples.fill(0.25);
      await expect(check.start()).resolves.toBeUndefined();
      if (stage === "sample") await vi.advanceTimersByTimeAsync(100);
      if (stage === "stopped") check.stop();
      expect(contexts[0].close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      if (stage === "checking") expect(getUserMedia).not.toHaveBeenCalled();
      else expectReleased();
    }
  );

  it("callback snapshots cannot mutate internal peak or phase", async () => {
    check = createCheck(state => {
      states.push({ ...state });
      state.peak = 900;
      state.phase = "error";
    });
    await check.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(last()).toMatchObject({
      phase: "listening",
      peak: 0,
      signalDetected: false,
    });
  });

  it.each(["reject", "throw"])(
    "handles context resume %s without opening a microphone",
    async mode => {
      resume = () => {
        if (mode === "throw") throw new Error("private resume failure");
        return Promise.reject(new Error("private resume failure"));
      };
      await expect(check.start()).resolves.toBeUndefined();
      expect(last().phase).toBe("error");
      expect(JSON.stringify(states)).not.toContain("private");
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(contexts[0].close).toHaveBeenCalledTimes(1);
    }
  );

  it("consumes a late resume rejection after stop and does not revive a disposed check", async () => {
    const resuming = deferred<void>();
    resume = () => resuming.promise;
    const started = check.start();
    check.stop();
    await started;
    const count = states.length;
    check.dispose();
    resuming.reject(new Error("private late failure"));
    await flush();
    expect(states).toHaveLength(count);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each(["reject", "throw"])(
    "ignores context close %s while still releasing tracks, nodes, buffers and timers",
    async mode => {
      close = () => {
        if (mode === "throw") throw new Error("private close failure");
        return Promise.reject(new Error("private close failure"));
      };
      await check.start();
      expect(() => check.stop()).not.toThrow();
      await flush();
      expectReleased();
      expect(last().phase).toBe("stopped");
    }
  );

  it("cleans up a partially created graph when a browser audio operation throws", async () => {
    const resuming = deferred<void>();
    resume = () => resuming.promise;
    const started = check.start();
    contexts[0].createAnalyser.mockImplementation(() => {
      throw new Error("private audio failure");
    });
    resuming.resolve();
    await started;
    expect(last().phase).toBe("error");
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(contexts[0].source.disconnect).toHaveBeenCalledTimes(1);
    expect(contexts[0].close).toHaveBeenCalledTimes(1);
  });

  it("cleans up if reading float samples fails", async () => {
    await check.start();
    contexts[0].analyser.getFloatTimeDomainData.mockImplementation(() => {
      throw new Error("private sample failure");
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(last().phase).toBe("error");
    expectReleased();
  });

  it("continues cleanup if one track stop or node disconnect throws", async () => {
    const other = new Track();
    input = stream(new Track(), other);
    getUserMedia.mockResolvedValue(input);
    await check.start();
    input.track.stop.mockImplementation(() => {
      throw new Error("private track failure");
    });
    contexts[0].source.disconnect.mockImplementation(() => {
      throw new Error("private node failure");
    });
    expect(() => check.stop()).not.toThrow();
    expectReleased();
  });

  it.each(["context", "microphone", "constructor"])(
    "shows a safe unsupported/setup error for missing %s support",
    async missing => {
      if (missing === "context") vi.stubGlobal("AudioContext", undefined);
      if (missing === "microphone")
        vi.stubGlobal("navigator", { mediaDevices: {} });
      if (missing === "constructor") constructorFailure = true;
      await check.start();
      expect(last().phase).toBe("error");
      expect(last().message).toContain("Local only");
      expect(JSON.stringify(states)).not.toContain("private");
      expect(getUserMedia).not.toHaveBeenCalled();
    }
  );
});
