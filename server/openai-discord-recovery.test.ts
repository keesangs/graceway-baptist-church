// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OpenaiDiscordRecovery,
  type DiscordRecoveryState,
} from "../client/src/lib/openaiDiscordRecovery";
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
function snapshot(
  id: string,
  phase: RelaySnapshot["phase"] = "buffering",
  count = 0
): RelaySnapshot {
  return {
    sessionId: id,
    phase,
    message: "private-response",
    bufferedMs: 0,
    silenceFrames: 0,
    receivedBatches: count,
  };
}
class Node {
  connect = vi.fn();
  disconnect = vi.fn();
}
const contexts: Context[] = [];
const captures: Capture[] = [];
let load: ReturnType<typeof vi.fn>;
class Context {
  sampleRate = 48_000;
  state = "running";
  destination = new Node();
  audioWorklet = { addModule: (...args: any[]) => load(...args) };
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.state = "closed";
  });
  createGain = vi.fn(() => Object.assign(new Node(), { gain: { value: 1 } }));
  createMediaStreamSource = vi.fn(() => new Node());
  constructor() {
    contexts.push(this);
  }
}
class Capture extends Node {
  port = {
    onmessage: null as null | ((event: { data: unknown }) => void),
    onmessageerror: null as null | (() => void),
    postMessage: vi.fn(),
    close: vi.fn(),
  };
  onprocessorerror: null | (() => void) = null;
  constructor() {
    super();
    captures.push(this);
  }
}
const emit = (
  capture = captures.at(-1)!,
  value: unknown = new ArrayBuffer(38_400)
) => capture.port.onmessage?.({ data: value });
async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
let recovery: OpenaiDiscordRecovery;
let begin: ReturnType<typeof vi.fn>;
let append: ReturnType<typeof vi.fn>;
let stop: ReturnType<typeof vi.fn>;
let bot: ReturnType<typeof vi.fn>;
let fatal: ReturnType<typeof vi.fn>;
let states: DiscordRecoveryState[];
let snapshots: RelaySnapshot[];
let track: { readyState: string; stop: ReturnType<typeof vi.fn> };
let stream: MediaStream;
function make(
  extra: Partial<ConstructorParameters<typeof OpenaiDiscordRecovery>[0]> = {}
) {
  recovery = new OpenaiDiscordRecovery({
    begin,
    append: async (id, sequence) => snapshot(id, "streaming", sequence + 1),
    appendBatches: append,
    stop,
    botStatus: bot,
    onState: next => snapshots.push(next),
    onRecovery: next => states.push(next),
    onFatal: fatal,
    ...extra,
  });
  return recovery;
}
async function live() {
  await recovery.start(true);
  recovery.providerState("live");
  await recovery.attach(stream);
}
beforeEach(() => {
  vi.useFakeTimers();
  contexts.length = captures.length = 0;
  load = vi.fn().mockResolvedValue(undefined);
  begin = vi.fn(async id => snapshot(id));
  append = vi.fn(async (id, batches) =>
    snapshot(id, "streaming", batches.at(-1).sequence + 1)
  );
  stop = vi.fn(async id => snapshot(id, "stopped"));
  bot = vi.fn().mockResolvedValue({
    state: "connected",
    queueDepth: 0,
    currentText: null,
    connectionDiagnostics: { voiceState: "ready" },
  });
  fatal = vi.fn();
  states = [];
  snapshots = [];
  track = { readyState: "live", stop: vi.fn() };
  stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("AudioWorkletNode", Capture);
  make();
});
afterEach(() => {
  recovery.dispose();
  expect(track.stop).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("discards old PCM and resumes only future capture with fresh UUID, zero sequence and the same stream", async () => {
  await live();
  const pending = deferred<RelaySnapshot>();
  append.mockReturnValueOnce(pending.promise);
  const old = captures[0];
  emit(old);
  for (let i = 0; i < 6; i++) emit(old);
  emit(old); // Exact existing six-wait-chunk overflow; old queue must be discarded.
  await flush();
  expect(states.at(-1)).toEqual({ phase: "backoff", attempts: 1 });
  expect(old.port.onmessage).toBeNull();
  expect(old.port.close).toHaveBeenCalledTimes(1);
  expect(contexts[0].close).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith(begin.mock.calls[0][0]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(states.at(-1)).toEqual({ phase: "resumed", attempts: 1 });
  expect(captures).toHaveLength(2);
  const id = begin.mock.calls[1][0];
  expect(id).not.toBe(begin.mock.calls[0][0]);
  expect(contexts[1].createMediaStreamSource).toHaveBeenCalledWith(stream);
  expect(append).toHaveBeenCalledTimes(1);
  pending.resolve(snapshot(begin.mock.calls[0][0], "streaming", 1));
  await flush();
  expect(append).toHaveBeenCalledTimes(1); // No resend or replay after old ACK.
  emit();
  await flush();
  expect(append).toHaveBeenCalledTimes(2);
  expect(append.mock.calls[1][0]).toBe(id);
  expect(append.mock.calls[1][1]).toHaveLength(1);
  expect(append.mock.calls[1][1][0].sequence).toBe(0);
  expect(fatal).not.toHaveBeenCalled();
});
it.each(["wrong UUID", "nonfinite counter", "wrong ACK"])(
  "never retries malformed %s",
  async fault => {
    await live();
    append.mockImplementationOnce(async id => {
      const result = snapshot(id, "streaming", 1);
      if (fault === "wrong UUID") result.sessionId = "wrong";
      if (fault === "nonfinite counter") result.bufferedMs = NaN;
      if (fault === "wrong ACK") result.receivedBatches = 2;
      return result;
    });
    emit();
    await flush();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(bot).not.toHaveBeenCalled();
  }
);
it.each(["processor", "invalid batch", "capture load"])(
  "never retries %s capture failure",
  async fault => {
    if (fault === "capture load")
      load.mockRejectedValueOnce(new Error("private-capture"));
    await live();
    if (fault === "processor") captures[0].onprocessorerror?.();
    if (fault === "invalid batch") emit(captures[0], new ArrayBuffer(1));
    await flush();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(bot).not.toHaveBeenCalled();
  }
);
it("consumes raw authorization errors without allowing the relay's masked onError to recover", async () => {
  await live();
  append.mockRejectedValueOnce(
    Object.assign(new Error("private-auth"), { data: { code: "UNAUTHORIZED" } })
  );
  emit();
  await flush();
  expect(fatal).toHaveBeenCalledWith(
    "Translation stopped because administrator access could not be verified."
  );
  await vi.advanceTimersByTimeAsync(70_000);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(bot).not.toHaveBeenCalled();
});
it("matching explicit server operator stop never auto-recovers", async () => {
  await live();
  recovery.observe(snapshot(begin.mock.calls[0][0], "stopped"));
  await vi.advanceTimersByTimeAsync(70_000);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(fatal).toHaveBeenCalledTimes(1);
});
it("Stop during recovery begin cleans the exact late UUID and cannot attach or publish", async () => {
  await live();
  const pending = deferred<RelaySnapshot>();
  begin.mockReturnValueOnce(pending.promise);
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(2000);
  const id = begin.mock.calls[1][0];
  recovery.stop();
  const count = snapshots.length;
  pending.resolve(snapshot(id));
  await flush();
  expect(stop.mock.calls.filter(call => call[0] === id)).toHaveLength(2);
  expect(captures).toHaveLength(1);
  expect(snapshots).toHaveLength(count);
  expect(states.some(state => state.phase === "resumed")).toBe(false);
});
it("Stop during recovery capture load cancels the new graph without touching the source track", async () => {
  await live();
  const pending = deferred<void>();
  load.mockReturnValueOnce(pending.promise);
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(2000);
  recovery.stop();
  pending.resolve();
  await flush();
  expect(captures).toHaveLength(1);
  expect(contexts[1].close).toHaveBeenCalledTimes(1);
  expect(states.some(state => state.phase === "resumed")).toBe(false);
});
it("stale status reads from a retired owner cannot stop or restart a successful recovery", async () => {
  const pending = deferred<RelaySnapshot>();
  const query = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockImplementation(async () =>
      snapshot(begin.mock.calls.at(-1)![0], "streaming")
    );
  make({ relayStatus: query });
  await live();
  await vi.advanceTimersByTimeAsync(1000);
  append.mockRejectedValueOnce(new Error("network"));
  emit();
  await flush();
  await vi.advanceTimersByTimeAsync(2000);
  pending.reject(new Error("private-stale-read"));
  await flush();
  await vi.advanceTimersByTimeAsync(1000);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(states.at(-1)?.phase).toBe("resumed");
  expect(fatal).not.toHaveBeenCalled();
});
it.each(["ready", "backoff", "waiting", "starting", "resumed"] as const)(
  "reentrant Stop from recovery %s callback cannot restore work",
  async phase => {
    make({
      onRecovery: next => {
        states.push(next);
        if (next.phase === phase) recovery.stop();
      },
    });
    if (phase === "ready") {
      await expect(recovery.start(true)).rejects.toThrow("Cancelled");
      expect(begin).not.toHaveBeenCalled();
      return;
    }
    await live();
    recovery.observe(undefined, new Error("network"));
    await vi.advanceTimersByTimeAsync(70_000);
    expect(begin).toHaveBeenCalledTimes(phase === "resumed" ? 2 : 1);
    expect(bot).toHaveBeenCalledTimes(
      ["backoff", "waiting"].includes(phase) ? 0 : 1
    );
    expect(fatal).not.toHaveBeenCalled();
  }
);
it("resetting budget requires an explicit new Start, and no more than sixty total recovery seconds", async () => {
  await live();
  bot.mockResolvedValue({ state: "reconnecting" });
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(30_000);
  bot.mockResolvedValue({
    state: "connected",
    queueDepth: 0,
    currentText: null,
    connectionDiagnostics: { voiceState: "ready" },
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(states.at(-1)?.phase).toBe("resumed");
  bot.mockResolvedValue({ state: "reconnecting" });
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(29_000);
  expect(states.at(-1)).toEqual({ phase: "disabled", attempts: 2 });
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(100_000);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(fatal).not.toHaveBeenCalled();
  await live();
  expect(states.at(-1)).toEqual({ phase: "ready", attempts: 0 });
});
it("recovers a matching bot connection failure poll before a pending append error without stopping live OpenAI", async () => {
  const pending = deferred<RelaySnapshot>();
  const query = vi.fn().mockImplementation(async () => {
    const id = begin.mock.calls.at(-1)![0];
    return begin.mock.calls.length === 1
      ? {
          ...snapshot(id, "error"),
          message: "Discord relay bot connection failed.",
        }
      : snapshot(id, "streaming");
  });
  make({ relayStatus: query });
  await live();
  const old = captures[0];
  append.mockReturnValueOnce(pending.promise);
  emit(old);
  await flush();
  await vi.advanceTimersByTimeAsync(1000);
  expect(query).toHaveBeenCalledTimes(1);
  expect(states.at(-1)).toEqual({ phase: "backoff", attempts: 1 });
  expect(fatal).not.toHaveBeenCalled();
  expect(old.port.onmessage).toBeNull();
  pending.reject(new Error("private-late-append-error"));
  await flush();
  await vi.advanceTimersByTimeAsync(2000);
  expect(states.at(-1)).toEqual({ phase: "resumed", attempts: 1 });
  expect(begin).toHaveBeenCalledTimes(2);
  const id = begin.mock.calls[1][0];
  expect(id).not.toBe(begin.mock.calls[0][0]);
  expect(contexts[1].createMediaStreamSource).toHaveBeenCalledWith(stream);
  expect(append).toHaveBeenCalledTimes(1);
  emit();
  await flush();
  expect(append).toHaveBeenCalledTimes(2);
  expect(append.mock.calls[1][0]).toBe(id);
  expect(append.mock.calls[1][1][0].sequence).toBe(0);
  expect(states.some(state => state.phase === "stopped")).toBe(false);
  expect(fatal).not.toHaveBeenCalled();
  expect(track.stop).not.toHaveBeenCalled();
});
it("debits successful recovery once before a resumed callback immediately starts another recovery", async () => {
  make({
    onRecovery: next => {
      states.push(next);
      if (next.phase === "resumed") {
        bot.mockResolvedValue({ state: "reconnecting" });
        recovery.observe(undefined, new Error("immediate-network-failure"));
      }
    },
  });
  await live();
  const started = Date.now();
  bot.mockResolvedValue({ state: "reconnecting" });
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(30_000);
  bot.mockResolvedValue({
    state: "connected",
    queueDepth: 0,
    currentText: null,
    connectionDiagnostics: { voiceState: "ready" },
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(states.filter(state => state.phase === "resumed")).toEqual([
    { phase: "resumed", attempts: 1 },
  ]);
  expect(states.at(-1)).toEqual({ phase: "backoff", attempts: 2 });
  await vi.advanceTimersByTimeAsync(28_999);
  expect(states.at(-1)).toEqual({ phase: "waiting", attempts: 2 });
  await vi.advanceTimersByTimeAsync(1);
  expect(Date.now() - started).toBe(60_000);
  expect(states.at(-1)).toEqual({ phase: "disabled", attempts: 2 });
  expect(begin).toHaveBeenCalledTimes(2);
  expect(fatal).not.toHaveBeenCalled();
  recovery.observe(undefined, new Error("network-after-exhaustion"));
  await vi.advanceTimersByTimeAsync(100_000);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(states.at(-1)).toEqual({ phase: "disabled", attempts: 2 });
});
it("keeps the session attempt budget when every resumed callback immediately reports another failure", async () => {
  make({
    onRecovery: next => {
      states.push(next);
      if (next.phase === "resumed")
        recovery.observe(undefined, new Error("immediate-network-failure"));
    },
  });
  await live();
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(1999);
  expect(begin).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(states.at(-1)).toEqual({ phase: "backoff", attempts: 2 });
  expect(begin).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3999);
  expect(begin).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(states.at(-1)).toEqual({ phase: "backoff", attempts: 3 });
  expect(begin).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(7999);
  expect(begin).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(states.filter(state => state.phase === "resumed")).toEqual([
    { phase: "resumed", attempts: 1 },
    { phase: "resumed", attempts: 2 },
    { phase: "resumed", attempts: 3 },
  ]);
  expect(states.at(-1)).toEqual({ phase: "disabled", attempts: 3 });
  expect(begin).toHaveBeenCalledTimes(4);
  for (const context of contexts.slice(1))
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(stream);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(begin).toHaveBeenCalledTimes(4);
  expect(fatal).not.toHaveBeenCalled();
});
it.each(["UNAUTHORIZED", "FORBIDDEN"])(
  "still stops live translation for explicit %s observation after recovery exhaustion",
  async code => {
    await live();
    bot.mockResolvedValue({ state: "reconnecting" });
    recovery.observe(undefined, new Error("network"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states.at(-1)).toEqual({ phase: "disabled", attempts: 1 });
    expect(fatal).not.toHaveBeenCalled();
    recovery.observe(
      undefined,
      Object.assign(new Error("private-auth"), { data: { code } })
    );
    expect(states.at(-1)).toEqual({ phase: "stopped", attempts: 1 });
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(fatal).toHaveBeenCalledWith(
      "Translation stopped because administrator access could not be verified."
    );
    await vi.advanceTimersByTimeAsync(100_000);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(fatal).toHaveBeenCalledTimes(1);
  }
);
it("honors a current-owner cleanup 403 while exhausting recovery", async () => {
  await live();
  bot.mockResolvedValue({ state: "reconnecting" });
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(2000);
  bot.mockResolvedValue({
    state: "connected",
    queueDepth: 0,
    currentText: null,
    connectionDiagnostics: { voiceState: "ready" },
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(states.at(-1)).toEqual({ phase: "resumed", attempts: 1 });
  bot.mockResolvedValue({ state: "reconnecting" });
  const cleanup = deferred<RelaySnapshot>();
  stop.mockReturnValueOnce(cleanup.promise);
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(57_000);
  expect(states.at(-1)).toEqual({ phase: "disabled", attempts: 2 });
  cleanup.reject(
    Object.assign(new Error("private-cleanup-auth"), {
      data: { httpStatus: 403 },
    })
  );
  await flush();
  expect(states.at(-1)).toEqual({ phase: "stopped", attempts: 2 });
  expect(fatal).toHaveBeenCalledTimes(1);
  expect(fatal).toHaveBeenCalledWith(
    "Translation stopped because administrator access could not be verified."
  );
  await vi.advanceTimersByTimeAsync(100_000);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(fatal).toHaveBeenCalledTimes(1);
});
it("ignores a stale retired-owner cleanup 403 after a new owner resumes", async () => {
  await live();
  const cleanup = deferred<RelaySnapshot>();
  stop.mockReturnValueOnce(cleanup.promise);
  recovery.observe(undefined, new Error("network"));
  await vi.advanceTimersByTimeAsync(2000);
  expect(states.at(-1)).toEqual({ phase: "resumed", attempts: 1 });
  cleanup.reject(
    Object.assign(new Error("private-stale-cleanup-auth"), {
      data: { httpStatus: 403 },
    })
  );
  await flush();
  expect(states.at(-1)).toEqual({ phase: "resumed", attempts: 1 });
  expect(fatal).not.toHaveBeenCalled();
  emit();
  await flush();
  expect(append).toHaveBeenCalledTimes(1);
  expect(append.mock.calls[0][0]).toBe(begin.mock.calls[1][0]);
});
