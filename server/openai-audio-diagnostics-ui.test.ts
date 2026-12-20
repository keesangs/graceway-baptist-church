// @vitest-environment jsdom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OpenAiTranslationTrial from "../client/src/components/OpenAiTranslationTrial";
import OpenaiAudioDiagnostics, {
  EMPTY_AUDIO_DIAGNOSTICS,
} from "../client/src/components/OpenaiAudioDiagnostics";

const api = vi.hoisted(() => ({
  create: vi.fn(),
  begin: vi.fn(),
  stop: vi.fn(),
  configured: true,
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      client: {
        openaiTranslation: {
          beginRelay: { mutate: api.begin },
          appendRelay: { mutate: vi.fn() },
          appendRelayBatches: { mutate: vi.fn() },
          stopRelay: { mutate: api.stop },
        },
      },
    }),
    openaiTranslation: {
      status: {
        useQuery: () => ({ data: { configured: api.configured }, error: null }),
      },
      relayStatus: { useQuery: () => ({ data: undefined, error: null }) },
      createSession: { useMutation: () => ({ mutateAsync: api.create }) },
    },
  },
}));
let amplitude = 0;
let stops: Array<ReturnType<typeof vi.fn>>;
let contexts: FakeContext[];
let peers: FakePeer[];
let media: ReturnType<typeof vi.fn>;
class FakeNode {
  connect = vi.fn();
  disconnect = vi.fn();
}
class FakeContext {
  state = "running";
  sampleRate = 48000;
  destination = {};
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => {
    this.state = "closed";
  });
  createMediaStreamSource = vi.fn(() => new FakeNode());
  createGain = vi.fn(() =>
    Object.assign(new FakeNode(), { gain: { value: 1 } })
  );
  createAnalyser = vi.fn(() =>
    Object.assign(new FakeNode(), {
      fftSize: 2048,
      frequencyBinCount: 1024,
      getFloatTimeDomainData: (data: Float32Array) => data.fill(amplitude),
    })
  );
  constructor() {
    contexts.push(this);
  }
}
class FakePeer {
  connectionState = "new";
  onconnectionstatechange: (() => void) | null = null;
  ontrack: (() => void) | null = null;
  channel = { onmessage: null, onclose: null, onerror: null, close: vi.fn() };
  addTrack = vi.fn();
  createDataChannel = vi.fn(() => this.channel);
  createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0\r\n" }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => {
    this.connectionState = "connected";
    this.onconnectionstatechange?.();
  });
  getStats = vi.fn(
    async () =>
      new Map([
        [
          "input",
          {
            type: "media-source",
            kind: "audio",
            audioLevel: 0.2,
            token: "PRIVATE_RTC_CANARY",
          },
        ],
        ["send", { type: "outbound-rtp", kind: "audio", packetsSent: 30 }],
        [
          "receive",
          {
            type: "inbound-rtp",
            kind: "audio",
            packetsReceived: 0,
            audioLevel: 0,
          },
        ],
      ])
  );
  close = vi.fn();
  constructor() {
    peers.push(this);
  }
}
async function flush() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("React", React);
  contexts = [];
  peers = [];
  stops = [];
  amplitude = 0;
  api.configured = true;
  api.begin.mockReset();
  api.stop.mockReset();
  api.create.mockReset().mockImplementation(async () => ({
    clientSecret: "ek_diagnostics_synthetic", // pragma: allowlist secret
    expiresAt: Date.now() / 1000 + 60,
    model: "gpt-realtime-translate",
    targetLanguage: "en",
    pilotMaxSeconds: 3600,
  }));
  media = vi.fn(async () => {
    const stop = vi.fn();
    stops.push(stop);
    const track = {
      stop,
      enabled: true,
      muted: false,
      onended: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: media,
      enumerateDevices: vi.fn(async () => [
        {
          deviceId: "selected-input",
          kind: "audioinput",
          label: "USB microphone",
        },
      ]),
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("v=0\r\n"))
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(
    () => undefined
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
});

describe("operator audio diagnostics", () => {
  it("opens no microphone/provider on mount and checks only the explicitly selected mic without consent/API", async () => {
    render(React.createElement(OpenAiTranslationTrial));
    await flush();
    expect(media).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Microphone / mixer input"), {
      target: { value: "selected-input" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Check microphone (no API charge)" })
    );
    await flush();
    expect(media).toHaveBeenCalledTimes(1);
    expect(media.mock.calls[0][0].audio.deviceId).toEqual({
      exact: "selected-input",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    expect(api.begin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(true);
    expect(
      screen.getByLabelText("Microphone / mixer input").hasAttribute("disabled")
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Start translation trial" })
    );
    expect(api.create).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_100);
    });
    expect(stops[0]).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalled();
    expect(screen.getByText(/검사 중 신호가 감지되지 않았습니다/)).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Start translation trial" })
        .hasAttribute("disabled")
    ).toBe(false);
  });
  it("detects a local signal, stops on page exit and never creates a translation", async () => {
    amplitude = 0.08;
    render(React.createElement(OpenAiTranslationTrial));
    await flush();
    fireEvent.click(
      screen.getByRole("button", { name: "Check microphone (no API charge)" })
    );
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(
      screen.getByLabelText("Local microphone check result").textContent
    ).toContain("Signal detected");
    fireEvent(window, new Event("pagehide"));
    await flush();
    expect(stops[0]).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("allows local diagnostics even without a configured OpenAI key and releases tracks on unmount", async () => {
    api.configured = false;
    const view = render(React.createElement(OpenAiTranslationTrial));
    await flush();
    fireEvent.click(
      screen.getByRole("button", { name: "Check microphone (no API charge)" })
    );
    await flush();
    expect(media).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(stops[0]).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });
  for (const ending of ["stop", "timeout"] as const) {
    it(`blocks paid Start after local permission ${ending} until the old request settles`, async () => {
      let release!: (stream: unknown) => void;
      const permission = new Promise(resolve => {
        release = resolve;
      });
      media.mockImplementationOnce(() => permission);
      render(React.createElement(OpenAiTranslationTrial));
      await flush();
      fireEvent.click(screen.getByRole("checkbox"));
      fireEvent.click(
        screen.getByRole("button", { name: "Check microphone (no API charge)" })
      );
      await flush();
      expect(media).toHaveBeenCalledTimes(1);
      if (ending === "stop") {
        fireEvent.click(
          screen.getByRole("button", { name: "Stop microphone check" })
        );
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
      }
      expect(contexts[0].close).toHaveBeenCalled();
      expect(
        screen
          .getByRole("button", { name: "Start translation trial" })
          .hasAttribute("disabled")
      ).toBe(true);
      expect(
        screen
          .getByRole("button", { name: "Check microphone (no API charge)" })
          .hasAttribute("disabled")
      ).toBe(true);
      expect(
        screen.getByText(/브라우저의 마이크 허용창이 아직 대기 중입니다/)
      ).toBeTruthy();
      expect(
        screen.queryByText(/검사 중 신호가 감지되지 않았습니다/)
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Start translation trial" })
      );
      expect(media).toHaveBeenCalledTimes(1);
      expect(api.create).not.toHaveBeenCalled();
      const staleTrack = { stop: vi.fn() };
      release({
        getTracks: () => [staleTrack],
        getAudioTracks: () => [staleTrack],
      });
      await flush();
      expect(staleTrack.stop).toHaveBeenCalledTimes(1);
      expect(
        screen
          .getByRole("button", { name: "Start translation trial" })
          .hasAttribute("disabled")
      ).toBe(false);
      fireEvent.click(
        screen.getByRole("button", { name: "Start translation trial" })
      );
      await flush();
      expect(media).toHaveBeenCalledTimes(2);
      expect(api.create).toHaveBeenCalledTimes(1);
    });
  }
  it("shows actual safe WebRTC counters without raw reports and disables local checks during paid translation", async () => {
    render(React.createElement(OpenAiTranslationTrial));
    await flush();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(
      screen.getByRole("button", { name: "Start translation trial" })
    );
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(peers[0].getStats).toHaveBeenCalled();
    expect(
      screen.getByLabelText("Translation packet diagnostics").textContent
    ).toContain("Sent audio packets: 30");
    expect(
      screen.getByLabelText("Translation packet diagnostics").textContent
    ).toContain("Received English packets: 0");
    expect(document.body.textContent).not.toContain("PRIVATE_RTC_CANARY");
    expect(
      screen
        .getByRole("button", { name: "Check microphone (no API charge)" })
        .hasAttribute("disabled")
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
    const count = peers[0].getStats.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(peers[0].getStats).toHaveBeenCalledTimes(count);
    expect(api.create).toHaveBeenCalledTimes(1);
  });
  it("distinguishes unavailable values from zero and does not diagnose unavailable as a dead mic", () => {
    const props = {
      inputDeviceId: "",
      translationBusy: true,
      translationElapsed: 20,
      captionPresent: false,
      diagnostics: EMPTY_AUDIO_DIAGNOSTICS,
      onCheckingChange: vi.fn(),
    };
    const view = render(React.createElement(OpenaiAudioDiagnostics, props));
    expect(
      screen.getByLabelText("Translation packet diagnostics").textContent
    ).toContain("Unavailable");
    expect(document.body.textContent).not.toContain(
      "현재 마이크 신호가 매우 작습니다"
    );
    view.rerender(
      React.createElement(OpenaiAudioDiagnostics, {
        ...props,
        diagnostics: {
          ...EMPTY_AUDIO_DIAGNOSTICS,
          microphoneLevel: 0,
          statsAvailable: true,
        },
      })
    );
    expect(screen.getByText(/현재 마이크 신호가 매우 작습니다/)).toBeTruthy();
  });
});
