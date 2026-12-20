// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenaiTranslationSession,
  type TranslationAudioDiagnostics,
  type TranslationCredential,
  type TrialState,
} from "../client/src/lib/openaiTranslationSession";
import { TranslationAudioStatsSampler } from "../client/src/lib/openaiTranslationDiagnostics";
import { TRANSLATION_MAX_SECONDS } from "../shared/openaiTranslationPolicy";

const UNKNOWN: TranslationAudioDiagnostics = {
  microphoneEnabled: null,
  microphoneMuted: null,
  microphoneLevel: null,
  sentPackets: null,
  receivedPackets: null,
  englishLevel: null,
  statsAvailable: false,
};
const CANARY = "synthetic-private-canary-never-publish";
const peers: Peer[] = [];
function stream() {
  const track = {
    enabled: true,
    muted: false,
    label: CANARY,
    id: CANARY,
    stop: vi.fn(),
    onended: null as null | (() => void),
  };
  return { getTracks: () => [track], getAudioTracks: () => [track], track };
}
class Peer {
  connectionState = "new";
  onconnectionstatechange: null | (() => void) = null;
  ontrack: null | ((event: unknown) => void) = null;
  channel = {
    onmessage: null as null | ((event: { data: string }) => void),
    onerror: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
  };
  addTrack = vi.fn();
  createDataChannel = vi.fn(() => this.channel);
  createOffer = vi.fn(async () => ({
    type: "offer",
    sdp: `v=0\r\no=${CANARY}`,
  }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => {
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  });
  getStats: ReturnType<typeof vi.fn> | undefined = vi.fn(async () => new Map());
  close = vi.fn();
  constructor() {
    peers.push(this);
  }
}
function credential(): TranslationCredential {
  return {
    clientSecret: CANARY,
    expiresAt: Date.now() / 1000 + 60,
    model: "gpt-realtime-translate",
    targetLanguage: "en",
    pilotMaxSeconds: TRANSLATION_MAX_SECONDS,
  };
}
function report(...entries: Record<string, unknown>[]) {
  return new Map(entries.map((entry, index) => [String(index), entry]));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
let trial: OpenaiTranslationSession;
let input: ReturnType<typeof stream>;
let values: TranslationAudioDiagnostics[];
let states: TrialState[];
let createSession: ReturnType<typeof vi.fn>;
let getUserMedia: ReturnType<typeof vi.fn>;
let fetcher: ReturnType<typeof vi.fn>;
let onAudio: ReturnType<typeof vi.fn>;
let onCaptions: ReturnType<typeof vi.fn>;
let diagnostics: ReturnType<typeof vi.fn>;
function latest() {
  return values.at(-1)!;
}
function makeTrial(
  onDiagnostics?: (value: TranslationAudioDiagnostics) => void,
  onState: (state: TrialState) => void = state => states.push(state)
) {
  return new OpenaiTranslationSession({
    createSession,
    onState,
    onCaptions,
    onAudio,
    ...(onDiagnostics ? { onDiagnostics } : {}),
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  peers.length = 0;
  input = stream();
  values = [];
  states = [];
  createSession = vi.fn(async () => credential());
  getUserMedia = vi.fn(async () => input);
  fetcher = vi.fn(async () => new Response(`v=0\r\no=${CANARY}`));
  onAudio = vi.fn();
  onCaptions = vi.fn();
  diagnostics = vi.fn(value => values.push(value));
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("fetch", fetcher);
  trial = makeTrial(diagnostics);
});
afterEach(() => {
  trial.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("read-only live translation audio diagnostics", () => {
  describe.each(["diagnostics", "state", "captions"] as const)(
    "reentrant initial %s callback",
    callback => {
      it.each(["stop", "dispose"] as const)(
        "does not resurrect setup after %s",
        async action => {
          let armed = true;
          const interrupt = () => {
            if (!armed) return;
            armed = false;
            trial[action]();
          };
          trial = makeTrial(
            value => {
              diagnostics(value);
              if (callback === "diagnostics") interrupt();
            },
            state => {
              states.push(state);
              if (callback === "state") interrupt();
            }
          );
          if (callback === "captions") onCaptions.mockImplementation(interrupt);
          const abort = vi.spyOn(AbortController.prototype, "abort");
          await trial.start();
          await vi.advanceTimersByTimeAsync(25_000);
          expect(vi.getTimerCount()).toBe(0);
          expect(getUserMedia).not.toHaveBeenCalled();
          expect(createSession).not.toHaveBeenCalled();
          expect(fetcher).not.toHaveBeenCalled();
          expect(peers).toHaveLength(0);
          expect(abort).not.toHaveBeenCalled();
          if (action === "stop") expect(states.at(-1)?.phase).toBe("stopped");
        }
      );

      it("leaves all setup, timers and abort ownership to a synchronous restart", async () => {
        let armed = true;
        let restarted: Promise<void> | undefined;
        const interrupt = () => {
          if (!armed) return;
          armed = false;
          trial.stop();
          restarted = trial.start("fresh-device");
        };
        trial = makeTrial(
          value => {
            diagnostics(value);
            if (callback === "diagnostics") interrupt();
          },
          state => {
            states.push(state);
            if (callback === "state") interrupt();
          }
        );
        if (callback === "captions") onCaptions.mockImplementation(interrupt);
        const abort = vi.spyOn(AbortController.prototype, "abort");
        await trial.start("stale-device");
        await restarted;
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        expect(getUserMedia.mock.calls[0][0].audio.deviceId).toEqual({
          exact: "fresh-device",
        });
        expect(createSession).toHaveBeenCalledTimes(1);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(peers).toHaveLength(1);
        expect(states.at(-1)?.phase).toBe("live");
        expect(vi.getTimerCount()).toBe(2);
        const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
        expect(signal.aborted).toBe(false);
        expect(abort).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(peers[0].getStats).toHaveBeenCalledTimes(1);
        trial.stop();
        expect(signal.aborted).toBe(true);
        expect(abort).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        expect(input.track.stop).toHaveBeenCalledOnce();
      });
    }
  );

  it.each([
    "Creating a short-lived OpenAI translation connection…",
    "Connecting browser audio to OpenAI…",
  ])(
    "does not continue stale setup after the state callback at %s",
    async message => {
      let armed = true;
      let restarted: Promise<void> | undefined;
      const freshInput = stream();
      getUserMedia
        .mockResolvedValueOnce(input)
        .mockResolvedValueOnce(freshInput);
      trial = makeTrial(diagnostics, state => {
        states.push(state);
        if (!armed || state.message !== message) return;
        armed = false;
        trial.stop();
        restarted = trial.start();
      });
      await trial.start();
      await restarted;
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(createSession).toHaveBeenCalledTimes(
        message.startsWith("Creating") ? 1 : 2
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
      expect(signal.aborted).toBe(false);
      expect(states.at(-1)?.phase).toBe("live");
      expect(vi.getTimerCount()).toBe(2);
      expect(input.track.stop).toHaveBeenCalledOnce();
      expect(freshInput.track.stop).not.toHaveBeenCalled();
      trial.stop();
      expect(signal.aborted).toBe(true);
      expect(freshInput.track.stop).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("does not overwrite a new session's state when cleanup audio callbacks restart it", async () => {
    await trial.start();
    const freshInput = stream();
    getUserMedia.mockResolvedValueOnce(freshInput);
    let restarted: Promise<void> | undefined;
    onAudio.mockImplementationOnce(() => {
      restarted = trial.start();
    });
    trial.stop();
    expect(states.at(-1)?.phase).toBe("starting");
    await restarted;
    expect(states.at(-1)?.phase).toBe("live");
    expect(vi.getTimerCount()).toBe(2);
    expect(input.track.stop).toHaveBeenCalledOnce();
    expect(freshInput.track.stop).not.toHaveBeenCalled();
    trial.stop();
    expect(freshInput.track.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does no work before explicit start and resets to exact unknown fields", async () => {
    await vi.advanceTimersByTimeAsync(5000);
    expect(values).toEqual([]);
    expect(getUserMedia).not.toHaveBeenCalled();
    await trial.start();
    expect(values).toEqual([UNKNOWN]);
    expect(peers[0].getStats).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(peers[0].getStats).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(peers[0].getStats).toHaveBeenCalledTimes(1);
    expect(latest()).toEqual({
      ...UNKNOWN,
      microphoneEnabled: true,
      microphoneMuted: false,
      statsAvailable: true,
    });
    expect(vi.getTimerCount()).toBe(2); // Existing tick and 60-minute cap only.
  });

  it("distinguishes known zero levels/packets from absent fields", async () => {
    await trial.start();
    peers[0].getStats!.mockResolvedValue(
      report(
        { type: "media-source", kind: "audio", audioLevel: 0 },
        { type: "outbound-rtp", kind: "audio", packetsSent: 0 },
        {
          type: "inbound-rtp",
          kind: "audio",
          packetsReceived: 0,
          audioLevel: 0,
        }
      )
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toEqual({
      microphoneEnabled: true,
      microphoneMuted: false,
      microphoneLevel: 0,
      sentPackets: 0,
      receivedPackets: 0,
      englishLevel: 0,
      statsAvailable: true,
    });
    peers[0].getStats!.mockResolvedValue(new Map());
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      microphoneLevel: null,
      sentPackets: null,
      receivedPackets: null,
      englishLevel: null,
      statsAvailable: true,
    });
  });

  it("reads live microphone flags even when getStats is unavailable", async () => {
    await trial.start();
    peers[0].getStats = undefined;
    input.track.enabled = false;
    input.track.muted = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toEqual({
      ...UNKNOWN,
      microphoneEnabled: false,
      microphoneMuted: true,
    });
    input.track.enabled = true;
    input.track.muted = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      microphoneEnabled: true,
      microphoneMuted: false,
    });
    expect(states.at(-1)?.phase).toBe("live");
    expect(input.track.stop).not.toHaveBeenCalled();
  });

  it("leaves flags unknown while microphone permission is pending", async () => {
    const pending = deferred<typeof input>();
    getUserMedia.mockReturnValue(pending.promise);
    const starting = trial.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toEqual(UNKNOWN);
    trial.stop();
    pending.resolve(input);
    await starting;
    expect(createSession).not.toHaveBeenCalled();
    expect(input.track.stop).toHaveBeenCalledOnce();
  });

  it("derives interval RMS only from two audio energy/duration samples", async () => {
    await trial.start();
    peers[0]
      .getStats!.mockResolvedValueOnce(
        report(
          {
            type: "media-source",
            kind: "audio",
            totalAudioEnergy: 2,
            totalSamplesDuration: 10,
          },
          {
            type: "inbound-rtp",
            kind: "audio",
            totalAudioEnergy: 1,
            totalSamplesDuration: 10,
          }
        )
      )
      .mockResolvedValueOnce(
        report(
          {
            type: "media-source",
            kind: "audio",
            totalAudioEnergy: 2.25,
            totalSamplesDuration: 11,
          },
          {
            type: "inbound-rtp",
            kind: "audio",
            totalAudioEnergy: 1.0625,
            totalSamplesDuration: 11,
          }
        )
      )
      .mockResolvedValueOnce(
        report(
          {
            type: "media-source",
            kind: "audio",
            totalAudioEnergy: 2.25,
            totalSamplesDuration: 12,
          },
          {
            type: "inbound-rtp",
            kind: "audio",
            totalAudioEnergy: 1.0625,
            totalSamplesDuration: 12,
          }
        )
      );
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      microphoneLevel: null,
      englishLevel: null,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      microphoneLevel: 0.5,
      englishLevel: 0.25,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({ microphoneLevel: 0, englishLevel: 0 });
  });

  it("prefers current audioLevel to cumulative energy and never uses non-audio levels", async () => {
    await trial.start();
    peers[0].getStats!.mockResolvedValue(
      report(
        {
          type: "media-source",
          mediaType: "audio",
          audioLevel: 0.3,
          totalAudioEnergy: 20,
          totalSamplesDuration: 40,
        },
        { type: "inbound-rtp", mediaType: "audio", audioLevel: 0.6 },
        { type: "outbound-rtp", kind: "audio", audioLevel: 1 },
        { type: "media-source", kind: "video", audioLevel: 1 },
        { type: "inbound-rtp", kind: "video", audioLevel: 1 },
        { type: "remote-inbound-rtp", kind: "audio", audioLevel: 1 }
      )
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({ microphoneLevel: 0.3, englishLevel: 0.6 });
  });

  it("sums only safe audio outbound/inbound packet counters and emits no raw secrets", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const storage = vi.spyOn(Storage.prototype, "setItem");
    await trial.start();
    peers[0].getStats!.mockResolvedValue(
      report(
        {
          type: "outbound-rtp",
          kind: "audio",
          packetsSent: 12,
          packetsReceived: 999,
          token: CANARY,
          sdp: CANARY,
          trackIdentifier: CANARY,
        },
        { type: "outbound-rtp", mediaType: "audio", packetsSent: 3 },
        {
          type: "inbound-rtp",
          kind: "audio",
          packetsReceived: 6,
          packetsSent: 999,
        },
        { type: "inbound-rtp", mediaType: "audio", packetsReceived: 4 },
        { type: "remote-outbound-rtp", kind: "audio", packetsSent: 999 },
        { type: "remote-inbound-rtp", kind: "audio", packetsReceived: 999 },
        { type: "outbound-rtp", kind: "video", packetsSent: 999 },
        { type: "inbound-rtp", kind: "video", packetsReceived: 999 },
        { type: "outbound-rtp", packetsSent: 999 },
        {
          type: "inbound-rtp",
          kind: "video",
          mediaType: "audio",
          packetsReceived: 999,
        },
        {
          type: "candidate-pair",
          kind: "audio",
          packetsSent: 999,
          address: CANARY,
        },
        {
          type: "media-source",
          kind: "audio",
          audioLevel: 0.5,
          id: CANARY,
          label: CANARY,
        }
      )
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(latest()).toMatchObject({
      sentPackets: 15,
      receivedPackets: 10,
      microphoneLevel: 0.5,
    });
    for (const value of values)
      expect(Object.keys(value).sort()).toEqual(Object.keys(UNKNOWN).sort());
    expect(JSON.stringify(values)).not.toContain(CANARY);
    expect(JSON.stringify(states)).not.toContain(CANARY);
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1); // Only the existing SDP exchange.
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it.each([NaN, Infinity, -Infinity, -1, "2", Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid numeric stats %s without stopping media",
    async invalid => {
      await trial.start();
      peers[0].getStats!.mockResolvedValue(
        report(
          { type: "outbound-rtp", kind: "audio", packetsSent: invalid },
          {
            type: "inbound-rtp",
            kind: "audio",
            packetsReceived: invalid,
            audioLevel: invalid,
            totalAudioEnergy: invalid,
            totalSamplesDuration: invalid,
          },
          {
            type: "media-source",
            kind: "audio",
            audioLevel: invalid,
            totalAudioEnergy: invalid,
            totalSamplesDuration: invalid,
          }
        )
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(latest()).toEqual({
        ...UNKNOWN,
        microphoneEnabled: true,
        microphoneMuted: false,
        statsAvailable: true,
      });
      expect(states.at(-1)?.phase).toBe("live");
      expect(input.track.stop).not.toHaveBeenCalled();
    }
  );

  it("does not round fractional packets or overflow safe sums, and keeps levels within 0..1", async () => {
    await trial.start();
    peers[0].getStats!.mockResolvedValue(
      report(
        {
          type: "outbound-rtp",
          kind: "audio",
          packetsSent: Number.MAX_SAFE_INTEGER,
        },
        { type: "outbound-rtp", kind: "audio", packetsSent: 1 },
        { type: "outbound-rtp", kind: "audio", packetsSent: 5 },
        {
          type: "inbound-rtp",
          kind: "audio",
          packetsReceived: 0.5,
          audioLevel: 1.01,
        },
        { type: "media-source", kind: "audio", audioLevel: 2 }
      )
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      sentPackets: null,
      receivedPackets: null,
      microphoneLevel: null,
      englishLevel: null,
      statsAvailable: true,
    });
  });

  it("resets energy baselines on reset, absent records, or invalid samples instead of stale RMS", async () => {
    await trial.start();
    const stats = (energy: unknown, duration: unknown) =>
      report(
        {
          type: "media-source",
          kind: "audio",
          totalAudioEnergy: energy,
          totalSamplesDuration: duration,
        },
        {
          type: "inbound-rtp",
          kind: "audio",
          totalAudioEnergy: energy,
          totalSamplesDuration: duration,
        }
      );
    peers[0]
      .getStats!.mockResolvedValueOnce(stats(2, 10))
      .mockResolvedValueOnce(stats(0, 0))
      .mockResolvedValueOnce(stats(0.25, 1))
      .mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(stats(0.5, 2))
      .mockResolvedValueOnce(stats(NaN, 3))
      .mockResolvedValueOnce(stats(0.75, 4))
      .mockResolvedValueOnce(stats(0.75, 4))
      .mockResolvedValueOnce(stats(10, 5));
    for (const level of [null, null, 0.5, null, null, null, null, null, null]) {
      await vi.advanceTimersByTimeAsync(1000);
      expect(latest()).toMatchObject({
        microphoneLevel: level,
        englishLevel: level,
      });
    }
  });

  it("reports rejected or malformed stats as unavailable, then recovers without retrying media", async () => {
    await trial.start();
    peers[0]
      .getStats!.mockRejectedValueOnce(new Error(CANARY))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ forEach: () => {}, size: NaN })
      .mockResolvedValueOnce({
        forEach: () => {
          throw new Error(CANARY);
        },
        size: 1,
      })
      .mockResolvedValueOnce(
        report({ type: "outbound-rtp", kind: "audio", packetsSent: 0 })
      );
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      expect(latest()).toEqual({
        ...UNKNOWN,
        microphoneEnabled: true,
        microphoneMuted: false,
      });
      expect(states.at(-1)?.phase).toBe("live");
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({ statsAvailable: true, sentPackets: 0 });
    expect(JSON.stringify(values)).not.toContain(CANARY);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(input.track.stop).not.toHaveBeenCalled();
  });

  it("keeps valid zero packet counter resets and ignores invalid counters in mixed reports", async () => {
    await trial.start();
    peers[0]
      .getStats!.mockResolvedValueOnce(
        report(
          { type: "outbound-rtp", kind: "audio", packetsSent: 40 },
          { type: "inbound-rtp", kind: "audio", packetsReceived: 30 }
        )
      )
      .mockResolvedValueOnce(
        report(
          { type: "outbound-rtp", kind: "audio", packetsSent: 0 },
          { type: "outbound-rtp", kind: "audio", packetsSent: NaN },
          { type: "inbound-rtp", kind: "audio", packetsReceived: 0 },
          { type: "inbound-rtp", kind: "audio", packetsReceived: -1 }
        )
      );
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({ sentPackets: 40, receivedPackets: 30 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({ sentPackets: 0, receivedPackets: 0 });
    peers[0].getStats!.mockImplementationOnce(() => {
      throw new Error(CANARY);
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toEqual({
      ...UNKNOWN,
      microphoneEnabled: true,
      microphoneMuted: false,
    });
    expect(states.at(-1)?.phase).toBe("live");
    expect(input.track.stop).not.toHaveBeenCalled();
  });

  it("does not overlap a hung getStats but keeps flags and the existing elapsed timer live", async () => {
    await trial.start();
    const waiting = deferred<ReturnType<typeof report>>();
    peers[0].getStats!.mockReturnValue(waiting.promise);
    await vi.advanceTimersByTimeAsync(1000);
    input.track.muted = true;
    input.track.enabled = false;
    await vi.advanceTimersByTimeAsync(9000);
    expect(peers[0].getStats).toHaveBeenCalledTimes(1);
    expect(latest()).toEqual({
      ...UNKNOWN,
      microphoneEnabled: false,
      microphoneMuted: true,
    });
    expect(states.at(-1)).toMatchObject({ phase: "live", elapsedSeconds: 10 });
    waiting.resolve(
      report({ type: "outbound-rtp", kind: "audio", packetsSent: 5 })
    );
    await flush();
    expect(latest()).toMatchObject({ statsAvailable: true, sentPackets: 5 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(peers[0].getStats).toHaveBeenCalledTimes(2);
  });

  it.each(["resolve", "reject"] as const)(
    "keeps a final scalar snapshot after Stop and ignores late stats %s",
    async completion => {
      await trial.start();
      peers[0].getStats!.mockResolvedValueOnce(
        report({ type: "outbound-rtp", kind: "audio", packetsSent: 4 })
      );
      await vi.advanceTimersByTimeAsync(1000);
      const waiting = deferred<ReturnType<typeof report>>();
      peers[0].getStats!.mockReturnValue(waiting.promise);
      await vi.advanceTimersByTimeAsync(1000);
      const before = { ...latest() };
      const count = values.length;
      trial.stop();
      expect(vi.getTimerCount()).toBe(0);
      if (completion === "resolve")
        waiting.resolve(
          report({ type: "outbound-rtp", kind: "audio", packetsSent: 999 })
        );
      else waiting.reject(new Error(CANARY));
      await flush();
      await vi.advanceTimersByTimeAsync(5000);
      expect(values).toHaveLength(count);
      expect(latest()).toEqual(before);
      expect(peers[0].getStats).toHaveBeenCalledTimes(2);
      expect(states.at(-1)?.phase).toBe("stopped");
      expect(input.track.stop).toHaveBeenCalledOnce();
      expect(onAudio).toHaveBeenLastCalledWith(null);
    }
  );

  it.each(["resolve", "reject"] as const)(
    "isolates a new session's busy flag from old in-flight stats %s",
    async completion => {
      await trial.start();
      const old = deferred<ReturnType<typeof report>>();
      peers[0].getStats!.mockReturnValue(old.promise);
      await vi.advanceTimersByTimeAsync(1000);
      trial.stop();
      input = stream();
      await trial.start();
      expect(latest()).toEqual(UNKNOWN);
      const next = deferred<ReturnType<typeof report>>();
      peers[1].getStats!.mockReturnValue(next.promise);
      await vi.advanceTimersByTimeAsync(1000);
      const count = values.length;
      if (completion === "resolve")
        old.resolve(
          report({ type: "outbound-rtp", kind: "audio", packetsSent: 999 })
        );
      else old.reject(new Error(CANARY));
      await flush();
      expect(values).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(3000);
      expect(peers[1].getStats).toHaveBeenCalledTimes(1);
      expect(latest()).toMatchObject({
        sentPackets: null,
        statsAvailable: false,
      });
      next.resolve(
        report({ type: "outbound-rtp", kind: "audio", packetsSent: 7 })
      );
      await flush();
      expect(latest()).toMatchObject({ sentPackets: 7, statsAvailable: true });
      await vi.advanceTimersByTimeAsync(1000);
      expect(peers[1].getStats).toHaveBeenCalledTimes(2);
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  );

  it("never carries an energy baseline into a fresh session", async () => {
    await trial.start();
    peers[0].getStats!.mockResolvedValue(
      report({
        type: "media-source",
        kind: "audio",
        totalAudioEnergy: 1,
        totalSamplesDuration: 1,
      })
    );
    await vi.advanceTimersByTimeAsync(1000);
    trial.stop();
    await trial.start();
    peers[1].getStats!.mockResolvedValue(
      report({
        type: "media-source",
        kind: "audio",
        totalAudioEnergy: 1.25,
        totalSamplesDuration: 2,
      })
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      microphoneLevel: null,
      statsAvailable: true,
    });
  });

  it.each(["resolve", "reject"] as const)(
    "ignores pending stats %s after dispose without publishing",
    async completion => {
      await trial.start();
      const waiting = deferred<ReturnType<typeof report>>();
      peers[0].getStats!.mockReturnValue(waiting.promise);
      await vi.advanceTimersByTimeAsync(1000);
      const count = values.length;
      const stateCount = states.length;
      trial.dispose();
      if (completion === "resolve") waiting.resolve(new Map());
      else waiting.reject(new Error(CANARY));
      await flush();
      await vi.advanceTimersByTimeAsync(5000);
      expect(values).toHaveLength(count);
      expect(states).toHaveLength(stateCount);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("treats a throwing diagnostics callback as harmless and preserves captions and remote audio", async () => {
    trial = makeTrial(() => {
      throw new Error(CANARY);
    });
    await expect(trial.start()).resolves.toBeUndefined();
    peers[0].getStats!.mockResolvedValue(
      report({ type: "outbound-rtp", kind: "audio", packetsSent: 3 })
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(peers[0].getStats).toHaveBeenCalledTimes(2);
    expect(states.at(-1)?.phase).toBe("live");
    peers[0].channel.onmessage?.({
      data: JSON.stringify({
        type: "session.output_transcript.delta",
        delta: "English caption",
      }),
    });
    expect(onCaptions).toHaveBeenLastCalledWith("English caption");
    const output = stream();
    peers[0].ontrack?.({ track: output.track, streams: [output] });
    expect(onAudio).toHaveBeenLastCalledWith(output);
    expect(() => trial.stop()).not.toThrow();
    expect(input.track.stop).toHaveBeenCalledOnce();
    expect(output.track.stop).toHaveBeenCalledOnce();
  });

  it("keeps the diagnostics callback optional and does not inspect unused stats", async () => {
    trial = makeTrial();
    await trial.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(states.at(-1)).toMatchObject({ phase: "live", elapsedSeconds: 3 });
    expect(peers[0].getStats).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized stats without traversal or media effects and resets energy baselines", async () => {
    await trial.start();
    const energy = (value: number, duration: number) =>
      report({
        type: "media-source",
        kind: "audio",
        totalAudioEnergy: value,
        totalSamplesDuration: duration,
      });
    const oversized = {
      size: 129,
      forEach: vi.fn(),
    };
    peers[0]
      .getStats!.mockResolvedValueOnce(energy(1, 1))
      .mockResolvedValueOnce(oversized)
      .mockResolvedValueOnce(energy(1.5, 3))
      .mockResolvedValueOnce(energy(1.75, 4));
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      statsAvailable: true,
      microphoneLevel: null,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toEqual({
      ...UNKNOWN,
      microphoneEnabled: true,
      microphoneMuted: false,
    });
    expect(oversized.forEach).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      statsAvailable: true,
      microphoneLevel: null,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(latest()).toMatchObject({
      statsAvailable: true,
      microphoneLevel: 0.5,
    });
    expect(states.at(-1)?.phase).toBe("live");
    expect(input.track.stop).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledTimes(1);
  });
});

describe("bounded identifier-free RTC stats sampling", () => {
  const audioEnergy = (type: string, energy: number, duration: number) => ({
    type,
    kind: "audio",
    totalAudioEnergy: energy,
    totalSamplesDuration: duration,
  });
  const directions = (energy: number, duration: number) =>
    report(
      audioEnergy("media-source", energy, duration),
      audioEnergy("inbound-rtp", energy, duration)
    );

  it("retains only two numeric baselines, never raw report keys or entry identifiers", () => {
    const sampler = new TranslationAudioStatsSampler();
    const keyed = (suffix: string, energy: number, duration: number) =>
      new Map([
        [
          `${CANARY}-mic-${suffix}`,
          {
            ...audioEnergy("media-source", energy, duration),
            id: `${CANARY}-id`,
            trackIdentifier: `${CANARY}-track`,
          },
        ],
        [
          `${CANARY}-english-${suffix}`,
          {
            ...audioEnergy("inbound-rtp", energy, duration),
            id: `${CANARY}-id`,
          },
        ],
      ]);
    expect(sampler.read(keyed("old", 1, 1)).microphoneLevel).toBeNull();
    expect(sampler).toEqual({
      microphoneEnergy: { energy: 1, duration: 1 },
      englishEnergy: { energy: 1, duration: 1 },
    });
    // Fixed single-source topology deliberately ignores key changes. No ID-based
    // source tracking is implied; resets/ambiguity are handled by numeric samples.
    expect(sampler.read(keyed("changed", 1.25, 2))).toMatchObject({
      microphoneLevel: 0.5,
      englishLevel: 0.5,
    });
    expect(JSON.stringify(sampler)).not.toContain(CANARY);
    const key = {
      toString: () => {
        throw new Error(CANARY);
      },
    };
    expect(
      sampler.read(new Map([[key, audioEnergy("media-source", 1.5, 3)]]))
        .microphoneLevel
    ).toBe(0.5);
    sampler.reset();
    expect(sampler).toEqual({ microphoneEnergy: null, englishEnergy: null });
  });

  it("accepts at most 128 entries and rejects lying sizes and malformed entries", () => {
    const sampler = new TranslationAudioStatsSampler();
    const entries = Array.from({ length: 128 }, () => ({
      type: "outbound-rtp",
      kind: "audio",
      packetsSent: 1,
    }));
    expect(sampler.read(report(...entries))).toMatchObject({
      sentPackets: 128,
      statsAvailable: true,
    });
    const visit = vi.fn();
    const overLimit = { size: 129, forEach: visit };
    const tooMany = {
      size: 1,
      forEach: (read: (value: unknown) => void) => {
        read(entries[0]);
        read(entries[1]);
      },
    };
    const tooFew = { size: 1, forEach: () => {} };
    const throws = {
      size: 1,
      forEach: () => {
        throw new Error(CANARY);
      },
    };
    const badGetter = {
      get size(): number {
        throw new Error(CANARY);
      },
      forEach: visit,
    };
    for (const invalid of [
      overLimit,
      tooMany,
      tooFew,
      throws,
      badGetter,
      new Map([[CANARY, null]]),
      new Map([[CANARY, []]]),
      new Map([[CANARY, {}]]),
    ]) {
      sampler.read(directions(1, 1));
      expect(sampler.read(invalid)).toEqual(UNKNOWN);
      expect(sampler.read(directions(1.25, 2))).toMatchObject({
        microphoneLevel: null,
        englishLevel: null,
        statsAvailable: true,
      });
    }
    expect(visit).not.toHaveBeenCalled();
  });

  it("resets ambiguous multi-source energy instead of deriving or merging RMS", () => {
    const sampler = new TranslationAudioStatsSampler();
    sampler.read(directions(1, 1));
    expect(
      sampler.read(
        report(
          audioEnergy("media-source", 1.25, 2),
          audioEnergy("media-source", 0.25, 1),
          audioEnergy("inbound-rtp", 1.25, 2),
          audioEnergy("inbound-rtp", 0.25, 1)
        )
      )
    ).toMatchObject({ microphoneLevel: null, englishLevel: null });
    expect(sampler).toEqual({ microphoneEnergy: null, englishEnergy: null });
    expect(sampler.read(directions(1.5, 3))).toMatchObject({
      microphoneLevel: null,
      englishLevel: null,
    });
    expect(sampler.read(directions(1.75, 4))).toMatchObject({
      microphoneLevel: 0.5,
      englishLevel: 0.5,
    });
    expect(
      sampler.read(
        report(
          { ...audioEnergy("media-source", 2, 5), audioLevel: 0.1 },
          { ...audioEnergy("media-source", 0.25, 1), audioLevel: 0.3 },
          { ...audioEnergy("inbound-rtp", 2, 5), audioLevel: 0.2 },
          { ...audioEnergy("inbound-rtp", 0.25, 1), audioLevel: 0.4 }
        )
      )
    ).toMatchObject({ microphoneLevel: 0.3, englishLevel: 0.4 });
    expect(sampler).toEqual({ microphoneEnergy: null, englishEnergy: null });
  });

  it("treats extra audio sources with missing energy as ambiguous independently per direction", () => {
    const sampler = new TranslationAudioStatsSampler();
    sampler.read(directions(1, 1));
    expect(
      sampler.read(
        report(
          audioEnergy("media-source", 1.25, 2),
          { type: "media-source", kind: "audio" },
          audioEnergy("inbound-rtp", 1.25, 2),
          { type: "media-source", kind: "video" }
        )
      )
    ).toMatchObject({ microphoneLevel: null, englishLevel: 0.5 });
    expect(
      sampler.read(
        report(
          audioEnergy("media-source", 1.5, 3),
          audioEnergy("inbound-rtp", 1.5, 3),
          { type: "inbound-rtp", kind: "audio" }
        )
      )
    ).toMatchObject({ microphoneLevel: null, englishLevel: null });
  });
});
