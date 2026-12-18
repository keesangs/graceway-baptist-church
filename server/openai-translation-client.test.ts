// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenaiTranslationSession,
  type TranslationCredential,
  type TrialState,
} from "../client/src/lib/openaiTranslationSession";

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
  clientSecret: "ek_ephemeral_test",
  expiresAt: Date.now() / 1000 + 60,
  model: "gpt-realtime-translate",
  targetLanguage: "en",
  pilotMaxSeconds: 120,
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
  it("stops at the two-minute browser cap and never auto-restarts", async () => {
    await trial.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(states.at(-1)?.phase).toBe("stopped");
    expect(states.at(-1)?.message).toContain("two-minute");
    expect(input.track.stop).toHaveBeenCalled();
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
