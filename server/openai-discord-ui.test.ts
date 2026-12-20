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
import type { RelaySnapshot } from "../shared/openaiDiscordRelay";
import { TRANSLATION_MAX_SECONDS } from "../shared/openaiTranslationPolicy";
const originalVisibility = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState"
);
const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  botStatus: vi.fn(),
  relayQuery: vi.fn(),
  relayInstances: [] as any[],
  append: vi.fn(),
  appendBatches: vi.fn(),
  stop: vi.fn(),
  token: vi.fn(),
  attach: vi.fn(),
  close: vi.fn(),
  dispose: vi.fn(),
  configurationRefetch: vi.fn(),
  statusError: null as (Error & { data?: { code: string } }) | null,
  relayData: undefined as RelaySnapshot | undefined,
  relayError: null as Error | null,
  peers: [] as Peer[],
  callbacks: null as any,
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      client: {
        discordTts: { botStatus: { query: mocks.botStatus } },
        openaiTranslation: {
          relayStatus: { query: mocks.relayQuery },
          beginRelay: { mutate: mocks.begin },
          appendRelay: { mutate: mocks.append },
          appendRelayBatches: { mutate: mocks.appendBatches },
          stopRelay: { mutate: mocks.stop },
        },
      },
    }),
    openaiTranslation: {
      status: {
        useQuery: () => ({
          data: { configured: true },
          error: mocks.statusError,
          refetch: mocks.configurationRefetch,
          isFetching: false,
        }),
      },
      relayStatus: {
        useQuery: () => ({
          data: mocks.relayData,
          error: mocks.relayError,
          isFetching: false,
        }),
      },
      createSession: { useMutation: () => ({ mutateAsync: mocks.token }) },
    },
  },
}));
vi.mock("@/lib/openaiDiscordRelay", () => ({
  OpenaiDiscordRelay: class {
    active = false;
    id = "";
    constructor(readonly callbacks: any) {
      mocks.callbacks = callbacks;
      mocks.relayInstances.push(this);
    }
    async start() {
      this.active = true;
      this.id = globalThis.crypto.randomUUID();
      try {
        const next = await this.callbacks.begin(this.id);
        if (!this.active) {
          void this.callbacks.stop(this.id);
          return;
        }
        this.callbacks.onState({ ...next, message: "Ready for English" });
      } catch (error) {
        if (this.active)
          this.fail(
            "The Discord relay could not be reserved. Check the existing bot connection and administrator session before starting again."
          );
        throw error;
      }
    }
    async attach(stream: any) {
      if (this.active) mocks.attach(stream);
    }
    fail(
      message = "Discord audio delivery failed. The relay was stopped; the failed batch will not be retried or replayed."
    ) {
      if (!this.active) return;
      this.active = false;
      mocks.close();
      void this.callbacks.stop(this.id);
      this.callbacks.onError(message);
    }
    stop() {
      this.active = false;
      mocks.close();
    }
    dispose() {
      mocks.dispose();
      this.stop();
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
    mocks.peers.push(this);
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
  mocks.statusError = null;
  mocks.relayData = undefined;
  mocks.relayError = null;
  mocks.peers = [];
  mocks.relayInstances = [];
  let uuid = 0;
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
    () =>
      (++uuid === 1
        ? "synthetic-id"
        : `synthetic-id-${uuid}`) as `${string}-${string}-${string}-${string}-${string}`
  );
  mocks.relayQuery.mockImplementation(async () =>
    serverRelaySnapshot("streaming", mocks.relayInstances.at(-1).id)
  );
  mocks.botStatus.mockResolvedValue({
    state: "connected",
    queueDepth: 0,
    currentText: null,
    connectionDiagnostics: { voiceState: "ready" },
  });
  mocks.configurationRefetch.mockResolvedValue({ data: { configured: true } });
  mocks.begin.mockImplementation(async ({ sessionId }) =>
    serverRelaySnapshot("buffering", sessionId)
  );
  mocks.appendBatches.mockImplementation(async ({ sessionId, batches }) => ({
    ...serverRelaySnapshot("streaming", sessionId),
    receivedBatches: batches.at(-1).sequence + 1,
  }));
  mocks.token.mockResolvedValue({
    clientSecret: "ek_synthetic", // pragma: allowlist secret -- synthetic test value, not a credential
    expiresAt: Date.now() / 1000 + 60,
    model: "gpt-realtime-translate",
    targetLanguage: "en",
    pilotMaxSeconds: TRANSLATION_MAX_SECONDS,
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
function choose(recovery = false) {
  fireEvent.change(screen.getByLabelText("Translation output"), {
    target: { value: "discord" },
  });
  if (!recovery)
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Automatically recover/ })
    );
  fireEvent.click(screen.getByRole("checkbox", { name: /I agree/ }));
  fireEvent.click(
    screen.getByRole("button", { name: "Start translation trial" })
  );
}
it("defaults to browser-only and resetting output requires fresh broadcast consent", () => {
  render(React.createElement(OpenAiTranslationTrial));
  expect(
    (screen.getByLabelText("Translation output") as HTMLSelectElement).value
  ).toBe("browser");
  fireEvent.click(screen.getByRole("checkbox", { name: /I agree/ }));
  fireEvent.change(screen.getByLabelText("Translation output"), {
    target: { value: "discord" },
  });
  expect(
    (screen.getByRole("checkbox", { name: /I agree/ }) as HTMLInputElement)
      .checked
  ).toBe(false);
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
  let resolve!: (value?: any) => void;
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
  let resolve!: (value?: any) => void;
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
  await act(async () => resolve(serverRelaySnapshot("buffering") as never));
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

it("keeps hidden Discord translation beyond two minutes and ends at sixty minutes without reconnecting", async () => {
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
    await vi.advanceTimersByTimeAsync(121_000);
  });
  expect(screen.getByRole("status").textContent).toContain("OpenAI connected");
  expect(track.stop).not.toHaveBeenCalled();
  expect(mocks.close).toHaveBeenCalledTimes(closes);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(TRANSLATION_MAX_SECONDS * 1000 - 121_000);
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

const configurationRefreshFailure =
  "Could not refresh the website’s OpenAI configuration status. This does not by itself mean the OpenAI key or billing failed.";
const configurationAuthFailure =
  "Administrator access could not be verified. Sign in with an administrator account, then refresh configuration.";
const relayVerificationFailure =
  "Could not verify Discord relay status. Translation stopped safely; check the connection and start a new trial explicitly.";
const relayTerminalFailure =
  "Discord broadcast ended. Check the existing bot and start a new trial explicitly.";

async function startDiscordTrial() {
  const view = render(React.createElement(OpenAiTranslationTrial));
  choose();
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("OpenAI connected")
  );
  return { view, activePeer: peer, closes: mocks.close.mock.calls.length };
}

function expectOneSession(activePeer: Peer) {
  expect(mocks.peers).toEqual([activePeer]);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.token).toHaveBeenCalledTimes(1);
  expect(mic).toHaveBeenCalledTimes(1);
}

function expectSessionActive(activePeer: Peer, closes: number) {
  expectOneSession(activePeer);
  expect(track.stop).not.toHaveBeenCalled();
  expect(activePeer.close).not.toHaveBeenCalled();
  expect(mocks.close).toHaveBeenCalledTimes(closes);
  expect(screen.getByRole("status").textContent).toContain("OpenAI connected");
}

function expectSessionReleased(activePeer: Peer, closes: number) {
  expectOneSession(activePeer);
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(activePeer.close).toHaveBeenCalledTimes(1);
  expect(mocks.close.mock.calls.length).toBeGreaterThan(closes);
  expect(screen.getByRole("status").textContent).toContain("stopped");
}

function serverRelaySnapshot(
  phase: RelaySnapshot["phase"],
  sessionId = "synthetic-id"
): RelaySnapshot {
  return {
    sessionId,
    phase,
    message: "private-server-relay-runtime-token",
    bufferedMs: 0,
    silenceFrames: 0,
    receivedBatches: 0,
  };
}

it("keeps the live peer, microphone, and Discord reservation through transient configuration failure, explicit refresh, and recovery", async () => {
  const { view, activePeer, closes } = await startDiscordTrial();
  const english = { getTracks: () => [] };
  act(() => activePeer.ontrack?.({ track: {}, streams: [english] }));
  await waitFor(() => expect(mocks.attach).toHaveBeenCalledWith(english));

  mocks.statusError = new Error("private-configuration-refresh-token");
  view.rerender(React.createElement(OpenAiTranslationTrial));
  expect(screen.getByRole("alert").textContent).toContain(
    configurationRefreshFailure
  );
  expect(document.body.textContent).not.toContain(
    "private-configuration-refresh-token"
  );
  expectSessionActive(activePeer, closes);
  expect(
    screen
      .getByRole("button", { name: "Start translation trial" })
      .hasAttribute("disabled")
  ).toBe(true);
  const refresh = screen.getByRole("button", { name: "Refresh configuration" });
  expect(refresh.hasAttribute("disabled")).toBe(false);
  await act(async () => fireEvent.click(refresh));
  expect(mocks.configurationRefetch).toHaveBeenCalledTimes(1);
  view.rerender(React.createElement(OpenAiTranslationTrial));
  expectSessionActive(activePeer, closes);
  expect(screen.getByRole("alert").textContent).toContain(
    configurationRefreshFailure
  );
  await mocks.callbacks.appendBatches("synthetic-id", [
    { sequence: 0, pcmBase64: "synthetic-pcm-after-refresh" },
  ]);
  expect(mocks.appendBatches).toHaveBeenCalledTimes(1);

  mocks.statusError = null;
  view.rerender(React.createElement(OpenAiTranslationTrial));
  expect(screen.queryByText(configurationRefreshFailure)).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Refresh configuration" })
  ).toBeNull();
  expectSessionActive(activePeer, closes);
  expect(mocks.attach).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
  expectSessionReleased(activePeer, closes);
});

it.each([
  ["transient", undefined, configurationRefreshFailure],
  ["FORBIDDEN", "FORBIDDEN", configurationAuthFailure],
  ["UNAUTHORIZED", "UNAUTHORIZED", configurationAuthFailure],
])(
  "blocks manual Start while configuration status has a %s error",
  async (_label, code, safeMessage) => {
    mocks.statusError = Object.assign(
      new Error("private-idle-configuration-runtime-token"),
      code ? { data: { code } } : {}
    );
    const view = render(React.createElement(OpenAiTranslationTrial));
    choose();
    expect(screen.getByRole("alert").textContent).toContain(safeMessage);
    expect(document.body.textContent).not.toContain(
      "private-idle-configuration-runtime-token"
    );
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(true);
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Refresh configuration" })
      )
    );
    expect(mocks.configurationRefetch).toHaveBeenCalledTimes(1);
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mic).not.toHaveBeenCalled();
    expect(mocks.peers).toHaveLength(0);

    mocks.statusError = null;
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(false);
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mic).not.toHaveBeenCalled();
    expect(mocks.peers).toHaveLength(0);
  }
);

