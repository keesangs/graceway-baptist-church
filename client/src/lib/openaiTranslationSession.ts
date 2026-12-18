export type TranslationCredential = {
  clientSecret: string;
  expiresAt: number;
  model: string;
  targetLanguage: string;
  pilotMaxSeconds: number;
};
export type TrialState = {
  phase: "idle" | "starting" | "live" | "stopped" | "error";
  message: string;
  elapsedSeconds: number;
};
const MODEL = "gpt-realtime-translate";
const CALLS_URL = "https://api.openai.com/v1/realtime/translations/calls";
export const PILOT_MAX_SECONDS = 120;
const CAPTION_LIMIT = 6000;

const SAFE_SESSION_ERRORS = new Set([
  "OpenAI API key is not configured. Add GRACEWAY_OPENAI_API_KEY through the project secret settings.",
  "A translation session request is already in progress. Wait before trying again.",
  "Translation session requests are busy. Please try again later.",
  "The trial allows three session requests per five minutes. Please wait before starting again.",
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
function mediaError(error: unknown) {
  const message =
    error && typeof error === "object" && "message" in error
      ? error.message
      : "";
  if (typeof message === "string" && SAFE_SESSION_ERRORS.has(message))
    return message;
  const name =
    error && typeof error === "object" && "name" in error ? error.name : "";
  return name === "NotAllowedError" || name === "SecurityError"
    ? "Microphone access was denied. Allow microphone access in your browser and start again."
    : name === "NotFoundError" || name === "OverconstrainedError"
      ? "The selected microphone is unavailable. Select another input and start again."
      : "The live translation connection failed. Check microphone access, OpenAI billing and your network, then start again.";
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
    }
  ) {}

  private current(id: number) {
    return this.active && this.generation === id;
  }
  private publish(phase: TrialState["phase"], message: string) {
    this.state = { ...this.state, phase, message };
    this.callbacks.onState({ ...this.state });
  }
  private finish(phase: "stopped" | "error", message: string, notify = true) {
    this.generation += 1;
    this.active = false;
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
    if (notify) this.publish(phase, message);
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
    this.state = {
      phase: "starting",
      message: "Requesting microphone access…",
      elapsedSeconds: 0,
    };
    this.callbacks.onState({ ...this.state });
    this.captions = "";
    this.callbacks.onCaptions("");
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
    }, 1000);
    this.cap = setTimeout(() => {
      if (this.current(id))
        this.stop(
          "The two-minute trial limit was reached. Start again only when ready."
        );
    }, PILOT_MAX_SECONDS * 1000);
    this.deadline = setTimeout(() => {
      if (this.current(id))
        this.finish(
          "error",
          "Connection timed out. Microphone and pending requests were stopped. Start again when ready."
        );
    }, 20_000);
    try {
      if (
        !globalThis.isSecureContext ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof RTCPeerConnection === "undefined"
      ) {
        throw new Error("unsupported");
      }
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
      const offer = await peer.createOffer();
      if (!this.current(id)) return;
      await peer.setLocalDescription(offer);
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
        await response.body?.cancel();
        throw new Error("negotiation");
      }
      const answer = await response.text();
      if (!this.current(id)) return;
      if (answer.length > 100_000 || !answer.startsWith("v=0"))
        throw new Error("invalid SDP");
      await peer.setRemoteDescription({ type: "answer", sdp: answer });
      // 'live' is based on actual peer connectivity, not token or SDP success.
    } catch (error) {
      if (this.current(id)) this.finish("error", mediaError(error));
    }
  }
}
