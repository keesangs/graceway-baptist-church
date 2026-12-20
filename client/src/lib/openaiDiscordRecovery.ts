import { OpenaiDiscordRelay } from "./openaiDiscordRelay";
import type { RelaySnapshot } from "@shared/openaiDiscordRelay";

type RelayApi = ConstructorParameters<typeof OpenaiDiscordRelay>[0];
export type DiscordRecoveryState = {
  phase:
    | "off"
    | "ready"
    | "backoff"
    | "waiting"
    | "starting"
    | "resumed"
    | "disabled"
    | "stopped";
  attempts: number;
};
type BotReadiness = {
  state: string;
  queueDepth: number;
  currentText: string | null;
  connectionDiagnostics: { voiceState: string };
};
type Options = Omit<RelayApi, "onError"> & {
  botStatus: (signal: AbortSignal) => Promise<BotReadiness>;
  onRecovery: (state: DiscordRecoveryState) => void;
  onFatal: (message: string) => void;
  relayStatus?: (signal: AbortSignal) => Promise<RelaySnapshot>;
};
type Failure = "recoverable" | "invalid" | "operator" | "auth";
type Owner = {
  relay: OpenaiDiscordRelay;
  id: string | null;
  failure?: Failure;
  retired?: boolean;
};
const AUTH_MESSAGE =
  "Translation stopped because administrator access could not be verified.";
const BACKOFF = [2_000, 4_000, 8_000];
const RECOVERY_LIMIT_MS = 60_000;

export function discordAuthLost(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as {
    data?: { code?: string; httpStatus?: number };
    code?: string;
  };
  return (
    ["UNAUTHORIZED", "FORBIDDEN"].includes(
      value.data?.code ?? value.code ?? ""
    ) || [401, 403].includes(value.data?.httpStatus ?? 0)
  );
}
function apiFailure(error: unknown): Failure {
  if (discordAuthLost(error)) return "auth";
  const value = error as { data?: { code?: string }; code?: string } | null;
  return ["BAD_REQUEST", "PARSE_ERROR", "NOT_FOUND"].includes(
    value?.data?.code ?? value?.code ?? ""
  )
    ? "invalid"
    : "recoverable";
}
function terminalFailure(snapshot: RelaySnapshot): Failure {
  // Read only known server labels for classification; never publish response text.
  if (snapshot.phase === "stopped") return "operator";
  return [
    "Discord relay lost its ready connection.",
    "Discord relay bot connection failed.",
    "Discord relay audio ingress timed out.",
    "Discord relay player failed.",
    "Discord relay playback was interrupted.",
    "Discord relay audio backlog exceeded the safe limit.",
    "Discord relay audio encoding timed out.",
    "Discord relay audio stopped arriving.",
  ].includes(snapshot.message)
    ? "recoverable"
    : "invalid";
}
function validSnapshot(value: RelaySnapshot, id: string) {
  return (
    value &&
    value.sessionId === id &&
    ["starting", "buffering", "streaming", "error", "stopped"].includes(
      value.phase
    ) &&
    [value.bufferedMs, value.silenceFrames, value.receivedBatches].every(
      n => Number.isFinite(n) && n >= 0
    )
  );
}

/** Only replaces Discord capture/reservations. It cannot create an OpenAI session. */
export class OpenaiDiscordRecovery {
  private owner: Owner;
  private enabled = false;
  private active = false;
  private providerLive = false;
  private stream: MediaStream | null = null;
  private generation = 0;
  private attempts = 0;
  private remainingMs = RECOVERY_LIMIT_MS;
  private recovering = false;
  private disabled = false;
  private cancel: AbortController | null = null;
  private disposed = false;
  private polling: AbortController | null = null;

