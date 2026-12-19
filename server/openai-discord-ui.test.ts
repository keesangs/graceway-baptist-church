// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
const originalVisibility = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState"
);
const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  append: vi.fn(),
  appendBatches: vi.fn(),
  stop: vi.fn(),
  token: vi.fn(),
  attach: vi.fn(),
  close: vi.fn(),
  dispose: vi.fn(),
  callbacks: null as any,
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    openaiTranslation: {
      status: { useQuery: () => ({ data: { configured: true }, error: null }) },
      relayStatus: { useQuery: () => ({ data: undefined, error: null }) },
      createSession: { useMutation: () => ({ mutateAsync: mocks.token }) },
      beginRelay: { useMutation: () => ({ mutateAsync: mocks.begin }) },
      appendRelay: { useMutation: () => ({ mutateAsync: mocks.append }) },
      appendRelayBatches: {
        useMutation: () => ({ mutateAsync: mocks.appendBatches }),
      },
      stopRelay: { useMutation: () => ({ mutateAsync: mocks.stop }) },
    },
  },
}));
vi.mock("@/lib/openaiDiscordRelay", () => ({
  OpenaiDiscordRelay: class {
    constructor(private callbacks: any) {
      mocks.callbacks = callbacks;
    }
    async start() {
      await this.callbacks.begin("synthetic-id");
      this.callbacks.onState({
        sessionId: "synthetic-id",
        phase: "buffering",
        message: "Ready for English",
        bufferedMs: 0,
        silenceFrames: 0,
        receivedBatches: 0,
      });
    }
    async attach(stream: any) {
      mocks.attach(stream);
    }
    stop() {
      mocks.close();
    }
    dispose() {
      mocks.dispose();
    }
  },
}));
import OpenAiTranslationTrial from "../client/src/components/OpenAiTranslationTrial";
let mic: ReturnType<typeof vi.fn>;
let track: { stop: ReturnType<typeof vi.fn>; onended: null };
let peer: Peer;
class Peer {
  connectionState = "new";
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: any) => void) | null = null;
  constructor() {
    peer = this;
  }
  addTrack() {}
  createDataChannel() {
    return { close() {} };
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\n" };
  }
  async setLocalDescription() {}
  async setRemoteDescription() {
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  }
  close = vi.fn();
}
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("v=0\r\n")));
  for (const fn of Object.values(mocks))
    if (typeof fn === "function") fn.mockReset();
  mocks.callbacks = null;
  mocks.begin.mockResolvedValue({});
  mocks.appendBatches.mockResolvedValue({});
  mocks.token.mockResolvedValue({
    clientSecret: "ek_synthetic",
    expiresAt: Date.now() / 1000 + 60,
    model: "gpt-realtime-translate",
    targetLanguage: "en",
    pilotMaxSeconds: 120,
  });
  track = { stop: vi.fn(), onended: null };
  mic = vi.fn().mockResolvedValue({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: mic, enumerateDevices: async () => [] },
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalVisibility)
    Object.defineProperty(document, "visibilityState", originalVisibility);
  else
    delete (document as unknown as { visibilityState?: string })
      .visibilityState;
});
function choose() {
  fireEvent.change(screen.getByLabelText("Translation output"), {
    target: { value: "discord" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", { name: "Start translation trial" })
  );
}
it("defaults to browser-only and resetting output requires fresh broadcast consent", () => {
  render(React.createElement(OpenAiTranslationTrial));
  expect(
    (screen.getByLabelText("Translation output") as HTMLSelectElement).value
  ).toBe("browser");
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByLabelText("Translation output"), {
    target: { value: "discord" },
  });
  expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(
    false
  );
  expect(
    screen
      .getByRole("button", { name: "Start translation trial" })
      .hasAttribute("disabled")
  ).toBe(true);
  expect(mocks.begin).not.toHaveBeenCalled();
  expect(mic).not.toHaveBeenCalled();
});
it("reserves existing Discord first and attaches only returned English audio", async () => {
  render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() => expect(mic).toHaveBeenCalledTimes(1));
  expect(mocks.begin).toHaveBeenCalledWith({
    sessionId: "synthetic-id",
    acknowledgeDiscordBroadcast: true,
  });
  expect(mocks.begin.mock.invocationCallOrder[0]).toBeLessThan(
    mic.mock.invocationCallOrder[0]
  );
  expect(mocks.attach).not.toHaveBeenCalled();
  const english = { getTracks: () => [] };
  peer.ontrack?.({ track: {}, streams: [english] });
  await waitFor(() => expect(mocks.attach).toHaveBeenCalledWith(english));
  expect(
    screen.getByLabelText("Discord translation relay").textContent
  ).toContain("buffering");
  fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
  expect(mocks.close).toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalled();
});
it("failed reservation never opens microphone or reflects private runtime errors", async () => {
  mocks.begin.mockRejectedValue(new Error("private-runtime-token"));
  render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("could not start")
  );
  expect(mic).not.toHaveBeenCalled();
  expect(mocks.token).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("private-runtime-token");
});
it("Stop during pending reservation prevents a late result from opening the microphone", async () => {
  let resolve!: () => void;
  mocks.begin.mockReturnValue(new Promise<void>(r => (resolve = r)));
  const view = render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() => expect(mocks.begin).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
  resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(mic).not.toHaveBeenCalled();
  expect(mocks.token).not.toHaveBeenCalled();
  expect(mocks.close).toHaveBeenCalled();
  view.unmount();
  expect(mocks.dispose).toHaveBeenCalled();
});

