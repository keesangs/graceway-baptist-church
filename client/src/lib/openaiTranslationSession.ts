import {
  TRANSLATION_MAX_SECONDS,
  TRANSLATION_DURATION_LABEL,
  TRANSLATION_START_LIMIT_MESSAGE,
} from "@shared/openaiTranslationPolicy";
import {
  TranslationAudioStatsSampler,
  unknownAudioDiagnostics,
  type TranslationAudioDiagnostics,
} from "./openaiTranslationDiagnostics";
export type { TranslationAudioDiagnostics } from "./openaiTranslationDiagnostics";

export type TranslationCredential = {
  clientSecret: string;
  expiresAt: number;
  model: string;
  targetLanguage: string;
  pilotMaxSeconds: number;
};
export type TrialStage =
  | "browser_check"
  | "microphone"
  | "credential"
  | "peer_setup"
  | "offer"
  | "local_description"
  | "sdp_exchange"
  | "remote_description"
  | "connecting";
const SAFE_PROVIDER_CODES = new Set([
  "credit_balance_exhausted",
  "insufficient_quota",
  "billing_hard_limit_reached",
  "rate_limit_exceeded",
  "invalid_api_key",
  "invalid_client_secret",
  "invalid_ephemeral_key",
  "session_expired",
  "model_not_found",
  "permission_denied",
]);
type TrialDiagnostic = {
  stage: TrialStage;
  httpStatus?: number;
  code?: string;
};
export type TrialState = {
  phase: "idle" | "starting" | "live" | "stopped" | "error";
  message: string;
  elapsedSeconds: number;
  diagnostic?: TrialDiagnostic;
};
const MODEL = "gpt-realtime-translate";
const CALLS_URL = "https://api.openai.com/v1/realtime/translations/calls";
// Compatibility export for existing callers; the former pilot is now worship-length.
export const PILOT_MAX_SECONDS = TRANSLATION_MAX_SECONDS;
const CAPTION_LIMIT = 6000;

class SafeHandshakeError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly code?: string
  ) {
    super(message);
  }
}

/** Read only bounded failure JSON; never display or log provider message/body. */
async function handshakeError(response: Response): Promise<SafeHandshakeError> {
  let code: string | undefined;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      const parts: Uint8Array[] = [];
      let length = 0;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > 16_384) {
          await reader.cancel();
          break;
        }
        parts.push(next.value);
      }
      if (length <= 16_384) {
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.length;
        }
        const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (
          data &&
          typeof data === "object" &&
          "error" in data &&
          data.error &&
          typeof data.error === "object"
        ) {
          const error = data.error as Record<string, unknown>;
          for (const field of ["code", "type"] as const) {
            const value = field in error ? error[field] : undefined;
            if (typeof value === "string" && SAFE_PROVIDER_CODES.has(value)) {
              code = value;
              break;
            }
          }
        }
      }
    } catch {
      /* HTTP status remains useful when the body is malformed or interrupted. */
    } finally {
      reader.releaseLock();
    }
  }
  const message =
    code === "credit_balance_exhausted"
      ? "OpenAI API credits are exhausted. Add credits in OpenAI Billing for the organization owning this API key, wait a few minutes, then start again."
      : code === "insufficient_quota" || code === "billing_hard_limit_reached"
        ? "OpenAI API quota or an enforced spending limit blocked this trial. Check API billing, available credits and usage limits before starting again."
        : code === "rate_limit_exceeded"
          ? "OpenAI rate-limited the speech connection. Wait before starting again; check API limits if it continues."
          : response.status === 429
            ? "OpenAI limited the speech connection (HTTP 429). Check API billing and rate limits before starting again."
            : response.status === 401
              ? "OpenAI rejected the short-lived speech credential. Start a new trial; if it repeats, check project API access."
              : response.status === 403 || response.status === 404
                ? "OpenAI refused this speech connection. Check gpt-realtime-translate access for the API project."
                : response.status === 400 || response.status === 422
                  ? "OpenAI rejected the browser audio handshake. Update your browser and try again; if it continues, report these connection details."
                  : "OpenAI could not establish this speech connection. Try again later and report these connection details if it continues.";
  return new SafeHandshakeError(message, response.status, code);
}