  constructor(private readonly options: Options) {
    this.owner = this.makeOwner();
  }
  private current(owner: Owner) {
    return (
      !this.disposed &&
      this.active &&
      this.owner === owner &&
      !owner.retired &&
      !this.disabled
    );
  }
  private publish(phase: DiscordRecoveryState["phase"]) {
    if (!this.disposed)
      this.options.onRecovery({ phase, attempts: this.attempts });
  }
  private makeOwner(): Owner {
    const owner = { id: null } as Owner;
    const request = async (
      id: string,
      call: () => Promise<RelaySnapshot>,
      ack?: number
    ) => {
      try {
        const result = await call();
        if (this.current(owner)) {
          if (
            !validSnapshot(result, id) ||
            (ack !== undefined &&
              !["error", "stopped"].includes(result.phase) &&
              result.receivedBatches !== ack)
          ) {
            owner.failure = "invalid";
            throw new Error("Invalid relay acknowledgement");
          }
          if (["error", "stopped"].includes(result.phase))
            owner.failure = terminalFailure(result);
        }
        return result;
      } catch (error) {
        if (this.current(owner)) {
          owner.failure ??= apiFailure(error);
          // The raw relay deliberately masks API error types. Inspect them here.
          if (owner.failure === "auth") this.fail(owner, "auth");
        }
        throw error;
      }
    };
    owner.relay = new OpenaiDiscordRelay({
      begin: id => {
        owner.id = id;
        return request(id, () => this.options.begin(id));
      },
      append: (id, sequence, pcm) =>
        request(id, () => this.options.append(id, sequence, pcm)),
      appendBatches: this.options.appendBatches
        ? (id, batches) =>
            request(
              id,
              () => this.options.appendBatches!(id, batches),
              batches.at(-1)!.sequence + 1
            )
        : undefined,
      stop: async id => {
        try {
          return await this.options.stop(id);
        } catch (error) {
          if (this.active && this.owner === owner && discordAuthLost(error))
            this.fail(owner, "auth");
          throw error;
        }
      },
      onState: next => {
        if (this.current(owner)) {
          this.options.onState(next);
          if (next.phase === "stopped") this.fail(owner, "operator");
        }
      },
      onTransport: next => {
        if (this.current(owner)) this.options.onTransport?.(next);
      },
      onError: message => {
        const recoverable =
          message ===
            "The Discord audio connection fell behind. The relay was stopped rather than accumulating or replaying audio." ||
          message ===
            "Discord audio delivery timed out. The relay was stopped; the pending batch will not be retried or replayed." ||
          message ===
            "Discord audio delivery failed. The relay was stopped; the failed batch will not be retried or replayed." ||
          // A recovery reservation may fail transiently; initial reservations never retry.
          (this.recovering &&
            message ===
              "The Discord relay could not be reserved. Check the existing bot connection and administrator session before starting again.");
        this.fail(
          owner,
          owner.failure ?? (recoverable ? "recoverable" : "invalid")
        );
      },
    });
    return owner;
  }
  async start(enabled: boolean): Promise<void> {
    this.stop();
    this.owner = this.makeOwner();
    this.active = true;
    this.enabled = enabled;
    this.disabled = false;
    this.attempts = 0;
    this.remainingMs = RECOVERY_LIMIT_MS;
    const owner = this.owner;
    this.publish(enabled ? "ready" : "off");
    if (!this.current(owner)) throw new Error("Cancelled");
    try {
      await owner.relay.start();
      if (this.current(owner) && this.enabled) this.poll(owner);
    } catch (error) {
      if (this.current(owner)) this.stop();
      throw error;
    }
  }
  providerState(phase: string) {
    this.providerLive = phase === "live";
    if (phase === "error" || phase === "stopped") this.stop();
  }
  async attach(stream: MediaStream): Promise<void> {
    this.stream = stream;
    if (this.active && !this.recovering && !this.disabled)
      await this.owner.relay.attach(stream);
  }
  observe(snapshot?: RelaySnapshot, error?: unknown) {
    if (!this.active) return;
    if (discordAuthLost(error)) {
      this.fail(this.owner, "auth");
      return;
    }
    // Old polls must not stop OpenAI or restart recovery while replacing a lease.
    if (this.disabled || this.recovering || !this.owner.id) return;
    if (error) this.fail(this.owner, "recoverable", "verification");
    else if (snapshot?.sessionId === this.owner.id) {
      if (!validSnapshot(snapshot, this.owner.id))
        this.fail(this.owner, "invalid", "terminal");
      else if (["error", "stopped"].includes(snapshot.phase))
        this.fail(this.owner, terminalFailure(snapshot), "terminal");
    }
  }
  private usable() {
    try {
      return (
        this.providerLive &&
        !!this.stream &&
        this.stream.getAudioTracks().some(t => t.readyState === "live")
      );
    } catch {
      return false;
    }
  }
  private fail(
    owner: Owner,
    failure: Failure,
    source?: "verification" | "terminal"
  ) {
    if (failure === "auth" && this.active && this.owner === owner) {
      this.stop();
      this.options.onFatal(AUTH_MESSAGE);
      return;
    }
    if (!this.current(owner)) return;
    if (this.recovering) {
      owner.failure = failure;
      // A recovery capture/protocol/operator failure is terminal, not another attempt.
      if (failure !== "recoverable") {
        this.stop();
        this.options.onFatal(
          "Translation stopped because Discord audio capture or operator playback ended."
        );
      }
      return;
    }
    if (!this.enabled || !this.usable() || failure !== "recoverable") {
      const initial = !this.providerLive;
      this.stop();
      this.options.onFatal(
        initial && !source
          ? "Discord broadcast could not start. Start the existing bot, wait for Connected with an empty queue, and try again."
          : source === "verification"
            ? "Could not verify Discord relay status. Translation stopped safely; check the connection and start a new trial explicitly."
            : source === "terminal"
              ? "Discord broadcast ended. Check the existing bot and start a new trial explicitly."
              : "Discord audio relay failed. Translation was stopped; nothing will replay automatically."
      );
      return;
    }
    // Invalidate callbacks before releasing the old graph; it discards all queued PCM.
    this.recovering = true;
    this.polling?.abort();
    this.polling = null;
    owner.retired = true;
    owner.relay.stop();
    const generation = ++this.generation;
    const cancel = (this.cancel = new AbortController());
    void this.recover(generation, cancel);
  }
  private async wait<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    ms: number,
    signal: AbortSignal
  ): Promise<T> {
    const read = new AbortController();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (error?: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        read.abort();
        if (error) reject(error);
        else resolve(value as T);
      };
      const abort = () => done(new Error("Cancelled"));
      const timer = setTimeout(() => done(new Error("Read timed out")), ms);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        operation(read.signal).then(
          value => done(undefined, value),
          error => done(error)
        );
      } catch (error) {
        done(error);
      }
    });
  }
  private delay(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        reject(new Error("Cancelled"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  private async recover(generation: number, cancel: AbortController) {
    const started = Date.now();
    let accounted = false;
    const settleElapsed = () => {
      if (accounted || this.generation !== generation) return;
      accounted = true;
      this.remainingMs = Math.max(0, this.remainingMs - (Date.now() - started));
    };
    const deadline = setTimeout(() => {
      if (this.generation === generation) this.exhaust();
    }, this.remainingMs);
    const current = () =>
      this.active &&
      this.recovering &&
      this.generation === generation &&
      !cancel.signal.aborted;
    try {
      while (current() && this.attempts < BACKOFF.length) {
        this.attempts += 1;
        this.publish("backoff");
        if (!current()) return;
        await this.delay(BACKOFF[this.attempts - 1], cancel.signal);
        if (!current()) return;
        this.publish("waiting");
        if (!current()) return;
        while (current()) {
          let ready: BotReadiness | undefined;
          try {
            ready = await this.wait(
              signal => this.options.botStatus(signal),
              3_000,
              cancel.signal
            );
          } catch (error) {
            if (!current()) return;
            if (discordAuthLost(error)) {
              this.fail(this.owner, "auth");
              return;
            }
          }
          if (!current()) return;
          if (
            ready &&
            ["paused", "stopped", "disabled"].includes(ready.state)
          ) {
            this.stop();
            this.options.onFatal(
              "Translation stopped because the Discord bot was stopped or paused by the operator."
            );
            return;
          }
          if (
            ready?.state === "connected" &&
            ready.connectionDiagnostics?.voiceState === "ready" &&
            ready.queueDepth === 0 &&
            ready.currentText === null
          )
            break;
          await this.delay(1_000, cancel.signal);
        }
        if (!current()) return;
        if (!this.usable()) {
          this.stop();
          this.options.onFatal(
            "Translation stopped because returned OpenAI audio was unavailable."
          );
          return;
        }
        // New relay means new UUID, sequence zero and a completely new worklet graph.
        this.owner = this.makeOwner();
        const owner = this.owner;
        this.publish("starting");
        if (!current()) return;
        try {
          await owner.relay.start();
          if (!current() || !this.current(owner)) {
            owner.relay.stop();
            return;
          }
          await owner.relay.attach(this.stream!);
          if (!current() || !this.current(owner)) {
            owner.relay.stop();
            return;
          }
          if (owner.failure) {
            owner.relay.stop();
            continue;
          }
          // A resumed callback may synchronously begin another recovery.
          // Settle this generation first so it inherits only the unused budget.
          settleElapsed();
          this.recovering = false;
          this.publish("resumed");
          if (this.current(owner)) this.poll(owner);
          return;
        } catch {
          owner.retired = true;
          owner.relay.stop();
          if (!current()) return;
          if (owner.failure && owner.failure !== "recoverable") return;
        }
      }
      if (current()) this.exhaust();
    } catch {
      /* Stop/deadline cancels timers, reads and pending relay starts. */
    } finally {
      clearTimeout(deadline);
      settleElapsed();
      if (this.cancel === cancel) this.cancel = null;
    }
  }
  private poll(owner: Owner) {
    if (!this.options.relayStatus || !this.current(owner)) return;
    this.polling?.abort();
    const cancel = (this.polling = new AbortController());
    const current = () =>
      this.current(owner) && !this.recovering && !cancel.signal.aborted;
    void (async () => {
      try {
        while (current()) {
          await this.delay(1_000, cancel.signal);
          if (!current()) return;
          try {
            const next = await this.wait(
              signal => this.options.relayStatus!(signal),
              3_000,
              cancel.signal
            );
            if (current()) this.observe(next);
          } catch (error) {
            if (current()) this.observe(undefined, error);
          }
        }
      } catch {
        /* Cancellation consumes late reads without affecting a new lease. */
      } finally {
        if (this.polling === cancel) this.polling = null;
      }
    })();
  }
  private exhaust() {
    this.polling?.abort();
    this.polling = null;
    this.disabled = true;
    this.recovering = false;
    this.generation += 1;
    this.cancel?.abort();
    this.owner.relay.stop();
    this.publish("disabled");
  }
  stop() {
    const wasActive = this.active;
    this.polling?.abort();
    this.polling = null;
    this.active = false;
    this.recovering = false;
    this.providerLive = false;
    this.stream = null;
    this.generation += 1;
    this.cancel?.abort();
    this.cancel = null;
    this.owner.retired = true;
    this.owner.relay.stop();
    if (wasActive) this.publish("stopped");
  }
  dispose() {
    this.stop();
    this.disposed = true;
    this.owner.relay.dispose();
  }
}
