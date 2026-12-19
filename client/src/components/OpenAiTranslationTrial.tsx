import { useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import {
  OpenaiTranslationSession,
  PILOT_MAX_SECONDS,
  type TrialState,
  type TrialStage,
} from "@/lib/openaiTranslationSession";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Languages,
  Loader2,
  Mic,
  RefreshCw,
  Square,
  Volume2,
} from "lucide-react";

const STAGE_LABELS: Record<TrialStage, string> = {
  browser_check: "Browser support",
  microphone: "Microphone access",
  credential: "OpenAI credential creation",
  peer_setup: "Browser audio setup",
  offer: "WebRTC offer creation",
  local_description: "Browser audio negotiation",
  sdp_exchange: "OpenAI speech handshake",
  remote_description: "OpenAI audio answer",
  connecting: "WebRTC connectivity",
};

export default function OpenAiTranslationTrial() {
  const status = trpc.openaiTranslation.status.useQuery(undefined, {
    staleTime: 30_000,
    retry: false,
  });
  const mutation = trpc.openaiTranslation.createSession.useMutation({
    retry: false,
  });
  const mutationRef = useRef(mutation);
  mutationRef.current = mutation;
  const controller = useRef<OpenaiTranslationSession | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<TrialState>({
    phase: "idle",
    message: "Ready for a browser-only trial.",
    elapsedSeconds: 0,
  });
  const [caption, setCaption] = useState("");
  const [consent, setConsent] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [input, setInput] = useState("");
  const [deviceMessage, setDeviceMessage] = useState("");
  const [blocked, setBlocked] = useState(false);
  const [hasAudio, setHasAudio] = useState(false);
  const [supported, setSupported] = useState(false);
  const busy = state.phase === "starting" || state.phase === "live";

  async function refreshInputs() {
    try {
      const available = await navigator.mediaDevices?.enumerateDevices();
      setDevices(
        (available ?? []).filter(device => device.kind === "audioinput")
      );
      setDeviceMessage(
        "Device names may appear only after microphone permission is granted."
      );
    } catch {
      setDeviceMessage(
        "Could not list microphone inputs. Check browser permissions."
      );
    }
  }

  useEffect(() => {
    let disposed = false;
    setSupported(
      Boolean(
        globalThis.isSecureContext &&
          typeof navigator.mediaDevices?.getUserMedia === "function" &&
          typeof RTCPeerConnection !== "undefined"
      )
    );
    void refreshInputs();
    controller.current = new OpenaiTranslationSession({
      createSession: () =>
        mutationRef.current.mutateAsync({ acknowledgeAudioProcessing: true }),
      onState: next => {
        if (!disposed) setState(next);
      },
      onCaptions: next => {
        if (!disposed) setCaption(next);
      },
      onAudio: stream => {
        const element = audio.current;
        if (!element) return;
        element.pause();
        element.srcObject = stream;
        if (!disposed) {
          setHasAudio(Boolean(stream));
          setBlocked(false);
        }
        if (stream)
          void element.play().catch(() => {
            if (!disposed && element.srcObject === stream) setBlocked(true);
          });
      },
    });
    const stopOnLeave = () =>
      controller.current?.stop(
        "Trial stopped because this page is no longer active."
      );
    const stopOnHidden = () => {
      if (document.visibilityState === "hidden") stopOnLeave();
    };
    window.addEventListener("pagehide", stopOnLeave);
    document.addEventListener("visibilitychange", stopOnHidden);
    return () => {
      disposed = true;
      window.removeEventListener("pagehide", stopOnLeave);
      document.removeEventListener("visibilitychange", stopOnHidden);
      controller.current?.dispose();
      controller.current = null;
    };
  }, []);

  return (
    <Card
      className="manus-no-record min-w-0 border-[#DCE4E7] bg-white shadow-sm"
      aria-label="OpenAI live translation trial"
    >
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-[#17324D]">
          <Languages className="shrink-0 text-[#C9973E]" size={22} /> 실시간
          통역 테스트 / Live translation trial
        </CardTitle>
        <CardDescription>
          Korean speech → English audio and captions · OpenAI
          gpt-realtime-translate
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-[#17324D]">
          <strong>Browser only · Not sent to Discord</strong>
          <p className="mt-1">
            This first trial does not change the Discord bot, DeepInfra voice,
            saved settings, or prepared transcript controls.
          </p>
          <p className="mt-2">
            Use headphones and select the microphone or USB sound-mixer input
            carrying Korean speech. The source language is detected
            automatically. Switching tabs or leaving this page stops the trial.
          </p>
        </div>
        <div className="grid min-w-0 gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <label
            className="min-w-0 text-sm font-semibold text-[#17324D]"
            htmlFor="translation-input"
          >
            Microphone / mixer input
            <select
              id="translation-input"
              value={input}
              onChange={event => setInput(event.target.value)}
              disabled={busy}
              className="mt-2 block w-full min-w-0 rounded-md border border-[#DCE4E7] bg-white p-2.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-[#2F6F9F]"
            >
              <option value="">Default microphone</option>
              {devices
                .filter(device => device.deviceId !== "default")
                .map((device, index) => (
                  <option
                    key={device.deviceId || index}
                    value={device.deviceId}
                  >
                    {device.label || `Microphone ${index + 1}`}
                  </option>
                ))}
            </select>
          </label>
          <Button
            variant="outline"
            onClick={() => void refreshInputs()}
            disabled={busy || !supported}
          >
            <RefreshCw size={16} /> Refresh inputs
          </Button>
        </div>
        {deviceMessage && (
          <p className="text-xs text-[#607A91]">{deviceMessage}</p>
        )}
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[#DCE4E7] p-4 text-sm text-[#17324D]">
          <input
            type="checkbox"
            checked={consent}
            onChange={event => setConsent(event.target.checked)}
            disabled={busy}
            className="mt-1 h-4 w-4 shrink-0 accent-[#17324D]"
          />
          <span>
            I agree to send this microphone audio to OpenAI for a paid
            translation trial.
            <span className="mt-1 block text-xs text-[#607A91]">
              The website does not save audio or captions. OpenAI’s processing
              policies apply. Published rate: $0.034 per audio minute. This
              browser stops after two minutes; it is not a provider-enforced
              spending limit.
            </span>
          </span>
        </label>
        {!supported && (
          <p
            role="alert"
            className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"
          >
            Open this page in a modern browser over HTTPS with microphone and
            WebRTC support. Microphone access may be blocked in an embedded
            preview; open the page in its own tab.
          </p>
        )}
        {status.error && (
          <p role="alert" className="text-sm text-red-800">
            Could not read OpenAI configuration. Reload this page or sign in
            with an administrator account.
          </p>
        )}
        {status.data && !status.data.configured && (
          <p role="alert" className="text-sm text-amber-900">
            OpenAI server key missing. Add GRACEWAY_OPENAI_API_KEY in the
            project’s protected secret settings.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => {
              if (consent && status.data?.configured)
                void controller.current?.start(input);
            }}
            disabled={
              busy || !consent || !supported || !status.data?.configured
            }
            className="bg-[#17324D] text-white hover:bg-[#245170]"
          >
            {state.phase === "starting" ? (
              <Loader2 className="animate-spin" size={16} />
            ) : (
              <Mic size={16} />
            )}{" "}
            Start translation trial
          </Button>
          <Button
            variant="outline"
            onClick={() => controller.current?.stop()}
            disabled={!busy}
            className="border-red-200 text-red-800"
          >
            <Square size={16} /> Stop translation
          </Button>
          <span
            className="text-sm tabular-nums text-[#607A91]"
            aria-label="Translation trial timer"
          >
            {state.elapsedSeconds} / {PILOT_MAX_SECONDS} seconds
          </span>
        </div>
        <div
          role={state.phase === "error" ? "alert" : "status"}
          aria-live="polite"
          className={`rounded-lg p-3 text-sm ${state.phase === "error" ? "bg-red-50 text-red-800" : "bg-[#F4F6F7] text-[#17324D]"}`}
        >
          <strong className="capitalize">{state.phase}</strong> ·{" "}
          {state.message}
        </div>
        {state.phase === "error" && state.diagnostic && (
          <div
            aria-label="Translation connection details"
            className="rounded-lg border border-red-100 bg-red-50 p-3 text-sm text-red-900"
          >
            <p className="break-words">
              Failed step: {STAGE_LABELS[state.diagnostic.stage]}
              {state.diagnostic.httpStatus
                ? ` · HTTP ${state.diagnostic.httpStatus}`
                : ""}
              {state.diagnostic.code ? ` · ${state.diagnostic.code}` : ""}
            </p>
            {[
              "credit_balance_exhausted",
              "insufficient_quota",
              "billing_hard_limit_reached",
            ].includes(state.diagnostic.code ?? "") && (
              <p className="mt-2">
                <a
                  href="https://platform.openai.com/account/billing"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-semibold underline underline-offset-2"
                >
                  Open OpenAI API billing
                </a>{" "}
                for the organization that owns your API key. Buying credits is
                your choice; this website does not make purchases or enable
                auto-recharge.
              </p>
            )}
          </div>
        )}
        <section
          className="min-w-0 rounded-lg border border-[#DCE4E7] p-4"
          aria-label="English translation captions"
        >
          <h3 className="text-sm font-semibold text-[#17324D]">
            English captions
          </h3>
          <p
            className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-7 text-[#242A30]"
            aria-live="off"
          >
            {caption ||
              "English translation appears here while you speak. Only the most recent text is kept in memory."}
          </p>
        </section>
        <div className="space-y-2">
          <p className="text-sm font-semibold text-[#17324D]">
            English audio · This browser only
          </p>
          <audio
            ref={audio}
            controls
            autoPlay
            playsInline
            className="w-full"
            aria-label="English translation audio"
          />
          {blocked && (
            <p role="alert" className="text-sm text-amber-900">
              Your browser blocked audio playback. Press Play English audio
              below.
            </p>
          )}
          <Button
            variant="outline"
            disabled={!hasAudio}
            onClick={() => {
              void audio.current
                ?.play()
                .then(() => setBlocked(false))
                .catch(() => setBlocked(true));
            }}
          >
            <Volume2 size={16} /> Play English audio
          </Button>
        </div>
        <p className="text-xs leading-5 text-[#607A91]">
          No automatic reconnect or replay. Speak a short Korean passage and
          compare the English meaning, especially Bible references and
          theological terms. A connected status confirms the transport, not
          translation accuracy or audible playback.
        </p>
      </CardContent>
    </Card>
  );
}