const SAFE_SESSION_ERRORS = new Set([
  "OpenAI API key is not configured. Add GRACEWAY_OPENAI_API_KEY through the project secret settings.",
  "A translation session request is already in progress. Wait before trying again.",
  "Translation session requests are busy. Please try again later.",
  TRANSLATION_START_LIMIT_MESSAGE,
  "OpenAI rejected the API key. Check the project key in secret settings.",
  "This OpenAI project cannot access gpt-realtime-translate. Check model access and API billing.",
  "OpenAI quota or rate limit was reached. Check API billing and try again later.",
  "OpenAI could not create the translation session. Please try again later.",
  "OpenAI returned an invalid or expired translation credential. Please start a new trial.",
  "OpenAI session request timed out. Please try again.",
  "OpenAI session request failed. Check the connection and try again.",
]);

function stopTracks(stream: MediaStream | null) {
  stream?.getTracks().forEach(track => {
    track.onended = null;
    track.stop();
  });
}
function mediaError(error: unknown, stage: TrialStage) {
  if (error instanceof SafeHandshakeError) return error.message;
  const message =
    error && typeof error === "object" && "message" in error
      ? error.message
      : "";
  if (typeof message === "string" && SAFE_SESSION_ERRORS.has(message))
    return message;
  const name =
    error && typeof error === "object" && "name" in error ? error.name : "";
  if (stage === "browser_check")
    return "This browser cannot open a secure microphone/WebRTC trial. Use a modern browser over HTTPS in its own tab.";
  if (stage === "credential")
    return "The administrator session could not create an OpenAI speech credential. Reload, sign in again if needed, and check API configuration.";
  if (stage === "sdp_exchange")
    return "The browser could not reach OpenAI for the speech connection. Check your network, VPN/firewall and browser extensions, then start again.";
  if (stage === "remote_description")
    return "The browser could not accept OpenAI's audio connection. Update your browser or try another modern browser, then start again.";
  if (stage !== "microphone")
    return "The browser could not prepare its WebRTC audio connection. Update your browser and try again.";
  return name === "NotAllowedError" || name === "SecurityError"
    ? "Microphone access was denied. Allow microphone access in your browser and start again."
    : name === "NotFoundError" || name === "OverconstrainedError"
      ? "The selected microphone is unavailable. Select another input and start again."
      : name === "NotReadableError"
        ? "The microphone could not be opened. Close other apps using it or choose another input, then start again."
        : "Microphone capture failed. Check the selected input and browser permissions, then start again.";
}

/** Browser-only media lifetime. No recording, storage, automatic retry or Discord calls. */
export class OpenaiTranslationSession {
  private generation = 0;
  private active = false;
  private input: MediaStream | null = null;
  private output: MediaStream | null = null;
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private abort: AbortController | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private cap: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private captions = "";
  private audioDiagnostics = unknownAudioDiagnostics();
  private diagnosticsOwner: {
    id: number;
    busy: boolean;
    sampler: TranslationAudioStatsSampler;
  } | null = null;
  private state: TrialState = {
    phase: "idle",
    message: "Ready for a browser-only trial.",
    elapsedSeconds: 0,
  };

  constructor(
    private readonly callbacks: {
      createSession: () => Promise<TranslationCredential>;
      onState: (state: TrialState) => void;
      onCaptions: (text: string) => void;
      onAudio: (stream: MediaStream | null) => void;
      onDiagnostics?: (value: TranslationAudioDiagnostics) => void;
    }
  ) {}

