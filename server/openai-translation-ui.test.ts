// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import OpenAiTranslationTrial from "../client/src/components/OpenAiTranslationTrial";

const mocks = vi.hoisted(() => ({
  configured: true,
  mutateAsync: vi.fn(),
  begin: vi.fn(),
  append: vi.fn(),
  appendBatches: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    openaiTranslation: {
      beginRelay: { useMutation: () => ({ mutateAsync: mocks.begin }) },
      appendRelay: { useMutation: () => ({ mutateAsync: mocks.append }) },
      appendRelayBatches: {
        useMutation: () => ({ mutateAsync: mocks.appendBatches }),
      },
      stopRelay: { useMutation: () => ({ mutateAsync: mocks.stop }) },
      relayStatus: { useQuery: () => ({ data: undefined, error: null }) },
      status: {
        useQuery: () => ({
          data: { configured: mocks.configured },
          error: null,
        }),
      },
      createSession: {
        useMutation: () => ({ mutateAsync: mocks.mutateAsync }),
      },
    },
  },
}));
let track: { stop: ReturnType<typeof vi.fn>; onended: null | (() => void) };
let media: ReturnType<typeof vi.fn>;
let peer: Peer;
let play: ReturnType<typeof vi.spyOn>;
class Peer {
  connectionState = "new";
  onconnectionstatechange: null | (() => void) = null;
  ontrack: null | ((event: unknown) => void) = null;
  channel = {
    close: vi.fn(),
    onmessage: null as null | ((event: unknown) => void),
    onerror: null,
    onclose: null,
  };
  constructor() {
    peer = this;
  }
  addTrack() {}
  createDataChannel() {
    return this.channel;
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
  mocks.configured = true;
  mocks.begin.mockReset();
  mocks.append.mockReset();
  mocks.appendBatches.mockReset();
  mocks.stop.mockReset();
  mocks.mutateAsync.mockReset().mockImplementation(async () => ({
    clientSecret: "ek_synthetic",
    expiresAt: Date.now() / 1000 + 60,
    model: "gpt-realtime-translate",
    targetLanguage: "en",
    pilotMaxSeconds: 120,
  }));
  track = { stop: vi.fn(), onended: null };
  media = vi.fn().mockResolvedValue({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: media,
      enumerateDevices: vi
        .fn()
        .mockResolvedValue([
          { deviceId: "usb-mixer", kind: "audioinput", label: "USB mixer" },
        ]),
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => new Response("v=0\r\n"))
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(
    () => undefined
  );
  play = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
});
async function start() {
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(
    screen.getByRole("button", { name: "Start translation trial" })
  );
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("Connected")
  );
}

describe("OpenAI trial panel", () => {
  it("explains browser-only use and requires consent without requesting microphone or session on mount/refresh", async () => {
    render(React.createElement(OpenAiTranslationTrial));
    expect(screen.getByText("Browser only · Not sent to Discord")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "USB mixer" })).toBeTruthy()
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh inputs" }));
    expect(media).not.toHaveBeenCalled();
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });
  it("shows exhausted credits, safe failed-step details and a billing link after a rejected handshake", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "credit_balance_exhausted",
            message: "private-provider-text",
          },
        }),
        { status: 429 }
      )
    );
    render(React.createElement(OpenAiTranslationTrial));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(
      screen.getByRole("button", { name: "Start translation trial" })
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "API credits are exhausted"
      )
    );
    const details = screen.getByLabelText("Translation connection details");
    expect(details.textContent).toContain("OpenAI speech handshake");
    expect(details.textContent).toContain("HTTP 429");
    expect(details.textContent).toContain("credit_balance_exhausted");
    expect(
      screen
        .getByRole("link", { name: "Open OpenAI API billing" })
        .getAttribute("href")
    ).toBe("https://platform.openai.com/account/billing");
    expect(document.body.textContent).not.toContain("private-provider-text");
    expect(track.stop).toHaveBeenCalled();
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(false);
  });
  it("selects mixer, starts only by click, prevents duplicate starts and releases resources on Stop", async () => {
    render(React.createElement(OpenAiTranslationTrial));
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "USB mixer" })).toBeTruthy()
    );
    fireEvent.change(screen.getByLabelText("Microphone / mixer input"), {
      target: { value: "usb-mixer" },
    });
    await start();
    expect(media.mock.calls[0][0].audio.deviceId).toEqual({
      exact: "usb-mixer",
    });
    expect(mocks.mutateAsync).toHaveBeenCalledWith({
      acknowledgeAudioProcessing: true,
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Start translation trial" })
    );
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
    expect(track.stop).toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("stopped");
  });
  it("exposes manual audio playback recovery and bounded literal captions", async () => {
    play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    render(React.createElement(OpenAiTranslationTrial));
    await start();
    const output = { getTracks: () => [{ stop: vi.fn() }] };
    peer.ontrack?.({ track: {}, streams: [output] });
    await waitFor(() =>
      expect(
        screen.getByText(/Your browser blocked audio playback/)
      ).toBeTruthy()
    );
    fireEvent.click(screen.getByRole("button", { name: "Play English audio" }));
    await waitFor(() =>
      expect(
        screen.queryByText(/Your browser blocked audio playback/)
      ).toBeNull()
    );
    peer.channel.onmessage?.({
      data: JSON.stringify({
        type: "session.output_transcript.delta",
        delta: "<script>synthetic English</script>",
      }),
    });
    await waitFor(() =>
      expect(
        screen.getByText("<script>synthetic English</script>")
      ).toBeTruthy()
    );
    expect(document.querySelector("script")).toBeNull();
  });
  it("stops on hidden tab and page exit without restarting on visibility return", async () => {
    render(React.createElement(OpenAiTranslationTrial));
    await start();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    fireEvent(document, new Event("visibilitychange"));
    expect(track.stop).toHaveBeenCalled();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    fireEvent(document, new Event("visibilitychange"));
    fireEvent(window, new Event("pagehide"));
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
  });
  it("stops on unmount and never leaves media running", async () => {
    const view = render(React.createElement(OpenAiTranslationTrial));
    await start();
    view.unmount();
    expect(track.stop).toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalled();
  });
  it("clearly blocks Start when the project key or browser support is unavailable", async () => {
    mocks.configured = false;
    vi.stubGlobal("isSecureContext", false);
    render(React.createElement(OpenAiTranslationTrial));
    expect(screen.getByText(/OpenAI server key missing/)).toBeTruthy();
    expect(screen.getByText(/modern browser over HTTPS/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(true);
    expect(media).not.toHaveBeenCalled();
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });
});