it.each(["FORBIDDEN", "UNAUTHORIZED"])(
  "immediately releases live media on %s configuration authorization loss without restarting after recovery",
  async code => {
    const { view, activePeer, closes } = await startDiscordTrial();
    mocks.statusError = Object.assign(
      new Error("private-authorization-runtime-token"),
      { data: { code } }
    );
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expect(screen.getByRole("alert").textContent).toContain(
      configurationAuthFailure
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Translation stopped because administrator access could not be verified."
    );
    expect(document.body.textContent).not.toContain(
      "private-authorization-runtime-token"
    );
    expectSessionReleased(activePeer, closes);
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(true);
    const releasedCloses = mocks.close.mock.calls.length;
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Refresh configuration" })
      )
    );
    expect(mocks.configurationRefetch).toHaveBeenCalledTimes(1);
    expectSessionReleased(activePeer, closes);

    mocks.statusError = null;
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expect(screen.queryByText(configurationAuthFailure)).toBeNull();
    expectSessionReleased(activePeer, closes);
    expect(mocks.close).toHaveBeenCalledTimes(releasedCloses);
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(false);
  }
);

it("fails closed on a Discord relay read error and does not auto-restart when verification recovers", async () => {
  const { view, activePeer, closes } = await startDiscordTrial();
  mocks.relayData = serverRelaySnapshot("streaming");
  mocks.relayError = new Error("private-relay-verification-runtime-token");
  view.rerender(React.createElement(OpenAiTranslationTrial));
  expect(screen.getByRole("alert").textContent).toBe(relayVerificationFailure);
  expect(document.body.textContent).not.toContain(
    "private-relay-verification-runtime-token"
  );
  expect(document.body.textContent).not.toContain(
    "private-server-relay-runtime-token"
  );
  expect(document.body.textContent).not.toContain(relayTerminalFailure);
  expectSessionReleased(activePeer, closes);
  const releasedCloses = mocks.close.mock.calls.length;

  mocks.relayError = null;
  mocks.relayData = serverRelaySnapshot("streaming");
  view.rerender(React.createElement(OpenAiTranslationTrial));
  expectSessionReleased(activePeer, closes);
  expect(mocks.close).toHaveBeenCalledTimes(releasedCloses);
  expect(screen.getByRole("alert").textContent).toBe(relayVerificationFailure);
  expect(
    screen
      .getByRole("button", { name: "Start translation trial" })
      .hasAttribute("disabled")
  ).toBe(false);
});

