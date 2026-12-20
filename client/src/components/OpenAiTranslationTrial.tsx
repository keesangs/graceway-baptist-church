import { useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import type { RelayTransportStats } from "@/lib/openaiDiscordRelay";
import {
  OpenaiDiscordRecovery,
  type DiscordRecoveryState,
} from "@/lib/openaiDiscordRecovery";
import type { RelaySnapshot } from "@shared/openaiDiscordRelay";
import {
  TRANSLATION_MAX_START_REQUESTS,
  TRANSLATION_START_WINDOW_MS,
} from "@shared/openaiTranslationPolicy";
import {
  OpenaiTranslationSession,
  PILOT_MAX_SECONDS,
  type TrialState,
  type TrialStage,
  type TranslationAudioDiagnostics,
} from "@/lib/openaiTranslationSession";
import OpenaiAudioDiagnostics, {
  EMPTY_AUDIO_DIAGNOSTICS,
} from "@/components/OpenaiAudioDiagnostics";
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

function durationClock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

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
  // Use the same authenticated transport without React Query mutation caching:
  // its default five-minute retention would keep completed base64 audio uploads.
  const relayClient = trpc.useUtils().client;
  const relayApi = useRef(relayClient.openaiTranslation);
  relayApi.current = relayClient.openaiTranslation;
  const relay = useRef<OpenaiDiscordRecovery | null>(null);
  const [autoRecover, setAutoRecover] = useState(true);
  const [recovery, setRecovery] = useState<DiscordRecoveryState>({
    phase: "off",
    attempts: 0,
  });
  const [broadcast, setBroadcast] = useState(false);
  const broadcasting = useRef(false);
  const [starting, setStarting] = useState(false);
  const startGuard = useRef(false);
  const startGeneration = useRef(0);
  const [relayFailure, setRelayFailure] = useState("");
  const [relayTransport, setRelayTransport] = useState<RelayTransportStats>({
    pendingUploadMs: 0,
    lastUploadRttMs: 0,
    lastUploadBatchCount: 0,
  });
  const [relayState, setRelayState] = useState<RelaySnapshot>({
    sessionId: null,
    phase: "idle",
    message: "Discord broadcast is off.",
    bufferedMs: 0,
    silenceFrames: 0,
    receivedBatches: 0,
  });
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
  const [audioDiagnostics, setAudioDiagnostics] =
    useState<TranslationAudioDiagnostics>(EMPTY_AUDIO_DIAGNOSTICS);
  const [microphoneChecking, setMicrophoneChecking] = useState(false);
  const microphoneCheckingRef = useRef(false);
  const busy = starting || state.phase === "starting" || state.phase === "live";
  const configurationAuthLost =
    status.error?.data?.code === "FORBIDDEN" ||
    status.error?.data?.code === "UNAUTHORIZED";
  useEffect(() => {
    if (configurationAuthLost && busy)
      stopAll(
        "Translation stopped because administrator access could not be verified."
      );
  }, [configurationAuthLost, busy]);
  const serverRelay = trpc.openaiTranslation.relayStatus.useQuery(undefined, {
    enabled: broadcast && busy && recovery.phase === "off",
    refetchInterval: 1000,
    retry: false,
  });
  useEffect(() => {
    if (broadcast && busy && recovery.phase === "off")
      relay.current?.observe(serverRelay.data, serverRelay.error);
  }, [serverRelay.data, serverRelay.error, broadcast, busy, recovery.phase]);

  function stopAll(message?: string) {
    startGeneration.current += 1;
    startGuard.current = false;
    setStarting(false);
    relay.current?.stop();
    controller.current?.stop(message);
  }
  async function startTrial() {
    if (
      startGuard.current ||
      microphoneCheckingRef.current ||
      busy ||
      !consent ||
      status.error ||
      !status.data?.configured
    )
      return;
    startGuard.current = true;
    setStarting(true);
    setRelayFailure("");
    const generation = ++startGeneration.current;
    broadcasting.current = broadcast;
    try {
      if (broadcast) await relay.current?.start(autoRecover);
      if (generation !== startGeneration.current) return;
      await controller.current?.start(input);
    } catch {
      if (generation === startGeneration.current) {
        setRelayFailure(
          "Discord broadcast could not start. Start the existing bot, wait for Connected with an empty queue, and try again."
        );
        relay.current?.stop();
      }
    } finally {
      if (generation === startGeneration.current) {
        startGuard.current = false;
        setStarting(false);
      }
    }
  }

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
    relay.current = new OpenaiDiscordRecovery({
      relayStatus: signal =>
        relayApi.current.relayStatus.query(undefined, { signal }),
      botStatus: signal =>
        relayClient.discordTts.botStatus.query(undefined, { signal }),
      onRecovery: next => {
        if (!disposed) {
          setRecovery(next);
          if (next.phase === "disabled")
            setRelayState(previous => ({
              ...previous,
              phase: "error",
              message:
                "Discord disabled after bounded recovery. Browser translation remains live; API usage charges continue until Stop translation.",
            }));
        }
      },
      begin: sessionId =>
        relayApi.current.beginRelay.mutate({
          sessionId,
          acknowledgeDiscordBroadcast: true,
        }),
      append: (sessionId, sequence, pcmBase64) =>
        relayApi.current.appendRelay.mutate({
          sessionId,
          sequence,
          pcmBase64,
        }),
      appendBatches: (sessionId, batches) =>
        relayApi.current.appendRelayBatches.mutate({ sessionId, batches }),
      stop: sessionId => relayApi.current.stopRelay.mutate({ sessionId }),
      onTransport: next => {
        if (!disposed) setRelayTransport(next);
      },
      onState: next => {
        if (!disposed) setRelayState(next);
      },
      onFatal: message => {
        if (!disposed) {
          setRelayFailure(message);
          stopAll(
            message.startsWith("Translation stopped because administrator")
              ? message
              : "Translation stopped because Discord broadcast ended."
          );
        }
      },
    });
    controller.current = new OpenaiTranslationSession({
      createSession: () =>
        mutationRef.current.mutateAsync({ acknowledgeAudioProcessing: true }),
      onState: next => {
        if (!disposed) {
          setState(
            broadcasting.current && next.phase === "live"
              ? {
                  ...next,
                  message:
                    "OpenAI connected. English audio is monitored here; check the Discord relay status below.",
                }
              : next
          );
          relay.current?.providerState(next.phase);
        }
      },
      onCaptions: next => {
        if (!disposed) setCaption(next);
      },
      onDiagnostics: next => {
        if (!disposed) setAudioDiagnostics(next);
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
        if (stream && broadcasting.current)
          void relay.current?.attach(stream).catch(() => {
            if (!disposed) {
              setRelayFailure(
                "The browser could not forward English audio to Discord. Translation was stopped."
              );
              stopAll(
                "Translation stopped because Discord audio capture failed."
              );
            }
          });
        if (stream)
          void element.play().catch(() => {
            if (!disposed && element.srcObject === stream) setBlocked(true);
          });
      },
    });
    // Switching tabs/minimizing is not an operator Stop. Keep the existing
    // bounded media session alive; actual page exit still ends both paths.
    const stopOnLeave = () =>
      stopAll("Trial stopped because this page was closed or navigated away.");
    window.addEventListener("pagehide", stopOnLeave);
    return () => {
      disposed = true;
      startGeneration.current += 1;
      window.removeEventListener("pagehide", stopOnLeave);
      relay.current?.dispose();
      relay.current = null;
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
          <strong>
            {broadcast
              ? "English audio → Existing Discord voice channel"
              : "Browser only · Not sent to Discord"}
          </strong>
          <p className="mt-1">
            {broadcast
              ? "OpenAI's English audio is sent directly through the existing connected bot. No second TTS request. Transcript playback and live Discord text are unavailable during broadcast; text is not queued for later."
              : "This trial does not change the Discord bot, DeepInfra voice, saved settings, or prepared transcript controls."}
          </p>
          <p className="mt-2">
            Use headphones and select the microphone or USB sound-mixer input
            carrying Korean speech. The source language is detected
            automatically. Switching tabs does not stop this trial. Use Stop
            translation when finished; closing or navigating away from this page
            stops it. Keep this device awake: browser/OS suspension can
            interrupt background audio.
          </p>
          <p className="mt-2 text-xs">
            OpenAI’s translation voice follows and dynamically adapts to the
            source speaker. There is no fixed calm California male voice, custom
            voice setting or custom prompt; Dennis settings are unchanged.
          </p>
        </div>
        <label
          className="block text-sm font-semibold text-[#17324D]"
          htmlFor="translation-output"
        >
          Translation output
          <select
            id="translation-output"
            value={broadcast ? "discord" : "browser"}
            disabled={busy}
            onChange={event => {
              setBroadcast(event.target.value === "discord");
              setConsent(false);
            }}
            className="mt-2 block w-full rounded-md border border-[#DCE4E7] bg-white p-2.5 text-sm font-normal"
          >
            <option value="browser">Browser only (default)</option>
            <option value="discord">Send English audio to Discord</option>
          </select>
        </label>
        {broadcast && (
          <div className="space-y-2 text-sm text-[#17324D]">
            <p>
              First start the existing Discord bot below and wait for Connected
              with an empty queue. This option does not start the bot or
              override an operator Stop. An existing connection may recover
              automatically. Dennis and speaking-rate preferences are unchanged;
              OpenAI supplies this live voice.
            </p>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={autoRecover}
                disabled={busy}
                onChange={event => setAutoRecover(event.target.checked)}
              />
              <span>
                Automatically recover Discord only after an interruption
                <span className="block text-xs text-[#607A91]">
                  Up to 3 attempts per explicit session, with 2/4/8-second
                  backoff and at most 60 seconds total recovery. Uses the same
                  live OpenAI session, does not start the bot or override an
                  operator Stop, and resumes only future audio. Gaps and failed
                  audio are not replayed.
                </span>
              </span>
            </label>
          </div>
        )}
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
              disabled={busy || microphoneChecking}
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
            disabled={busy || microphoneChecking || !supported}
          >
            <RefreshCw size={16} /> Refresh inputs
          </Button>
        </div>
        {deviceMessage && (
          <p className="text-xs text-[#607A91]">{deviceMessage}</p>
        )}
        <OpenaiAudioDiagnostics
          inputDeviceId={input}
          translationBusy={busy}
          translationElapsed={state.elapsedSeconds}
          captionPresent={caption.length > 0}
          diagnostics={audioDiagnostics}
          onCheckingChange={checking => {
            microphoneCheckingRef.current = checking;
            setMicrophoneChecking(checking);
          }}
        />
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
            translation trial
            {broadcast
              ? ", and broadcast the English audio to the configured Discord voice channel"
              : ""}
            .
            <span className="mt-1 block text-xs text-[#607A91]">
              The website does not save audio or captions. OpenAI’s processing
              policies apply. Published rate: $0.034 per audio minute. This
              session runs for up to {PILOT_MAX_SECONDS / 60} minutes; usage
              charges continue until Stop or a connection ends. This is not a
              provider-enforced spending limit. OpenAI or network conditions may
              end a session earlier.
            </span>
            <span className="mt-1 block text-xs text-[#607A91]">
              Website start limit: {TRANSLATION_MAX_START_REQUESTS} requests per
              administrator per {TRANSLATION_START_WINDOW_MS / 60_000} minutes.
              Failed or cancelled credential requests also count. No automatic
              OpenAI restart or replay.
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
            {configurationAuthLost
              ? "Administrator access could not be verified. Sign in with an administrator account, then refresh configuration."
              : "Could not refresh the website’s OpenAI configuration status. This does not by itself mean the OpenAI key or billing failed."}{" "}
            <Button
              variant="outline"
              size="sm"
              disabled={status.isFetching}
              onClick={() => void status.refetch()}
            >
              Refresh configuration
            </Button>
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
            onClick={() => void startTrial()}
            disabled={
              busy ||
              microphoneChecking ||
              !consent ||
              !supported ||
              !!status.error ||
              !status.data?.configured
            }
            className="bg-[#17324D] text-white hover:bg-[#245170]"
          >
            {starting || state.phase === "starting" ? (
              <Loader2 className="animate-spin" size={16} />
            ) : (
              <Mic size={16} />
            )}{" "}
            Start translation trial
          </Button>
          <Button
            variant="outline"
            onClick={() => stopAll()}
            disabled={!busy}
            className="border-red-200 text-red-800"
          >
            <Square size={16} /> Stop translation
          </Button>
          <span
            className="text-sm tabular-nums text-[#607A91]"
            aria-label="Translation trial timer"
          >
            {durationClock(state.elapsedSeconds)} /{" "}
            {durationClock(PILOT_MAX_SECONDS)} (min:sec)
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
        {broadcast && (
          <section
            aria-label="Discord translation relay"
            className="rounded-lg border border-[#DCE4E7] bg-[#F4F6F7] p-3 text-sm text-[#17324D]"
          >
            <strong>Discord: {relayState.phase}</strong> · {relayState.message}
            <p aria-label="Discord recovery" className="mt-2 text-xs">
              Discord recovery: {recovery.phase} · Attempts: {recovery.attempts}
              /3.
              {[
                "backoff",
                "waiting",
                "starting",
                "resumed",
                "disabled",
              ].includes(recovery.phase) && (
                <span>
                  {" "}
                  {recovery.phase === "disabled"
                    ? "Discord disabled after bounded recovery; no further attempts this session. "
                    : "Discord interruption: only future audio can resume. "}
                  Audio during the gap was not recovered or replayed. Browser
                  translation, captions and local monitoring remain live; OpenAI
                  API usage charges continue until Stop translation or the
                  OpenAI connection ends.
                </span>
              )}
            </p>
            <p className="mt-1 text-xs">
              Server audio buffer: {Math.round(relayState.bufferedMs)}ms ·
              Silence fill frames: {relayState.silenceFrames} · Audio batches:{" "}
              {relayState.receivedBatches}. These are server delivery counters,
              not a listener-quality guarantee.
            </p>
            <p aria-label="Discord upload timing" className="mt-2 text-xs">
              Browser pending upload: {relayTransport.pendingUploadMs}ms · Last
              upload round trip: {relayTransport.lastUploadRttMs}ms · Last
              request: {relayTransport.lastUploadBatchCount} audio chunks. These
              are browser upload measurements, separate from the server audio
              buffer.
            </p>
          </section>
        )}
        {relayFailure && (
          <p
            role="alert"
            className="rounded-lg bg-red-50 p-3 text-sm text-red-800"
          >
            {relayFailure}
          </p>
        )}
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
            English audio ·{" "}
            {broadcast
              ? recovery.phase === "disabled"
                ? "Local monitor (Discord disabled)"
                : ["backoff", "waiting", "starting"].includes(recovery.phase)
                  ? "Local monitor (Discord interrupted)"
                  : "Local monitor (also sent to Discord)"
              : "This browser only"}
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
          No automatic OpenAI restart or replay. Discord-only recovery, when
          selected before Start, never recreates the paid session. Speak a short
          Korean passage and compare the English meaning, especially Bible
          references and theological terms. A connected status confirms the
          transport, not translation accuracy or audible playback.
        </p>
      </CardContent>
    </Card>
  );
}
