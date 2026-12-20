export type MicrophoneCheckState = {
  phase: "idle" | "checking" | "listening" | "stopped" | "error";
  level: number;
  peak: number;
  signalDetected: boolean;
  message: string;
};

const PRIVACY =
  "Local only: no recording, no upload, no provider charge. Signal check only, not translation.";
const FAILURE = "The microphone check could not start. Please try again.";
const SIGNAL_THRESHOLD = 0.005;

type CheckSession = {
  context: AudioContext | null;
  stream: MediaStream | null;
  source: MediaStreamAudioSourceNode | null;
  analyser: AnalyserNode | null;
  mute: GainNode | null;
  samples: Float32Array<ArrayBuffer> | null;
  listeners: Array<{ track: MediaStreamTrack; ended: () => void }>;
  deadline: ReturnType<typeof setTimeout> | null;
  limit: ReturnType<typeof setTimeout> | null;
  tick: ReturnType<typeof setInterval> | null;
  cancelled: Promise<false>;
  cancel: () => void;
};

function stopTracks(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Continue releasing the other tracks even if one browser operation fails.
      }
    }
  } catch {
    // Cleanup must not expose browser/device errors to the UI.
  }
}

function microphoneFailure(error: unknown): string {
  // Only recognize fixed browser error names; never return raw exception text.
  let name: unknown;
  try {
    name = (error as { name?: unknown } | null)?.name;
  } catch {
    return FAILURE;
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone permission was denied. Allow access and start the check again.";
  }
  if (
    name === "NotFoundError" ||
    name === "OverconstrainedError" ||
    name === "NotReadableError" ||
    name === "AbortError"
  ) {
    return "The selected microphone is unavailable. Select an available input and try again.";
  }
  return FAILURE;
}

/** Explicit-start, in-memory microphone energy check. Never opens a provider session. */
export class OpenaiMicrophoneCheck {
  private onState: ((state: MicrophoneCheckState) => void) | null;
  private session: CheckSession | null = null;
  // A browser permission prompt cannot be cancelled. A restart waits for its
  // result to be discarded before issuing another request: at most one is open.
  private pendingPermission: Promise<void> | null = null;
  private disposed = false;
  private state: MicrophoneCheckState = {
    phase: "idle",
    level: 0,
    peak: 0,
    signalDetected: false,
    message: PRIVACY,
  };

  constructor(onState: (state: MicrophoneCheckState) => void) {
    this.onState = onState;
  }

  private current(session: CheckSession): boolean {
    return !this.disposed && this.session === session;
  }

  private notify(): void {
    if (this.disposed || !this.onState) return;
    const session = this.session;
    try {
      this.onState({ ...this.state });
    } catch {
      // A failing UI callback must not leave the microphone or timers running.
      if (session && this.current(session)) {
        this.finish(session, "error", FAILURE, false);
      }
    }
  }

  private finish(
    session: CheckSession,
    phase: "stopped" | "error",
    message: string,
    notify = true
  ): void {
    if (this.session !== session) return;
    this.session = null;
    session.cancel();
    if (session.deadline !== null) clearTimeout(session.deadline);
    if (session.limit !== null) clearTimeout(session.limit);
    if (session.tick !== null) clearInterval(session.tick);
    session.deadline = session.limit = session.tick = null;
    for (const { track, ended } of session.listeners) {
      try {
        track.removeEventListener("ended", ended);
      } catch {
        // Best-effort cleanup of every independently owned resource.
      }
    }
    session.listeners.length = 0;
    stopTracks(session.stream);
    session.stream = null;
    for (const node of [session.source, session.analyser, session.mute]) {
      try {
        node?.disconnect();
      } catch {
        // A disconnected node must not prevent the remaining cleanup.
      }
    }
    session.source = session.analyser = session.mute = null;
    session.samples?.fill(0);
    session.samples = null;
    const context = session.context;
    session.context = null;
    try {
      void context?.close().catch(() => {});
    } catch {
      // Already-closed contexts and rejected close promises are harmless.
    }
    this.state = {
      ...this.state,
      phase,
      level: 0,
      message: `${message} ${PRIVACY}`,
    };
    if (notify) this.notify();
  }

  private sample(session: CheckSession): void {
    if (!this.current(session) || !session.analyser || !session.samples) return;
    try {
      const samples = session.samples;
      session.analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (let index = 0; index < samples.length; index += 1) {
        const raw = samples[index];
        const value = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
        energy += value * value;
      }
      const level = Math.max(
        0,
        Math.min(1, Math.sqrt(energy / samples.length))
      );
      const peak = Math.max(this.state.peak, level);
      const signalDetected = peak >= SIGNAL_THRESHOLD;
      this.state = {
        phase: "listening",
        level,
        peak,
        signalDetected,
        message: `${signalDetected ? "Microphone energy detected; noise may trigger this, so it is not proof of speech." : "Listening for microphone energy for up to 10 seconds."} ${PRIVACY}`,
      };
      this.notify();
    } catch {
      if (this.current(session)) this.finish(session, "error", FAILURE);
    }
  }