  private current(id: number) {
    return this.active && this.generation === id;
  }
  private publishAudioDiagnostics() {
    try {
      this.callbacks.onDiagnostics?.({ ...this.audioDiagnostics });
    } catch {
      /* Optional diagnostics consumers must never interrupt media or cleanup. */
    }
  }
  private microphoneFlags() {
    let microphoneEnabled: boolean | null = null;
    let microphoneMuted: boolean | null = null;
    try {
      const tracks = this.input?.getAudioTracks() ?? [];
      if (tracks.length) {
        if (tracks.every(track => typeof track.enabled === "boolean"))
          microphoneEnabled = tracks.some(track => track.enabled);
        if (tracks.every(track => typeof track.muted === "boolean"))
          microphoneMuted = tracks.every(track => track.muted);
      }
    } catch {
      /* Track inspection is best-effort, including during browser teardown. */
    }
    return { microphoneEnabled, microphoneMuted };
  }
  private async sampleAudioDiagnostics(id: number) {
    const owner = this.diagnosticsOwner;
    if (!owner || owner.id !== id || !this.current(id)) return;
    this.audioDiagnostics = {
      ...this.audioDiagnostics,
      ...this.microphoneFlags(),
    };
    this.publishAudioDiagnostics();
    if (owner.busy || !this.current(id) || this.diagnosticsOwner !== owner)
      return;
    owner.busy = true;
    try {
      const peer = this.peer;
      const report =
        peer && typeof peer.getStats === "function"
          ? await peer.getStats()
          : null;
      if (!this.current(id) || this.diagnosticsOwner !== owner) return;
      this.audioDiagnostics = {
        ...owner.sampler.read(report),
        ...this.microphoneFlags(),
      };
      this.publishAudioDiagnostics();
    } catch {
      if (!this.current(id) || this.diagnosticsOwner !== owner) return;
      owner.sampler.reset();
      this.audioDiagnostics = {
        ...unknownAudioDiagnostics(),
        ...this.microphoneFlags(),
      };
      this.publishAudioDiagnostics();
    } finally {
      // An old promise cannot clear a subsequent session's in-flight ownership.
      if (this.diagnosticsOwner === owner) owner.busy = false;
    }
  }
  private publish(phase: TrialState["phase"], message: string) {
    this.state = { ...this.state, phase, message };
    this.callbacks.onState({ ...this.state });
  }
  private finish(phase: "stopped" | "error", message: string, notify = true) {
    const id = ++this.generation;
    this.active = false;
    this.diagnosticsOwner?.sampler.reset();
    this.diagnosticsOwner = null;
    if (this.deadline) clearTimeout(this.deadline);
    if (this.cap) clearTimeout(this.cap);
    if (this.tick) clearInterval(this.tick);
    this.deadline = this.cap = this.tick = null;
    this.abort?.abort();
    this.abort = null;
    if (this.channel) {
      this.channel.onmessage =
        this.channel.onerror =
        this.channel.onclose =
          null;
      this.channel.close();
    }
    this.channel = null;
    if (this.peer) {
      this.peer.ontrack = null;
      this.peer.onconnectionstatechange = null;
      this.peer.close();
    }
    this.peer = null;
    stopTracks(this.input);
    stopTracks(this.output);
    this.input = this.output = null;
    this.callbacks.onAudio(null);
    // A cleanup consumer may synchronously start a new session; it owns state now.
    if (notify && this.generation === id) this.publish(phase, message);
  }
  stop(
    message = "Trial stopped. Microphone and translation connection are closed."
  ) {
    this.finish("stopped", message);
  }
  dispose() {
    this.finish("stopped", "", false);
  }

