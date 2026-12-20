// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenaiTranslationSession,
  type TranslationCredential,
  type TrialState,
} from "../client/src/lib/openaiTranslationSession";
import {
  TRANSLATION_MAX_SECONDS,
  TRANSLATION_START_LIMIT_MESSAGE,
} from "../shared/openaiTranslationPolicy";

const peers: Peer[] = [];
const stream = () => {
  const track = { stop: vi.fn(), onended: null as null | (() => void) };
  return { getTracks: () => [track], getAudioTracks: () => [track], track };
};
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
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0\r\no=offer" }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => {
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  });
  close = vi.fn();
  constructor() {
    peers.push(this);
  }
}
const credential = (): TranslationCredential => ({
  // Synthetic mock credential, never issued by a provider.
  clientSecret: "ek_ephemeral_test", // pragma: allowlist secret
  expiresAt: Date.now() / 1000 + 60,
  model: "gpt-realtime-translate",
  targetLanguage: "en",
  pilotMaxSeconds: TRANSLATION_MAX_SECONDS,
});
let input: ReturnType<typeof stream>;
let getUserMedia: ReturnType<typeof vi.fn>;
let createSession: ReturnType<typeof vi.fn>;
let fetcher: ReturnType<typeof vi.fn>;
let states: TrialState[];
let captions: ReturnType<typeof vi.fn>;
let audio: ReturnType<typeof vi.fn>;
let trial: OpenaiTranslationSession;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
beforeEach(() => {
  vi.useFakeTimers();
  peers.length = 0;
  states = [];
  input = stream();
  getUserMedia = vi.fn().mockResolvedValue(input);
  createSession = vi.fn().mockImplementation(async () => credential());
  fetcher = vi
    .fn()
    .mockImplementation(async () => new Response("v=0\r\no=answer"));
  captions = vi.fn();
  audio = vi.fn();
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("fetch", fetcher);
  trial = new OpenaiTranslationSession({
    createSession,
    onState: state => states.push(state),
    onCaptions: captions,
    onAudio: audio,
  });
});
afterEach(() => {
  trial.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser-only live translation lifetime", () => {
  it("does nothing until explicit start", () => {
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("uses selected microphone and official SDP endpoint, then reflects actual connectivity", async () => {
    await trial.start("mixer-device");
    expect(getUserMedia.mock.calls[0][0].audio.deviceId).toEqual({
      exact: "mixer-device",
    });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(peers[0].createDataChannel).toHaveBeenCalledWith("oai-events");
    expect(fetcher.mock.calls[0][0]).toBe(
      "https://api.openai.com/v1/realtime/translations/calls"
    );
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe(
      "Bearer ek_ephemeral_test"
    );
    expect(states.at(-1)?.phase).toBe("live");
  });
  it("identifies exhausted API credits at the SDP step and closes resources without retry", async () => {
    fetcher.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "credit_balance_exhausted",
            type: "insufficient_quota",
            message: "private-token-and-source-text",
          },
        }),
        { status: 429 }
      )
    );
    await trial.start();
    expect(states.at(-1)?.phase).toBe("error");
    expect(states.at(-1)?.message).toContain("API credits are exhausted");
    expect(states.at(-1)?.diagnostic).toEqual({
      stage: "sdp_exchange",
      httpStatus: 429,
      code: "credit_balance_exhausted",
    });
    expect(JSON.stringify(states)).not.toContain("private-token");
    expect(peers[0].setRemoteDescription).not.toHaveBeenCalled();
    expect(peers[0].close).toHaveBeenCalled();
    expect(input.track.stop).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  for (const status of [400, 401, 403, 404, 422, 429, 500])
    it(`retains safe HTTP ${status} diagnostics without exposing unknown codes/messages`, async () => {
      fetcher.mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: "private-token-code",
              message: "private-token-and-text",
            },
          }),
          { status }
        )
      );
      await trial.start();
      expect(states.at(-1)?.diagnostic).toEqual({
        stage: "sdp_exchange",
        httpStatus: status,
        code: undefined,
      });
      expect(JSON.stringify(states)).not.toContain("private-token");
      expect(input.track.stop).toHaveBeenCalled();
    });
  it("distinguishes quota from temporary rate limiting and bounds malformed failure bodies", async () => {
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { type: "insufficient_quota" } }), {
        status: 429,
      })
    );
    await trial.start();
    expect(states.at(-1)?.message).toContain("enforced spending limit");
    fetcher.mockResolvedValueOnce(
      new Response("private-text".repeat(10_000), { status: 429 })
    );
    await trial.start();
    expect(states.at(-1)?.message).toContain("API billing and rate limits");
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
        status: 429,
      })
    );
    await trial.start();
    expect(states.at(-1)?.message).toContain("rate-limited");
    expect(JSON.stringify(states)).not.toContain("private-text");
  });
  it("identifies browser-to-OpenAI network failure without reporting it as microphone or billing failure", async () => {
    fetcher.mockRejectedValue(new TypeError("private-token network failure"));
    await trial.start();
    expect(states.at(-1)?.message).toContain("could not reach OpenAI");
    expect(states.at(-1)?.diagnostic?.stage).toBe("sdp_exchange");
    expect(JSON.stringify(states)).not.toContain("private-token");
  });
  it("identifies a rejected remote answer and a non-connected peer timeout", async () => {
    fetcher.mockImplementationOnce(async () => {
      peers[0].setRemoteDescription.mockRejectedValue(
        new DOMException("private-SDP", "InvalidAccessError")
      );
      return new Response("v=0\r\n");
    });
    await trial.start();
    expect(states.at(-1)?.diagnostic?.stage).toBe("remote_description");
    expect(states.at(-1)?.message).toContain("could not accept");
    fetcher.mockImplementationOnce(async () => {
      peers.at(-1)!.setRemoteDescription.mockResolvedValue(undefined);
      return new Response("v=0\r\n");
    });
    await trial.start();
    expect(states.at(-1)?.phase).toBe("starting");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(states.at(-1)?.diagnostic?.stage).toBe("connecting");
    expect(states.at(-1)?.message).toContain("timed out");
    expect(JSON.stringify(states)).not.toContain("private-SDP");
  });
  it("does not restore a stopped session when a failed SDP body arrives late", async () => {
    const waiting = deferred<ReadableStreamReadResult<Uint8Array>>();
    const reader = {
      read: vi
        .fn()
        .mockReturnValueOnce(waiting.promise)
        .mockResolvedValue({ done: true }),
      cancel: vi.fn(),
      releaseLock: vi.fn(),
    };
    fetcher.mockResolvedValue({
      ok: false,
      status: 429,
      body: { getReader: () => reader },
    });
    const starting = trial.start();
    await flush();
    trial.stop();
    waiting.resolve({
      done: false,
      value: new TextEncoder().encode(
        JSON.stringify({ error: { code: "credit_balance_exhausted" } })
      ),
    });
    await starting;
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(states.at(-1)?.diagnostic).toBeUndefined();
    expect(reader.releaseLock).toHaveBeenCalled();
    expect(input.track.stop).toHaveBeenCalled();
  });
  it("prevents duplicate starts and does not create a token when microphone permission is denied", async () => {
    getUserMedia.mockRejectedValue(
      new DOMException("denied", "NotAllowedError")
    );
    await Promise.all([trial.start(), trial.start()]);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();
    expect(states.at(-1)?.message).toContain("denied");
  });
  it("retains known safe quota errors and rejects arbitrary provider error text", async () => {
    const safe =
      "OpenAI quota or rate limit was reached. Check API billing and try again later.";
    createSession.mockRejectedValueOnce(new Error(safe));
    await trial.start();
    expect(states.at(-1)?.message).toBe(safe);
    expect(input.track.stop).toHaveBeenCalled();
    createSession.mockRejectedValueOnce(new Error("private-token-and-text"));
    await trial.start();
    expect(states.at(-1)?.message).not.toContain("private-token");
  });
  it("stops a late microphone stream after Stop and never requests a token", async () => {
    const waiting = deferred<typeof input>();
    getUserMedia.mockReturnValue(waiting.promise);
    const starting = trial.start();
    trial.stop();
    waiting.resolve(input);
    await starting;
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();
    expect(peers).toHaveLength(0);
  });
  it("ignores a credential returned after Stop", async () => {
    const waiting = deferred<TranslationCredential>();
    createSession.mockReturnValue(waiting.promise);
    const starting = trial.start();
    await flush();
    trial.stop();
    waiting.resolve(credential());
    await starting;
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
    expect(peers).toHaveLength(0);
  });
  it("aborts pending SDP and ignores its late success after Stop", async () => {
    const waiting = deferred<Response>();
    fetcher.mockReturnValue(waiting.promise);
    const starting = trial.start();
    await flush();
    const signal = fetcher.mock.calls[0][1].signal as AbortSignal;
    trial.stop();
    waiting.resolve(new Response("v=0\r\n"));
    await starting;
    expect(signal.aborted).toBe(true);
    expect(peers[0].close).toHaveBeenCalled();
    expect(peers[0].setRemoteDescription).not.toHaveBeenCalled();
  });
  it("appends bounded English captions and rejects malformed provider events", async () => {
    await trial.start();
    peers[0].channel.onmessage?.({
      data: JSON.stringify({
        type: "session.output_transcript.delta",
        delta: "Hello ",
      }),
    });
    peers[0].channel.onmessage?.({
      data: JSON.stringify({
        type: "session.output_transcript.delta",
        delta: "world",
      }),
    });
    expect(captions).toHaveBeenLastCalledWith("Hello world");
    peers[0].channel.onmessage?.({ data: "not json" });
    peers[0].channel.onmessage?.({
      data: JSON.stringify({
        type: "session.output_transcript.delta",
        delta: "x".repeat(7000),
      }),
    });
    expect(captions.mock.calls.at(-1)?.[0]).toHaveLength(6000);
  });
  it("sanitizes errors and closes input, peer, channel and browser output", async () => {
    await trial.start();
    const output = stream();
    peers[0].ontrack?.({ track: output.track, streams: [output] });
    expect(audio).toHaveBeenCalledWith(output);
    peers[0].channel.onmessage?.({
      data: JSON.stringify({
        type: "error",
        error: { message: "private-token-and-text" },
      }),
    });
    expect(states.at(-1)?.phase).toBe("error");
    expect(states.at(-1)?.message).not.toContain("private-token");
    expect(input.track.stop).toHaveBeenCalled();
    expect(output.track.stop).toHaveBeenCalled();
    expect(peers[0].channel.close).toHaveBeenCalled();
    expect(audio).toHaveBeenLastCalledWith(null);
  });
  it("ends disconnected sessions without retrying", async () => {
    await trial.start();
    peers[0].connectionState = "disconnected";
    peers[0].onconnectionstatechange?.();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.phase).toBe("error");
  });
  it("times out waiting for permission and cleans up a late stream", async () => {
    const waiting = deferred<typeof input>();
    getUserMedia.mockReturnValue(waiting.promise);
    const starting = trial.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(states.at(-1)?.message).toContain("timed out");
    waiting.resolve(input);
    await starting;
    expect(input.track.stop).toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
  it("continues beyond two minutes, stops exactly at sixty minutes, and never auto-restarts", async () => {
    await trial.start();
    await vi.advanceTimersByTimeAsync(121_000);
    expect(states.at(-1)).toMatchObject({ phase: "live", elapsedSeconds: 121 });
    expect(input.track.stop).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TRANSLATION_MAX_SECONDS * 1000 - 121_001);
    expect(states.at(-1)?.phase).toBe("live");
    await vi.advanceTimersByTimeAsync(1);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(states.at(-1)?.message).toContain("60-minute");
    expect(input.track.stop).toHaveBeenCalled();
    expect(peers[0].close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(createSession).toHaveBeenCalledTimes(1);
  });
  it("retains the new safe start-limit message without creating a peer or retrying", async () => {
    createSession.mockRejectedValueOnce(
      new Error(TRANSLATION_START_LIMIT_MESSAGE)
    );
    await trial.start();
    expect(states.at(-1)?.message).toBe(TRANSLATION_START_LIMIT_MESSAGE);
    expect(input.track.stop).toHaveBeenCalledTimes(1);
    expect(peers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(createSession).toHaveBeenCalledTimes(1);
  });
  it("disposes without publishing new UI state", async () => {
    await trial.start();
    const count = states.length;
    trial.dispose();
    expect(states).toHaveLength(count);
    expect(input.track.stop).toHaveBeenCalled();
  });
});