it.each(["error", "stopped"] as const)(
  "releases live media for a matching server relay %s phase and requires an explicit new trial",
  async phase => {
    const { view, activePeer, closes } = await startDiscordTrial();
    mocks.relayData = serverRelaySnapshot(phase);
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expect(screen.getByRole("alert").textContent).toBe(relayTerminalFailure);
    expect(document.body.textContent).not.toContain(
      "private-server-relay-runtime-token"
    );
    expect(document.body.textContent).not.toContain(relayVerificationFailure);
    expectSessionReleased(activePeer, closes);
    const releasedCloses = mocks.close.mock.calls.length;

    mocks.relayData = serverRelaySnapshot("streaming");
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expectSessionReleased(activePeer, closes);
    expect(mocks.close).toHaveBeenCalledTimes(releasedCloses);
    expect(screen.getByRole("alert").textContent).toBe(relayTerminalFailure);
  }
);

it.each(["error", "stopped"] as const)(
  "does not stop live translation for an unrelated session's terminal relay %s phase",
  async phase => {
    const { view, activePeer, closes } = await startDiscordTrial();
    mocks.relayData = serverRelaySnapshot(phase, "unrelated-session-id");
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expectSessionActive(activePeer, closes);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain(
      "private-server-relay-runtime-token"
    );
    await mocks.callbacks.appendBatches("synthetic-id", [
      { sequence: 0, pcmBase64: "synthetic-pcm-unrelated-session" },
    ]);
    expect(mocks.appendBatches).toHaveBeenCalledTimes(1);

    mocks.relayData = serverRelaySnapshot("streaming");
    view.rerender(React.createElement(OpenAiTranslationTrial));
    expectSessionActive(activePeer, closes);
    expect(screen.queryByRole("alert")).toBeNull();
  }
);