  async start(deviceId?: string): Promise<void> {
    if (this.disposed || this.session) return;
    let cancel!: () => void;
    const cancelled = new Promise<false>(resolve => {
      cancel = () => resolve(false);
    });
    const session: CheckSession = {
      context: null,
      stream: null,
      source: null,
      analyser: null,
      mute: null,
      samples: null,
      listeners: [],
      deadline: null,
      limit: null,
      tick: null,
      cancelled,
      cancel,
    };
    this.session = session;
    this.state = {
      phase: "checking",
      level: 0,
      peak: 0,
      signalDetected: false,
      message: `Preparing a 10-second microphone check. ${PRIVACY}`,
    };
    session.deadline = setTimeout(() => {
      if (this.current(session)) {
        this.finish(
          session,
          "error",
          "Microphone setup timed out. Start again when ready."
        );
      }
    }, 20_000);

    try {
      if (
        typeof globalThis.AudioContext !== "function" ||
        typeof navigator === "undefined" ||
        typeof navigator.mediaDevices?.getUserMedia !== "function"
      ) {
        this.finish(
          session,
          "error",
          "This browser does not support the local microphone check."
        );
        return;
      }
      const context = new AudioContext();
      session.context = context;
      // Invoke resume in the original click's synchronous stack, before any
      // await (including before waiting for an old permission prompt to settle).
      const resuming = Promise.resolve(context.resume()).then(
        () => true,
        () => {
          if (this.current(session)) {
            this.finish(
              session,
              "error",
              "Local audio processing could not start. Please try again."
            );
          }
          return false;
        }
      );
      this.notify();
      if (
        !(await Promise.race([resuming, cancelled])) ||
        !this.current(session)
      )
        return;

      if (this.pendingPermission) {
        await Promise.race([this.pendingPermission, cancelled]);
        if (!this.current(session)) return;
      }
      const permission = Promise.resolve(
        navigator.mediaDevices.getUserMedia({
          audio: {
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        })
      ).then(stream => {
        if (!this.current(session)) {
          stopTracks(stream);
          return null;
        }
        session.stream = stream;
        return stream;
      });
      const pending = permission.then(
        () => {},
        () => {}
      );
      this.pendingPermission = pending;
      void pending.then(() => {
        if (this.pendingPermission === pending) {
          this.pendingPermission = null;
          // A stopped browser permission prompt cannot be cancelled. Notify the
          // admission guard only when its result has actually been discarded.
          this.notify();
        }
      });
      const stream = await Promise.race([permission, cancelled]);
      if (!stream || !this.current(session)) return;
      const tracks = stream.getAudioTracks();
      if (
        tracks.length === 0 ||
        tracks.some(track => track.readyState === "ended")
      ) {
        this.finish(
          session,
          "error",
          "The selected microphone is unavailable. Select an available input and try again."
        );
        return;
      }
      for (const track of tracks) {
        const ended = () => {
          if (this.current(session)) {
            this.finish(
              session,
              "error",
              "The microphone input ended. Start again with an available input."
            );
          }
        };
        session.listeners.push({ track, ended });
        track.addEventListener("ended", ended);
      }
      session.samples = new Float32Array(2048);
      session.source = context.createMediaStreamSource(stream);
      session.analyser = context.createAnalyser();
      session.analyser.fftSize = 2048;
      session.mute = context.createGain();
      // Keep analysis processing without any speaker feedback. Mute BEFORE
      // connecting any part of the graph to the destination.
      session.mute.gain.value = 0;
      session.source.connect(session.analyser);
      session.analyser.connect(session.mute);
      session.mute.connect(context.destination);
      if (session.deadline !== null) clearTimeout(session.deadline);
      session.deadline = null;
      session.tick = setInterval(() => this.sample(session), 100);
      session.limit = setTimeout(() => {
        if (this.current(session)) {
          const result = this.state.signalDetected
            ? "Check complete: microphone energy detected; this is not proof of speech."
            : "Check complete: no microphone signal above the noise-floor threshold detected.";
          this.finish(session, "stopped", result);
        }
      }, 10_000);
      this.state = {
        ...this.state,
        phase: "listening",
        message: `Listening for microphone energy for up to 10 seconds. ${PRIVACY}`,
      };
      this.notify();
    } catch (error) {
      if (this.current(session))
        this.finish(session, "error", microphoneFailure(error));
    }
  }

  hasPendingPermission(): boolean {
    return this.pendingPermission !== null;
  }

  stop(): void {
    if (this.session)
      this.finish(this.session, "stopped", "Microphone check stopped.");
  }

  dispose(): void {
    this.disposed = true;
    this.onState = null;
    if (this.session)
      this.finish(this.session, "stopped", "Microphone check stopped.", false);
  }
}