it("uses the grouped mutation and distinguishes browser pending upload from server buffer", async () => {
  render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() => expect(mic).toHaveBeenCalledTimes(1));
  const batches = [
    { sequence: 27, pcmBase64: "synthetic-pcm-one" },
    { sequence: 28, pcmBase64: "synthetic-pcm-two" },
  ];
  await mocks.callbacks.appendBatches("synthetic-id", batches);
  expect(mocks.appendBatches).toHaveBeenCalledWith({
    sessionId: "synthetic-id",
    batches,
  });
  expect(mocks.append).not.toHaveBeenCalled();
  act(() => {
    mocks.callbacks.onTransport({
      pendingUploadMs: 1200,
      lastUploadRttMs: 300,
      lastUploadBatchCount: 2,
    });
    mocks.callbacks.onState({
      sessionId: "synthetic-id",
      phase: "error",
      message: "The Discord audio connection fell behind.",
      bufferedMs: 200,
      silenceFrames: 43,
      receivedBatches: 27,
    });
  });
  const panel = screen.getByLabelText("Discord translation relay");
  expect(panel.textContent).toContain("Server audio buffer: 200ms");
  expect(panel.textContent).toContain("Silence fill frames: 43");
  expect(panel.textContent).toContain("Audio batches: 27");
  const timing = screen.getByLabelText("Discord upload timing");
  expect(timing.textContent).toContain("Browser pending upload: 1200ms");
  expect(timing.textContent).toContain("upload round trip: 300ms");
  expect(timing.textContent).toContain("Last request: 2 audio chunks");
});

it("keeps Discord reservation and remote English attachment while hidden without restarting", async () => {
  render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("OpenAI connected")
  );
  const closes = mocks.close.mock.calls.length;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  });
  fireEvent(document, new Event("visibilitychange"));
  const english = { getTracks: () => [] };
  act(() => peer.ontrack?.({ track: {}, streams: [english] }));
  await waitFor(() => expect(mocks.attach).toHaveBeenCalledWith(english));
  await mocks.callbacks.appendBatches("synthetic-id", [
    { sequence: 0, pcmBase64: "synthetic-pcm" },
  ]);
  expect(mocks.appendBatches).toHaveBeenCalledTimes(1);
  expect(mocks.close).toHaveBeenCalledTimes(closes);
  expect(track.stop).not.toHaveBeenCalled();
  expect(peer.close).not.toHaveBeenCalled();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  fireEvent(document, new Event("visibilitychange"));
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.token).toHaveBeenCalledTimes(1);
  expect(mic).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(mocks.close.mock.calls.length).toBeGreaterThan(closes);
});

it("does not cancel a pending Discord reservation just because the tab hides", async () => {
  let resolve!: () => void;
  mocks.begin.mockReturnValue(new Promise<void>(r => (resolve = r)));
  render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() => expect(mocks.begin).toHaveBeenCalledTimes(1));
  const closes = mocks.close.mock.calls.length;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  });
  fireEvent(document, new Event("visibilitychange"));
  expect(mocks.close).toHaveBeenCalledTimes(closes);
  await act(async () => resolve());
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("OpenAI connected")
  );
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.token).toHaveBeenCalledTimes(1);
  expect(mic).toHaveBeenCalledTimes(1);
  expect(track.stop).not.toHaveBeenCalled();
});

it.each(["pagehide", "unmount"])(
  "releases Discord and browser media on actual %s",
  async reason => {
    const view = render(React.createElement(OpenAiTranslationTrial));
    choose();
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "OpenAI connected"
      )
    );
    const closes = mocks.close.mock.calls.length;
    if (reason === "pagehide") fireEvent(window, new Event("pagehide"));
    else view.unmount();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(peer.close).toHaveBeenCalledTimes(1);
    if (reason === "pagehide") {
      expect(mocks.close.mock.calls.length).toBeGreaterThan(closes);
      fireEvent(window, new Event("pageshow"));
      fireEvent(document, new Event("visibilitychange"));
      expect(screen.getByRole("status").textContent).toContain("stopped");
    } else expect(mocks.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.token).toHaveBeenCalledTimes(1);
  }
);

it("ends hidden Discord translation at the existing two-minute cap without reconnecting", async () => {
  vi.useFakeTimers();
  render(React.createElement(OpenAiTranslationTrial));
  await act(async () => choose());
  expect(screen.getByRole("status").textContent).toContain("OpenAI connected");
  const closes = mocks.close.mock.calls.length;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  });
  fireEvent(document, new Event("visibilitychange"));
  expect(mocks.close).toHaveBeenCalledTimes(closes);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  expect(screen.getByRole("status").textContent).toContain("stopped");
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(mocks.close.mock.calls.length).toBeGreaterThan(closes);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.token).toHaveBeenCalledTimes(1);
});

it("releases the hidden Discord reservation after the unchanged connection deadline", async () => {
  vi.useFakeTimers();
  vi.spyOn(Peer.prototype, "setRemoteDescription").mockResolvedValue(undefined);
  render(React.createElement(OpenAiTranslationTrial));
  await act(async () => choose());
  const closes = mocks.close.mock.calls.length;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  });
  fireEvent(document, new Event("visibilitychange"));
  expect(mocks.close).toHaveBeenCalledTimes(closes);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000);
  });
  expect(screen.getByRole("alert").textContent).toContain(
    "Connection timed out"
  );
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(mocks.close.mock.calls.length).toBeGreaterThan(closes);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  fireEvent(document, new Event("visibilitychange"));
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.token).toHaveBeenCalledTimes(1);
});