async function liveRecovery() {
  vi.useFakeTimers();
  const view = render(React.createElement(OpenAiTranslationTrial));
  await act(async () => choose(true));
  expect(screen.getByRole("status").textContent).toContain("OpenAI connected");
  const english = {
    getTracks: () => [],
    getAudioTracks: () => [{ readyState: "live" }],
  };
  await act(async () => peer.ontrack?.({ track: {}, streams: [english] }));
  return {
    view,
    english,
    activePeer: peer,
    owner: mocks.relayInstances.at(-1),
  };
}
async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}
function stillLive(activePeer: Peer) {
  expect(mocks.peers).toEqual([activePeer]);
  expect(mocks.token).toHaveBeenCalledTimes(1);
  expect(mic).toHaveBeenCalledTimes(1);
  expect(track.stop).not.toHaveBeenCalled();
  expect(activePeer.close).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toContain("OpenAI connected");
}
it("defaults Discord recovery on before Start and snapshots the checkbox for the session", async () => {
  const { activePeer, owner, english } = await liveRecovery();
  const checkbox = screen.getByRole("checkbox", {
    name: /Automatically recover/,
  }) as HTMLInputElement;
  expect(checkbox.checked).toBe(true);
  expect(checkbox.disabled).toBe(true);
  act(() => owner.fail());
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "backoff"
  );
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "charges continue"
  );
  await advance(1999);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  expect(mocks.begin.mock.calls[1][0].sessionId).not.toBe(owner.id);
  expect(mocks.attach.mock.calls.map(call => call[0])).toEqual([
    english,
    english,
  ]);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "resumed"
  );
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "Attempts: 1/3"
  );
  stillLive(activePeer);
  expect(
    (screen.getByLabelText("English translation audio") as HTMLAudioElement)
      .srcObject
  ).toBe(english);
});
it("coalesces relay errors with matching server snapshots and stale status errors", async () => {
  const { activePeer, owner } = await liveRecovery();
  act(() => {
    owner.fail();
    owner.callbacks.onError(
      "Discord audio delivery failed. The relay was stopped; the failed batch will not be retried or replayed."
    );
  });
  await advance(2000);
  mocks.relayQuery.mockResolvedValue(serverRelaySnapshot("error", owner.id));
  await advance(1000);
  expect(mocks.begin).toHaveBeenCalledTimes(2);
  stillLive(activePeer);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "Attempts: 1/3"
  );
});
it("retains the three-attempt budget across successful recoveries then visibly disables Discord", async () => {
  const { activePeer } = await liveRecovery();
  for (const delay of [2000, 4000, 8000]) {
    act(() => mocks.relayInstances.at(-1).fail());
    await advance(delay);
    expect(screen.getByLabelText("Discord recovery").textContent).toContain(
      "resumed"
    );
  }
  act(() => mocks.relayInstances.at(-1).fail());
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "Discord disabled"
  );
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "Attempts: 3/3"
  );
  await advance(120_000);
  expect(mocks.begin).toHaveBeenCalledTimes(4);
  stillLive(activePeer);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "Audio during the gap was not recovered or replayed"
  );
});
it("exhausts three failed Discord reservations without creating another paid session", async () => {
  const { activePeer, owner } = await liveRecovery();
  mocks.begin.mockRejectedValue(new Error("private-failure"));
  act(() => owner.fail());
  await advance(14_000);
  expect(mocks.begin).toHaveBeenCalledTimes(4);
  expect(mocks.botStatus).toHaveBeenCalledTimes(3);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "disabled"
  );
  stillLive(activePeer);
  expect(document.body.textContent).not.toContain("private-failure");
});
it("uses bounded read-only readiness reads and expires after sixty seconds", async () => {
  const { activePeer, owner } = await liveRecovery();
  const signals: AbortSignal[] = [];
  mocks.botStatus.mockImplementation((_input, { signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  act(() => owner.fail());
  await advance(60_000);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "disabled"
  );
  expect(signals.length).toBeGreaterThan(1);
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  stillLive(activePeer);
});
it.each([
  {
    state: "connected",
    queueDepth: 0,
    currentText: null,
    connectionDiagnostics: { voiceState: "connecting" },
  },
  {
    state: "connected",
    queueDepth: 1,
    currentText: null,
    connectionDiagnostics: { voiceState: "ready" },
  },
  {
    state: "connected",
    queueDepth: 0,
    currentText: "busy",
    connectionDiagnostics: { voiceState: "ready" },
  },
])(
  "waits for actual Ready and idle rather than just Connected: %j",
  async readiness => {
    const { owner, activePeer } = await liveRecovery();
    mocks.botStatus.mockResolvedValue(readiness);
    act(() => owner.fail());
    await advance(10_000);
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Discord recovery").textContent).toContain(
      "waiting"
    );
    stillLive(activePeer);
  }
);
it.each(["backoff", "ready read", "begin"])(
  "Stop during recovery %s invalidates late work",
  async stage => {
    const { owner, activePeer, english } = await liveRecovery();
    let resolve: ((value: any) => void) | undefined;
    if (stage === "ready read")
      mocks.botStatus.mockImplementation(
        () =>
          new Promise(r => {
            resolve = r;
          })
      );
    if (stage === "begin")
      mocks.begin.mockImplementation(
        ({ sessionId }) =>
          new Promise(r => {
            resolve = () => r(serverRelaySnapshot("buffering", sessionId));
          })
      );
    act(() => owner.fail());
    if (stage !== "backoff") await advance(2000);
    fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
    const calls = mocks.begin.mock.calls.length;
    await act(async () =>
      resolve?.({
        state: "connected",
        queueDepth: 0,
        currentText: null,
        connectionDiagnostics: { voiceState: "ready" },
      })
    );
    await advance(70_000);
    expect(mocks.begin).toHaveBeenCalledTimes(calls);
    expect(mocks.attach.mock.calls.map(call => call[0])).toEqual([english]);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(activePeer.close).toHaveBeenCalledTimes(1);
    expect(mocks.token).toHaveBeenCalledTimes(1);
    if (stage === "begin")
      expect(mocks.stop).toHaveBeenCalledWith({ sessionId: "synthetic-id-2" });
  }
);
it.each(["paused", "stopped", "disabled"])(
  "does not override explicit bot %s during readiness",
  async state => {
    const { owner, activePeer } = await liveRecovery();
    mocks.botStatus.mockResolvedValue({ state });
    act(() => owner.fail());
    await advance(2000);
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(activePeer.close).toHaveBeenCalledTimes(1);
  }
);
it.each(["UNAUTHORIZED", "FORBIDDEN"])(
  "raw readiness %s stops all media with redacted text",
  async code => {
    const { owner, activePeer } = await liveRecovery();
    mocks.botStatus.mockRejectedValue(
      Object.assign(new Error("private-auth"), { data: { code } })
    );
    act(() => owner.fail());
    await advance(2000);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(activePeer.close).toHaveBeenCalledTimes(1);
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("private-auth");
  }
);
it.each(["pagehide", "unmount", "provider failure"])(
  "cancels pending recovery on %s",
  async reason => {
    const { owner, activePeer, view } = await liveRecovery();
    act(() => owner.fail());
    if (reason === "pagehide") fireEvent(window, new Event("pagehide"));
    else if (reason === "unmount") view.unmount();
    else
      act(() => {
        activePeer.connectionState = "failed";
        activePeer.onconnectionstatechange?.();
      });
    await advance(70_000);
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.token).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(activePeer.close).toHaveBeenCalledTimes(1);
  }
);
it("never retries initial Discord admission even when recovery is enabled", async () => {
  vi.useFakeTimers();
  mocks.begin.mockRejectedValue(new Error("private-initial"));
  render(React.createElement(OpenAiTranslationTrial));
  await act(async () => choose(true));
  await advance(70_000);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.botStatus).not.toHaveBeenCalled();
  expect(mocks.token).not.toHaveBeenCalled();
  expect(mic).not.toHaveBeenCalled();
});
it("a raw append authorization error cannot be masked into automatic recovery", async () => {
  const { owner, activePeer } = await liveRecovery();
  mocks.appendBatches.mockRejectedValue(
    Object.assign(new Error("private-append-auth"), {
      data: { code: "FORBIDDEN" },
    })
  );
  await act(async () => {
    await expect(
      owner.callbacks.appendBatches(owner.id, [
        { sequence: 0, pcmBase64: "synthetic" },
      ])
    ).rejects.toThrow();
  });
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(activePeer.close).toHaveBeenCalledTimes(1);
  await advance(70_000);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
});
it("recovers a matching interrupted server snapshot but ignores a wrong-session terminal", async () => {
  const { activePeer, owner } = await liveRecovery();
  mocks.relayQuery.mockResolvedValue({
    ...serverRelaySnapshot("error", "wrong-session"),
    message: "Discord relay lost its ready connection.",
  });
  await advance(1000);
  stillLive(activePeer);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  mocks.relayQuery.mockResolvedValue({
    ...serverRelaySnapshot("error", owner.id),
    message: "Discord relay lost its ready connection.",
  });
  await advance(1000);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "backoff"
  );
  await advance(2000);
  stillLive(activePeer);
  expect(mocks.begin).toHaveBeenCalledTimes(2);
});