  async start(deviceId = "") {
    if (this.active) return;
    this.active = true;
    const id = ++this.generation;
    this.audioDiagnostics = unknownAudioDiagnostics();
    this.diagnosticsOwner = {
      id,
      busy: false,
      sampler: new TranslationAudioStatsSampler(),
    };
    this.publishAudioDiagnostics();
    if (!this.current(id)) return;
    this.state = {
      phase: "starting",
      message: "Requesting microphone access…",
      elapsedSeconds: 0,
    };
    this.callbacks.onState({ ...this.state });
    if (!this.current(id)) return;
    this.captions = "";
    this.callbacks.onCaptions("");
    if (!this.current(id)) return;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const started = Date.now();
    this.tick = setInterval(() => {
      if (!this.current(id)) return;
      this.state.elapsedSeconds = Math.min(
        PILOT_MAX_SECONDS,
        Math.floor((Date.now() - started) / 1000)
      );
      this.callbacks.onState({ ...this.state });
      if (this.current(id) && this.callbacks.onDiagnostics)
        void this.sampleAudioDiagnostics(id);
    }, 1000);
    this.cap = setTimeout(() => {
      if (this.current(id))
        this.stop(
          `The ${TRANSLATION_DURATION_LABEL} translation limit was reached. Start again only when ready.`
        );
    }, PILOT_MAX_SECONDS * 1000);
    let stage: TrialStage = "browser_check";
    this.deadline = setTimeout(() => {
      if (this.current(id)) {
        this.state.diagnostic = { stage };
        this.finish(
          "error",
          "Connection timed out. Microphone and pending requests were stopped. Start again when ready."
        );
      }
    }, 20_000);
    try {
      if (
        !globalThis.isSecureContext ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof RTCPeerConnection === "undefined"
      ) {
        throw new Error("unsupported");
      }
      stage = "microphone";
      const input = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      if (!this.current(id)) {
        stopTracks(input);
        return;
      }
      this.input = input;
      input.getAudioTracks().forEach(track => {
        track.onended = () => {
          if (this.current(id))
            this.finish(
              "error",
              "The microphone input ended. Select an available input and start again."
            );
        };
      });
      this.publish(
        "starting",
        "Creating a short-lived OpenAI translation connection…"
      );
      if (!this.current(id)) return;
      stage = "credential";
      const credential = await this.callbacks.createSession();
      if (!this.current(id)) return;
      if (
        credential.model !== MODEL ||
        credential.targetLanguage !== "en" ||
        !credential.clientSecret ||
        credential.expiresAt <= Date.now() / 1000
      ) {
        this.finish(
          "error",
          "The translation credential expired or was invalid. Start a new trial."
        );
        return;
      }
      stage = "peer_setup";
      const peer = new RTCPeerConnection();
      this.peer = peer;
      peer.onconnectionstatechange = () => {
        if (!this.current(id)) return;
        if (peer.connectionState === "connected") {
          if (this.deadline) clearTimeout(this.deadline);
          this.deadline = null;
          this.publish(
            "live",
            "Connected. Speak Korean; English audio plays in this browser only."
          );
        } else if (
          ["failed", "disconnected", "closed"].includes(peer.connectionState)
        ) {
          this.finish(
            "error",
            "The translation connection ended. No automatic reconnect will occur. Start again when ready."
          );
        }
      };
      peer.ontrack = event => {
        if (!this.current(id)) {
          event.track.stop();
          return;
        }
        this.output = event.streams[0] ?? new MediaStream([event.track]);
        this.callbacks.onAudio(this.output);
      };
      input.getTracks().forEach(track => peer.addTrack(track, input));
      const channel = peer.createDataChannel("oai-events");
      this.channel = channel;
      channel.onmessage = event => {
        if (
          !this.current(id) ||
          typeof event.data !== "string" ||
          event.data.length > 32_000
        )
          return;
        try {
          const data: unknown = JSON.parse(event.data);
          if (!data || typeof data !== "object" || !("type" in data)) return;
          if (
            data.type === "session.output_transcript.delta" &&
            "delta" in data &&
            typeof data.delta === "string"
          ) {
            this.captions = (this.captions + data.delta).slice(-CAPTION_LIMIT);
            this.callbacks.onCaptions(this.captions);
          } else if (data.type === "error") {
            this.finish(
              "error",
              "OpenAI reported a translation error. Check model access, billing and the network before starting again."
            );
          } else if (data.type === "session.closed") {
            this.stop("OpenAI closed this trial. Start again only when ready.");
          }
        } catch {
          /* Ignore malformed event content; never display raw provider data. */
        }
      };
      channel.onerror = () => {
        if (this.current(id))
          this.finish(
            "error",
            "The translation event channel failed. Start again when ready."
          );
      };
      channel.onclose = () => {
        if (this.current(id))
          this.finish(
            "error",
            "The translation event channel closed. Start again when ready."
          );
      };
      stage = "offer";
      const offer = await peer.createOffer();
      if (!this.current(id)) return;
      stage = "local_description";
      await peer.setLocalDescription(offer);
      if (!this.current(id)) return;
      stage = "sdp_exchange";
      this.publish("starting", "Connecting browser audio to OpenAI…");
      if (!this.current(id)) return;
      const response = await fetch(CALLS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential.clientSecret}`,
          "Content-Type": "application/sdp",
        },
        body: offer.sdp,
        signal,
        redirect: "error",
      });
      if (!this.current(id)) {
        await response.body?.cancel();
        return;
      }
      if (!response.ok) {
        throw await handshakeError(response);
      }
      const answer = await response.text();
      if (!this.current(id)) return;
      stage = "remote_description";
      if (answer.length > 100_000 || !answer.startsWith("v=0"))
        throw new Error("invalid SDP");
      await peer.setRemoteDescription({ type: "answer", sdp: answer });
      stage = "connecting";
      // 'live' is based on actual peer connectivity, not token or SDP success.
    } catch (error) {
      if (this.current(id)) {
        this.state.diagnostic = {
          stage,
          ...(error instanceof SafeHandshakeError
            ? { httpStatus: error.httpStatus, code: error.code }
            : {}),
        };
        this.finish("error", mediaError(error, stage));
      }
    }
  }
}