it("matching explicit server operator stop is terminal even with recovery enabled", async () => {
  const { activePeer, owner } = await liveRecovery();
  mocks.relayQuery.mockResolvedValue(serverRelaySnapshot("stopped", owner.id));
  await advance(1000);
  await advance(70_000);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.botStatus).not.toHaveBeenCalled();
  expect(activePeer.close).toHaveBeenCalledTimes(1);
  expect(track.stop).toHaveBeenCalledTimes(1);
});
it("an interruption before remote English audio exists cannot recover or create another provider session", async () => {
  vi.useFakeTimers();
  render(React.createElement(OpenAiTranslationTrial));
  await act(async () => choose(true));
  act(() => mocks.relayInstances.at(-1).fail());
  await advance(70_000);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.botStatus).not.toHaveBeenCalled();
  expect(mocks.token).toHaveBeenCalledTimes(1);
  expect(track.stop).toHaveBeenCalledTimes(1);
});
it("the unchanged provider cap cancels a Discord backoff and never resets the paid session", async () => {
  const { activePeer } = await liveRecovery();
  await advance(TRANSLATION_MAX_SECONDS * 1000 - 1000);
  act(() => mocks.relayInstances.at(-1).fail());
  await advance(70_000);
  expect(mocks.begin).toHaveBeenCalledTimes(1);
  expect(mocks.token).toHaveBeenCalledTimes(1);
  expect(activePeer.close).toHaveBeenCalledTimes(1);
  expect(track.stop).toHaveBeenCalledTimes(1);
});
it.each(["capture", "malformed ACK"])(
  "rendered %s remains fail-closed rather than auto-recovering",
  async kind => {
    const { owner, activePeer } = await liveRecovery();
    if (kind === "capture")
      act(() =>
        owner.fail(
          "The browser could not load or attach remote English audio capture. Translation and the Discord relay must be stopped."
        )
      );
    else {
      mocks.appendBatches.mockResolvedValueOnce({
        ...serverRelaySnapshot("streaming", owner.id),
        receivedBatches: 2,
      });
      await act(async () => {
        await expect(
          owner.callbacks.appendBatches(owner.id, [
            { sequence: 0, pcmBase64: "synthetic" },
          ])
        ).rejects.toThrow();
        owner.fail();
      });
    }
    await advance(70_000);
    expect(mocks.begin).toHaveBeenCalledTimes(1);
    expect(mocks.token).toHaveBeenCalledTimes(1);
    expect(activePeer.close).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
  }
);
it("configuration authorization loss stops all media even after Discord recovery is exhausted", async () => {
  const { view, activePeer } = await liveRecovery();
  mocks.begin.mockRejectedValue(new Error("network"));
  act(() => mocks.relayInstances.at(-1).fail());
  await advance(14_000);
  expect(screen.getByLabelText("Discord recovery").textContent).toContain(
    "disabled"
  );
  mocks.statusError = Object.assign(new Error("private-auth"), {
    data: { code: "FORBIDDEN" },
  });
  view.rerender(React.createElement(OpenAiTranslationTrial));
  expect(activePeer.close).toHaveBeenCalledTimes(1);
  expect(track.stop).toHaveBeenCalledTimes(1);
  await advance(70_000);
  expect(mocks.begin).toHaveBeenCalledTimes(4);
});
