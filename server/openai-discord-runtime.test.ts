import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { AudioResource } from "@discordjs/voice";
import { RELAY_BATCH_MS, RELAY_MAX_BATCHES, RELAY_MAX_SECONDS, RELAY_PCM_BYTES } from "../shared/openaiDiscordRelay";
import { TRANSLATION_DURATION_LABEL } from "../shared/openaiTranslationPolicy";

const state = vi.hoisted(() => ({
  clients: [] as any[], connections: [] as any[], players: [] as any[],
  spoken: [] as string[], synthesisHold: undefined as Promise<void> | undefined,
  syntheticEncoder: false,
  encoders: [] as any[],
  enter: undefined as ((target: any, status: string, timeoutOrSignal: number | AbortSignal) => Promise<any>) | undefined,
  initialVoiceStatus: "ready",
  loginFailure: undefined as Error | undefined,
  permissionAllowed: true,
}));
vi.mock("./openaiDiscordAudio", async importOriginal => {
  const actual = await importOriginal<typeof import("./openaiDiscordAudio")>();
  type Options = ConstructorParameters<typeof actual.OpenaiDiscordAudio>[0];
  // Duration/sequence regressions do not need 18,000 real Opus worker jobs.
  // Existing lifecycle/retirement tests below still use the actual encoder.
  class SyntheticEncoder {
    ready = Promise.resolve();
    resource: AudioResource | undefined;
    bufferedMs = 0;
    silenceFrames = 0;
    private batches = 0;
    constructor(private options: Options) {}
    async append() {
      this.batches += 1;
      if (this.batches === 2) {
        const resource = { ended: false, playStream: { destroy: () => { resource.ended = true; } } };
        this.resource = resource as unknown as AudioResource;
        this.options.onPlayable(this.resource);
      }
    }
    async close() { this.resource?.playStream.destroy(); }
  }
  return { OpenaiDiscordAudio: class {
    constructor(options: Options) {
      const encoder = state.syntheticEncoder ? new SyntheticEncoder(options) : new actual.OpenaiDiscordAudio(options);
      state.encoders.push(encoder);
      return encoder;
    }
  } };
});
vi.mock("./discordChannelPreferences", () => ({ readChannelPreferences: vi.fn().mockResolvedValue(null), saveChannelPreferences: vi.fn() }));
vi.mock("discord.js", async () => {
  const { EventEmitter } = await import("node:events");
  class Client extends EventEmitter {
    user = { id: "bot", tag: "Synthetic bot" };
    guilds = { fetch: async () => ({ id: "guild", voiceAdapterCreator: {}, channels: { fetch: async (id: string) => ({ id, isTextBased: () => true, isVoiceBased: () => true, permissionsFor: () => ({ has: () => state.permissionAllowed }) }) }, members: { fetch: async () => ({ id: "bot" }) } }) };
    constructor() { super(); state.clients.push(this); }
    login = vi.fn(async () => { if (state.loginFailure) throw state.loginFailure; return "synthetic-token"; });
    isReady = () => true;
    destroy = vi.fn(async () => undefined);
  }
  return { Client, Events: { ClientReady: "clientReady" }, GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildVoiceStates: 8 }, PermissionFlagsBits: { ViewChannel: 1n, Connect: 2n, Speak: 4n } };
});
vi.mock("@discordjs/voice", async importOriginal => {
  const actual = await importOriginal<typeof import("@discordjs/voice")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    createAudioPlayer: () => {
      const player = Object.assign(new EventEmitter(), {
        state: { status: "idle" } as { status: string; resource?: AudioResource },
        play: vi.fn(function(this: any, resource: AudioResource) {
          const old = this.state; this.state = { status: "playing", resource }; this.emit("stateChange", old, this.state);
        }),
        stop: vi.fn(function(this: any) {
          const old = this.state; old.resource?.playStream?.destroy(); this.state = { status: "idle" }; this.emit("stateChange", old, this.state); return true;
        }),
      });
      state.players.push(player); return player;
    },
    joinVoiceChannel: () => {
      const connection = Object.assign(new EventEmitter(), { state: { status: state.initialVoiceStatus }, ping: {}, subscribe: vi.fn(), destroy: vi.fn(), rejoin: vi.fn(() => true) });
      state.connections.push(connection); return connection;
    },
    entersState: vi.fn(async (target: any, status: string, timeoutOrSignal: number | AbortSignal) => state.enter ? state.enter(target, status, timeoutOrSignal) : target),
  };
});
vi.mock("./discordTts", () => ({
  getDiscordTtsStatus: () => ({ settings: { speaker: "Dennis", speed: 0.75, temperature: 1.1 } }),
  synthesizeDiscordText: async (text: string) => { state.spoken.push(text); if (state.synthesisHold) await state.synthesisHold; return { engine: "deepinfra-inworld", latencyMs: 10, audio: Buffer.alloc(3840), format: "pcm" }; },
  convertAudioForDiscord: async (audio: Buffer) => audio,
}));
vi.mock("./discordAudio", () => ({ encodeDiscordOpus: async () => ({}), createBufferedOpusResource: () => ({ resource: {}, diagnostics: { wallPlaybackMs: 0, connectionInterruptions: 0 } }) }));

let bot: typeof import("./discordBot");
const pcm = () => Buffer.alloc(RELAY_PCM_BYTES);
async function startRelay(owner = 1) {
  const id = randomUUID();
  expect((await bot.beginOpenaiDiscordRelay(owner, id)).phase).toBe("buffering");
  return id;
}
async function retirement() {
  await vi.waitFor(() => {
    // Manual admission succeeds only once the worker retirement barrier clears.
    const player = state.players[0];
    const original = bot.getDiscordBotStatus().state;
    expect(player.state.status).toBe("idle");
    expect(original).not.toBe("starting");
  });
  // This only waits on already-owned work, not an external connection.
  await new Promise(resolve => setTimeout(resolve, 50));
}
beforeEach(async () => {
  vi.resetModules(); state.clients.length = 0; state.connections.length = 0; state.players.length = 0; state.spoken.length = 0; state.synthesisHold = undefined;
  state.syntheticEncoder = false; state.encoders.length = 0; state.enter = undefined;
  state.initialVoiceStatus = "ready"; state.loginFailure = undefined; state.permissionAllowed = true;
  const preferences = await import("./discordChannelPreferences");
  vi.mocked(preferences.readChannelPreferences).mockResolvedValue(null);
  vi.stubEnv("DISCORD_BOT_TOKEN", "synthetic-token"); vi.stubEnv("DISCORD_TTS_BOT_ENABLED", "true");
  bot = await import("./discordBot");
});
afterEach(async () => { await bot.stopDiscordTtsBot(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("OpenAI Discord relay runtime", () => {
  it("requires already connected, actual Ready and idle runtime; never starts a client", async () => {
    await expect(bot.beginOpenaiDiscordRelay(1, randomUUID())).rejects.toThrow(/Connected/);
    expect(state.clients[0].login).not.toHaveBeenCalled();
    await bot.startDiscordTtsBot(); state.connections[0].state.status = "connecting";
    await expect(bot.beginOpenaiDiscordRelay(1, randomUUID())).rejects.toThrow(/Ready/);
    state.connections[0].state.status = "ready";
    let release!: () => void;
    state.synthesisHold = new Promise(resolve => { release = resolve; });
    bot.queueDiscordTranscriptParagraph({ id: "paragraph", transcriptId: 1, paragraphIndex: 0, text: "Preserve the full paragraph." }, vi.fn());
    expect(state.players[0].state.status).toBe("idle");
    await expect(bot.beginOpenaiDiscordRelay(1, randomUUID())).rejects.toThrow(/idle/);
    release(); await vi.waitFor(() => expect(bot.getDiscordParagraphBatch("paragraph")?.status).toBe("completed"));
  });

  it("is idempotent for same-owner Begin and reserves only one continuous resource", async () => {
    await bot.startDiscordTtsBot(); const id = randomUUID();
    const first = bot.beginOpenaiDiscordRelay(1, id);
    const repeat = bot.beginOpenaiDiscordRelay(1, id);
    expect(await first).toEqual(await repeat);
    await expect(bot.beginOpenaiDiscordRelay(2, randomUUID())).rejects.toThrow(/reserved/);
    await bot.appendOpenaiDiscordRelay(1, id, 0, pcm());
    expect(state.players[0].play).not.toHaveBeenCalled();
    const result = await bot.appendOpenaiDiscordRelay(1, id, 1, pcm());
    expect(result).toMatchObject({ sessionId: id, phase: "streaming", receivedBatches: 2, bufferedMs: 400 });
    expect(state.players[0].play).toHaveBeenCalledTimes(1);
    expect((await bot.beginOpenaiDiscordRelay(1, id)).phase).toBe("streaming");
    state.players[0].state.resource.read();
    await bot.appendOpenaiDiscordRelay(1, id, 2, pcm());
    expect(state.players[0].play).toHaveBeenCalledTimes(1);
    expect(bot.getDiscordBotStatus().history).toEqual([]);
    expect(bot.getDiscordBotStatus().settings.speed).toBe(0.75);
  });

  it("enforces ownership and never returns another operator's id", async () => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    expect(bot.getOpenaiDiscordRelayStatus(2).sessionId).toBeNull();
    await expect(bot.appendOpenaiDiscordRelay(2, id, 0, pcm())).rejects.toThrow(/owned/);
    expect(() => bot.stopOpenaiDiscordRelay(2, id)).toThrow(/owned/);
    expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("buffering");
    const unrelated = randomUUID();
    expect(bot.stopOpenaiDiscordRelay(2, unrelated).sessionId).toBe(unrelated);
    expect(bot.getOpenaiDiscordRelayStatus(1).sessionId).toBe(id);
    expect(() => bot.getOpenaiDiscordRelayStatus(0)).toThrow(/Invalid/);
    await expect(bot.beginOpenaiDiscordRelay(1, "raw secret text")).rejects.toThrow(/Invalid/);
  });

  it("Stop before delayed Begin tombstones that UUID, including during another active session", async () => {
    const id = randomUUID();
    expect(bot.stopOpenaiDiscordRelay(1, id)).toMatchObject({ phase: "stopped", sessionId: id });
    await bot.startDiscordTtsBot();
    await expect(bot.beginOpenaiDiscordRelay(1, id)).rejects.toThrow(/already stopped/);
    const active = await startRelay(); const late = randomUUID();
    expect(bot.stopOpenaiDiscordRelay(1, late).sessionId).toBe(late);
    expect(bot.getOpenaiDiscordRelayStatus(1).sessionId).toBe(active);
    bot.stopOpenaiDiscordRelay(1, active); await retirement();
    await expect(bot.beginOpenaiDiscordRelay(1, late)).rejects.toThrow(/already stopped/);
    await startRelay();
  });

  it("rejects manual/test/smoke/retry/start and discards live text without delayed replay", async () => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    expect(() => bot.queueDiscordTranscriptParagraph({ id: "paragraph", transcriptId: 1, paragraphIndex: 0, text: "No mixing." }, vi.fn())).toThrow(/relay/);
    expect(() => bot.queueDiscordTtsTest("No mixing.")).toThrow(/relay/);
    await expect(bot.enqueueDiscordTtsSmokeMessages(["No mixing."])).rejects.toThrow(/relay/);
    await expect(bot.retryLastDiscordTtsMessage()).rejects.toThrow(/relay/);
    await expect(bot.startDiscordTtsBot()).rejects.toThrow(/relay/);
    const status = bot.getDiscordBotStatus();
    state.clients[0].emit("messageCreate", { guildId: status.guildId, channelId: status.textChannelId, author: { bot: false, id: status.allowedUserId }, content: "Do not retain this message." });
    expect(bot.getDiscordBotStatus().queueDepth).toBe(0);
    expect(state.spoken).toEqual([]);
    bot.stopOpenaiDiscordRelay(1, id); await retirement();
    expect(state.spoken).toEqual([]);
    expect(bot.getDiscordBotStatus().history).toEqual([]);
  });

  it("atomically reserves sequence before awaiting worker and fails closed on duplicate/gap/size", async () => {
    await bot.startDiscordTtsBot(); let id = await startRelay();
    const first = bot.appendOpenaiDiscordRelay(1, id, 0, pcm());
    const rejected = expect(first).rejects.toThrow(/not delivered|stopped/);
    await expect(bot.appendOpenaiDiscordRelay(1, id, 0, pcm())).rejects.toThrow(/sequence/);
    await rejected; expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("error");
    await retirement(); id = await startRelay();
    await expect(bot.appendOpenaiDiscordRelay(1, id, 1, pcm())).rejects.toThrow(/sequence/);
    await retirement(); id = await startRelay();
    await expect(bot.appendOpenaiDiscordRelay(1, id, 0, Buffer.alloc(1))).rejects.toThrow(/size/);
    await expect(bot.appendOpenaiDiscordRelay(1, id, 0, pcm())).rejects.toThrow(/accepting|owned/);
  });

  it("Stop during encoder Begin/append rejects pending work and holds lease through worker exit", async () => {
    await bot.startDiscordTtsBot(); const beginningId = randomUUID();
    const beginning = bot.beginOpenaiDiscordRelay(1, beginningId);
    bot.stopOpenaiDiscordRelay(1, beginningId);
    expect((await beginning).phase).toBe("stopped");
    await retirement(); const id = await startRelay();
    const pending = bot.appendOpenaiDiscordRelay(1, id, 0, pcm());
    const rejection = expect(pending).rejects.toThrow(/not delivered|stopped/);
    bot.stopOpenaiDiscordRelay(1, id);
    const stoppedRepeat = bot.beginOpenaiDiscordRelay(1, id);
    await expect(bot.beginOpenaiDiscordRelay(2, randomUUID())).rejects.toThrow(/reserved/);
    expect((await stoppedRepeat).phase).toBe("stopped");
    await rejection;
    await retirement(); const next = await startRelay(2);
    expect(bot.getOpenaiDiscordRelayStatus(1).sessionId).toBe(id);
    expect(bot.getOpenaiDiscordRelayStatus(2).sessionId).toBe(next);
    expect(state.players[0].play).not.toHaveBeenCalled();
  });

  it("Reset rejects an in-flight append and cannot revive it after explicit bot retirement", async () => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    const pending = bot.appendOpenaiDiscordRelay(1, id, 0, pcm());
    const rejection = expect(pending).rejects.toThrow(/not delivered|stopped/);
    bot.resetDiscordBotForTests();
    await rejection;
    await bot.stopDiscordTtsBot();
    await bot.startDiscordTtsBot();
    await expect(bot.beginOpenaiDiscordRelay(1, id)).rejects.toThrow(/already stopped/);
    expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("stopped");
    const next = await startRelay(2);
    expect(bot.getOpenaiDiscordRelayStatus(2).sessionId).toBe(next);
    expect(state.players[0].play).not.toHaveBeenCalled();
  });

  it("ignores old resource error/state callbacks after lease retirement and new playback", async () => {
    await bot.startDiscordTtsBot(); const first = await startRelay();
    await bot.appendOpenaiDiscordRelay(1, first, 0, pcm());
    await bot.appendOpenaiDiscordRelay(1, first, 1, pcm());
    const player = state.players[0]; const oldResource = player.state.resource;
    bot.stopOpenaiDiscordRelay(1, first); await retirement();
    const second = await startRelay(2);
    await bot.appendOpenaiDiscordRelay(2, second, 0, pcm());
    await bot.appendOpenaiDiscordRelay(2, second, 1, pcm());
    const newResource = player.state.resource;
    const stops = player.stop.mock.calls.length;
    player.emit("error", { resource: oldResource, message: "SECRET OLD RESOURCE" });
    player.emit("stateChange", { status: "playing", resource: oldResource }, { status: "idle" });
    expect(player.stop.mock.calls.length).toBe(stops);
    expect(player.state.resource).toBe(newResource);
    expect(bot.getOpenaiDiscordRelayStatus(2)).toMatchObject({ sessionId: second, phase: "streaming" });
    expect(bot.getDiscordBotStatus().lastError).toBeNull();
  });

  it.each(["pause", "stop", "disconnect", "client-error", "player-error", "player-pause", "idle", "reset"])("terminates old audio promptly on %s without replay", async reason => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    await bot.appendOpenaiDiscordRelay(1, id, 0, pcm()); await bot.appendOpenaiDiscordRelay(1, id, 1, pcm());
    const resource = state.players[0].state.resource;
    if (reason === "pause") bot.pauseDiscordTtsBot();
    if (reason === "stop") await bot.stopDiscordTtsBot();
    if (reason === "reset") bot.resetDiscordBotForTests();
    if (reason === "disconnect") {
      const connection = state.connections[0]; const old = connection.state;
      connection.state = { status: "disconnected" }; connection.emit("stateChange", old, connection.state);
    }
    if (reason === "client-error") state.clients[0].emit("error", new Error("SECRET RAW ERROR"));
    if (reason === "player-error") state.players[0].emit("error", { resource, message: "SECRET RAW ERROR" });
    if (reason === "player-pause") {
      const player = state.players[0]; const old = player.state;
      player.state = { status: "paused", resource }; player.emit("stateChange", old, player.state);
    }
    if (reason === "idle") state.players[0].stop(true);
    expect(["stopped", "error"]).toContain(bot.getOpenaiDiscordRelayStatus(1).phase);
    expect(resource.ended).toBe(true);
    expect(bot.getOpenaiDiscordRelayStatus(1).message).not.toContain("SECRET");
    expect(bot.getDiscordBotStatus().lastError ?? "").not.toContain("SECRET");
    expect(state.connections[0].rejoin).not.toHaveBeenCalled();
    await expect(bot.appendOpenaiDiscordRelay(1, id, 2, pcm())).rejects.toThrow();
    await retirement();
    if (reason === "disconnect") {
      state.connections[0].state = { status: "ready" }; state.connections[0].emit("stateChange", { status: "disconnected" }, state.connections[0].state);
      expect(bot.getDiscordBotStatus().state).toBe("connected");
      expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("error");
      expect(state.connections[0].rejoin).not.toHaveBeenCalled();
    }
  });

  it("keeps the 25s initial grace and 3s after-first-batch ingress watchdog", async () => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 24_800);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("buffering");
    clock.mockReturnValue(now + 25_001);
    await vi.waitFor(() => expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("error"));
    clock.mockRestore(); await retirement(); const ingress = await startRelay();
    await bot.appendOpenaiDiscordRelay(1, ingress, 0, pcm());
    now = Date.now();
    const idleClock = vi.spyOn(Date, "now").mockReturnValue(now + 3_100);
    await vi.waitFor(() => expect(bot.getOpenaiDiscordRelayStatus(1).message).toContain("ingress"));
    idleClock.mockRestore();
  });

  it("streams beyond two minutes and sequence 599, then stops exactly at the independent 60-minute cap with recent ingress", async () => {
    state.syntheticEncoder = true;
    vi.useFakeTimers();
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await bot.startDiscordTtsBot(); const id = await startRelay();
    const payload = pcm();
    const oldPilotBatches = (120 * 1_000) / RELAY_BATCH_MS;
    for (let sequence = 0; sequence <= oldPilotBatches; sequence += 1) {
      clock.mockReturnValue(start + sequence * RELAY_BATCH_MS);
      await bot.appendOpenaiDiscordRelay(1, id, sequence, payload);
      await vi.advanceTimersByTimeAsync(RELAY_BATCH_MS);
    }
    expect(bot.getOpenaiDiscordRelayStatus(1)).toMatchObject({ phase: "streaming", receivedBatches: oldPilotBatches + 1 });
    expect(state.players[0].play).toHaveBeenCalledTimes(1);

    // Refresh ingress just before the hour instead of encoding an hour of PCM.
    // The duration cap must fire while ingress is still younger than 3 seconds.
    clock.mockReturnValue(start + RELAY_MAX_SECONDS * 1_000 - 100);
    await bot.appendOpenaiDiscordRelay(1, id, oldPilotBatches + 1, payload);
    await vi.advanceTimersByTimeAsync(100);
    expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("streaming");
    clock.mockReturnValue(start + RELAY_MAX_SECONDS * 1_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(bot.getOpenaiDiscordRelayStatus(1)).toMatchObject({
      sessionId: id, phase: "stopped", message: `Discord relay reached its ${TRANSLATION_DURATION_LABEL} limit.`,
    });
    await expect(bot.appendOpenaiDiscordRelay(1, id, oldPilotBatches + 2, payload)).rejects.toThrow();
    expect(state.players[0].play).toHaveBeenCalledTimes(1);
    expect(state.connections[0].rejoin).not.toHaveBeenCalled();
  });

  it("rejects append at the exact duration cap even before its watchdog interval executes", async () => {
    state.syntheticEncoder = true;
    vi.useFakeTimers();
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await bot.startDiscordTtsBot(); const id = await startRelay();
    clock.mockReturnValue(start + RELAY_MAX_SECONDS * 1_000 - 1);
    await bot.appendOpenaiDiscordRelay(1, id, 0, pcm());
    clock.mockReturnValue(start + RELAY_MAX_SECONDS * 1_000);
    await expect(bot.appendOpenaiDiscordRelay(1, id, 1, pcm())).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("error");
    expect(RELAY_MAX_BATCHES * RELAY_BATCH_MS).toBe(RELAY_MAX_SECONDS * 1_000);
  });

  it("rejects instant bulk upload past 1.2s credit and validates bounded tombstones", async () => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now);
    for (let index = 0; index < 6; index++) await bot.appendOpenaiDiscordRelay(1, id, index, pcm());
    await expect(bot.appendOpenaiDiscordRelay(1, id, 6, pcm())).rejects.toThrow(/rate/);
    vi.restoreAllMocks(); await retirement();
    const ids = Array.from({ length: 70 }, () => randomUUID());
    ids.forEach(stopped => bot.stopOpenaiDiscordRelay(1, stopped));
    await expect(bot.beginOpenaiDiscordRelay(1, ids.at(-1)!)).rejects.toThrow(/already stopped/);
    // Older tombstones are deliberately bounded; recent Stop protection remains.
    expect((await bot.beginOpenaiDiscordRelay(1, ids[0])).phase).toBe("buffering");
  });
});

function voiceState(connection: any, status: string, extra = {}) {
  const old = connection.state;
  connection.state = { status, ...extra };
  connection.emit("stateChange", old, connection.state);
}

function holdRecovery() {
  const waits: Array<{ resolve: () => void; reject: (error: Error) => void; signal: AbortSignal }> = [];
  state.enter = vi.fn((target, _status, timeoutOrSignal) => new Promise((resolve, reject) => {
    const signal = timeoutOrSignal as AbortSignal;
    waits.push({ resolve: () => resolve(target), reject, signal });
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  return waits;
}

async function microtasks() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("Discord singleton voice recovery after relay failure", () => {
  it.each(["disconnect", "voice-error", "client-error"])("retires real old PCM/worker on %s, restores Ready, and accepts only a fresh lease/sequence", async reason => {
    await bot.startDiscordTtsBot(); const id = await startRelay();
    await bot.appendOpenaiDiscordRelay(1, id, 0, pcm());
    await bot.appendOpenaiDiscordRelay(1, id, 1, pcm());
    const player = state.players[0]; const oldResource = player.state.resource;
    const encoder = state.encoders[0];
    const status = bot.getDiscordBotStatus();
    state.clients[0].emit("messageCreate", { guildId: status.guildId, channelId: status.textChannelId, author: { bot: false, id: status.allowedUserId }, content: "Never replay this relay-time text." });
    expect(() => bot.queueDiscordTtsTest("Never replay this failed admission.")).toThrow(/relay/);
    expect(() => bot.queueDiscordTranscriptParagraph({ id: "blocked", transcriptId: 1, paragraphIndex: 0, text: "Never replay this paragraph." }, vi.fn())).toThrow(/relay/);
    expect(encoder.bufferedMs).toBe(400);
    vi.useFakeTimers(); const waits = holdRecovery();
    const pending = bot.appendOpenaiDiscordRelay(1, id, 2, pcm());
    const rejected = expect(pending).rejects.toThrow(/not delivered|stopped/);
    const connection = state.connections[0];
    if (reason === "disconnect") voiceState(connection, "disconnected");
    if (reason === "voice-error") connection.emit("error", new Error("SECRET TOKEN RAW STATE"));
    if (reason === "client-error") state.clients[0].emit("error", new Error("SECRET TOKEN RAW STATE"));
    expect(bot.getDiscordBotStatus().state).toBe("reconnecting");
    expect(bot.getOpenaiDiscordRelayStatus(1)).toMatchObject({ phase: "error", bufferedMs: 0 });
    expect(encoder.bufferedMs).toBe(0);
    expect(encoder.closed).toBe(true);
    expect(encoder.pending.size).toBe(0);
    expect(encoder.packets).toEqual([]);
    expect(oldResource.ended).toBe(true);
    expect(oldResource.read()).toBeNull();
    expect(player.state.status).toBe("idle");
    await expect(bot.beginOpenaiDiscordRelay(2, randomUUID())).rejects.toThrow(/reserved/);
    await rejected;
    await encoder.close(); await microtasks();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(waits).toHaveLength(1);
    voiceState(connection, "ready");
    await microtasks();
    expect(waits[0].signal.aborted).toBe(true);
    expect(bot.getDiscordBotStatus()).toMatchObject({ state: "connected", lastError: null, lastErrorCode: null });
    expect(bot.getOpenaiDiscordRelayStatus(1).phase).toBe("error");
    await expect(bot.beginOpenaiDiscordRelay(1, id)).rejects.toThrow(/already stopped/);
    await expect(bot.appendOpenaiDiscordRelay(1, id, 3, pcm())).rejects.toThrow();
    state.syntheticEncoder = true;
    const fresh = await startRelay(2);
    expect((await bot.appendOpenaiDiscordRelay(2, fresh, 0, pcm())).receivedBatches).toBe(1);
    await bot.appendOpenaiDiscordRelay(2, fresh, 1, pcm());
    expect(player.state.resource).not.toBe(oldResource);
    expect(player.play).toHaveBeenCalledTimes(2);
    expect(state.clients).toHaveLength(1);
    expect(state.players).toHaveLength(1);
    expect(state.connections).toHaveLength(1);
    expect(connection.subscribe).toHaveBeenCalledTimes(1);
    expect(state.spoken).toEqual([]);
    expect(bot.getDiscordBotStatus().history).toEqual([]);
  });

  it("a successful wait restores an already-Ready singleton even without a new stateChange", async () => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0];
    connection.emit("error", new Error("SECRET NETWORK ERROR"));
    expect(bot.getDiscordBotStatus().state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(bot.getDiscordBotStatus()).toMatchObject({ state: "connected", lastError: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
  });

  it("does not rejoin or resume a bot already paused before disconnect/error/Ready", async () => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0];
    bot.pauseDiscordTtsBot();
    voiceState(connection, "disconnected");
    connection.emit("error", new Error("SECRET"));
    state.clients[0].emit("error", new Error("SECRET"));
    voiceState(connection, "ready");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.rejoin).not.toHaveBeenCalled();
    expect(bot.getDiscordBotStatus().state).toBe("paused");
    expect(state.spoken).toEqual([]);
  });

  it("latches Pause after five failed rejoins so late Ready cannot recover or admit playback", async () => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0];
    connection.rejoin.mockReturnValue(false);
    voiceState(connection, "disconnected");
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) await vi.advanceTimersByTimeAsync(delay);
    expect(connection.rejoin).toHaveBeenCalledTimes(5);
    expect(bot.getDiscordBotStatus().state).toBe("error");

    expect(bot.pauseDiscordTtsBot().state).toBe("paused");
    voiceState(connection, "ready");
    expect(bot.getDiscordBotStatus().state).toBe("paused");
    const status = bot.getDiscordBotStatus();
    state.clients[0].emit("messageCreate", { guildId: status.guildId, channelId: status.textChannelId, author: { bot: false, id: status.allowedUserId }, content: "Do not play after Pause." });
    await expect(bot.beginOpenaiDiscordRelay(1, randomUUID())).rejects.toThrow(/Connected/);
    expect(() => bot.queueDiscordTtsTest("Do not admit manual playback.")).toThrow(/연결/);
    expect(() => bot.queueDiscordTranscriptParagraph({ id: "paused", transcriptId: 1, paragraphIndex: 0, text: "Do not admit this paragraph." }, vi.fn())).toThrow(/Connected/);

    voiceState(connection, "disconnected");
    connection.emit("error", new Error("SECRET LATE FAILURE"));
    state.clients[0].emit("error", new Error("SECRET LATE FAILURE"));
    voiceState(connection, "ready");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(bot.getDiscordBotStatus()).toMatchObject({ state: "paused", queueDepth: 0, history: [] });
    expect(connection.rejoin).toHaveBeenCalledTimes(5);
    expect(state.spoken).toEqual([]);
    expect(state.players[0].play).not.toHaveBeenCalled();
  });

  it.each(["never-started", "stopped", "reset", "disabled", "startup-error"])("Pause preserves an inactive %s runtime", async reason => {
    vi.useFakeTimers();
    if (reason === "disabled") vi.stubEnv("DISCORD_TTS_BOT_ENABLED", "false");
    if (reason === "startup-error") state.loginFailure = new Error("Synthetic login failure");
    if (reason !== "never-started") await bot.startDiscordTtsBot();
    if (reason === "stopped") await bot.stopDiscordTtsBot();
    if (reason === "reset") bot.resetDiscordBotForTests();
    const expected = reason === "disabled" ? "disabled" : reason === "startup-error" ? "error" : "stopped";
    expect(bot.getDiscordBotStatus().state).toBe(expected);
    expect(bot.pauseDiscordTtsBot().state).toBe(expected);
    if (reason === "reset") voiceState(state.connections[0], "ready");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bot.getDiscordBotStatus().state).toBe(expected);
    for (const connection of state.connections) expect(connection.rejoin).not.toHaveBeenCalled();
    expect(state.spoken).toEqual([]);
    expect(state.players[0].play).not.toHaveBeenCalled();
  });

  it("coalesces error/disconnect events during the timer AND asynchronous Ready wait without resetting on intermediate transitions", async () => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0]; const waits = holdRecovery();
    voiceState(connection, "disconnected");
    connection.emit("error", new Error("SECRET"));
    state.clients[0].emit("error", new Error("SECRET"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    voiceState(connection, "connecting");
    voiceState(connection, "signalling");
    voiceState(connection, "disconnected");
    connection.emit("error", new Error("SECRET"));
    state.clients[0].emit("error", new Error("SECRET"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(bot.getDiscordBotStatus().lastError).toContain("(1/5)");
    waits[0].reject(new Error("SECRET WAIT FAILURE")); await microtasks();
    expect(bot.getDiscordBotStatus().lastError).toContain("(2/5)");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.rejoin).toHaveBeenCalledTimes(2);
    voiceState(connection, "ready"); await microtasks();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(2);
    expect(bot.getDiscordBotStatus().state).toBe("connected");
  });

  it.each(["stop", "reset", "pause"])("%s invalidates a pending wait and cannot restore/replay old audio", async action => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0]; const waits = holdRecovery();
    voiceState(connection, "disconnected");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waits).toHaveLength(1);
    if (action === "stop") await bot.stopDiscordTtsBot();
    if (action === "reset") bot.resetDiscordBotForTests();
    if (action === "pause") bot.pauseDiscordTtsBot();
    expect(waits[0].signal.aborted).toBe(true);
    waits[0].resolve();
    voiceState(connection, "ready");
    connection.emit("error", new Error("SECRET LATE FAILURE"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.rejoin).toHaveBeenCalledTimes(1);
    expect(bot.getDiscordBotStatus().state).toBe(action === "pause" ? "paused" : "stopped");
    expect(state.spoken).toEqual([]);
    expect(state.players[0].play).not.toHaveBeenCalled();
  });

  it("Stop before the recovery timer fires prevents rejoin", async () => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0];
    voiceState(connection, "disconnected");
    await bot.stopDiscordTtsBot();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connection.rejoin).not.toHaveBeenCalled();
    expect(bot.getDiscordBotStatus().state).toBe("stopped");
  });

  it("a retired connection and stale wait cannot change a new generation's recovery", async () => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const oldConnection = state.connections[0]; const waits = holdRecovery();
    voiceState(oldConnection, "disconnected");
    await vi.advanceTimersByTimeAsync(1_000);
    const staleReady = oldConnection.listeners("stateChange")[0];
    const staleError = oldConnection.listeners("error")[0];
    const staleClientError = state.clients[0].listeners("error")[0];
    await bot.stopDiscordTtsBot(); state.enter = undefined;
    await bot.startDiscordTtsBot(); const newConnection = state.connections[1];
    const freshWaits = holdRecovery();
    voiceState(newConnection, "disconnected");
    await vi.advanceTimersByTimeAsync(1_000);
    waits[0].resolve();
    staleReady({ status: "disconnected" }, { status: "ready" });
    staleError(new Error("SECRET OLD CONNECTION"));
    staleClientError(new Error("SECRET OLD CLIENT"));
    await microtasks();
    expect(freshWaits[0].signal.aborted).toBe(false);
    expect(bot.getDiscordBotStatus().state).toBe("reconnecting");
    expect(newConnection.rejoin).toHaveBeenCalledTimes(1);
    voiceState(newConnection, "ready"); await microtasks();
    expect(bot.getDiscordBotStatus().state).toBe("connected");
    expect(state.players).toHaveLength(1);
  });

  it.each(["rejected", "wait-error", "timeout"])("bounds %s recovery to five attempts with 1/2/4/8/16s backoff", async failure => {
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0];
    if (failure === "rejected") connection.rejoin.mockReturnValue(false);
    if (failure === "wait-error") state.enter = vi.fn(async () => { throw new Error("SECRET RAW NETWORK STATE"); });
    if (failure === "timeout") holdRecovery();
    voiceState(connection, "disconnected");
    const delays = [1_000, 2_000, 4_000, 8_000, 16_000];
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connection.rejoin).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.rejoin).toHaveBeenCalledTimes(index + 1);
      voiceState(connection, "connecting");
      voiceState(connection, "disconnected");
      connection.emit("error", new Error("SECRET"));
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(bot.getDiscordBotStatus()).toMatchObject({ state: "error", lastErrorCode: "connection_unavailable" });
    await vi.advanceTimersByTimeAsync(120_000);
    connection.emit("error", new Error("SECRET AFTER EXHAUSTION"));
    expect(connection.rejoin).toHaveBeenCalledTimes(5);
    expect(bot.getDiscordBotStatus().lastError).not.toContain("SECRET");
    voiceState(connection, "ready");
    expect(bot.getDiscordBotStatus().state).toBe("connected");
    voiceState(connection, "disconnected");
    expect(bot.getDiscordBotStatus().lastError).toContain("(1/5)");
  });

  it("keeps voice/network diagnostics and recovery logs free of token/raw networking state", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await bot.startDiscordTtsBot(); vi.useFakeTimers();
    const connection = state.connections[0];
    voiceState(connection, "disconnected", { networking: { state: { code: 3, token: "SECRET TOKEN", encryption: "SECRET RAW STATE" } } });
    connection.emit("error", new Error("SECRET TOKEN RAW STATE"));
    state.clients[0].emit("error", new Error("SECRET TOKEN RAW STATE"));
    expect(JSON.stringify(bot.getDiscordBotStatus())).not.toContain("SECRET");
    expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls])).not.toContain("SECRET");
  });
});

describe("Narrow automatic startup network retry", () => {
  it("retries only the exact voice IP-discovery closure with fresh retired clients, at most three retries", async () => {
    vi.useFakeTimers(); state.initialVoiceStatus = "connecting";
    state.enter = vi.fn(async () => { throw new Error("Cannot perform IP discovery - socket closed"); });
    expect((await bot.startDiscordTtsBot()).state).toBe("starting");
    for (const [index, delay] of [1_500, 3_000, 4_500].entries()) {
      expect(state.clients[index].destroy).toHaveBeenCalledTimes(1);
      expect(state.clients[index].listenerCount("error")).toBe(0);
      expect(state.connections[index].destroy).toHaveBeenCalledTimes(1);
      expect(state.connections[index].rejoin).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(bot.getDiscordBotStatus()).toMatchObject({ state: "error", connectionDiagnostics: { startupRetryAttempts: 3 } });
    expect(state.connections).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.connections).toHaveLength(4);
    expect(state.players).toHaveLength(1);
    expect(state.spoken).toEqual([]);
  });

  it("restores Ready on an automatic fresh-client startup retry and Stop cancels queued retry", async () => {
    vi.useFakeTimers(); state.initialVoiceStatus = "connecting";
    state.enter = async () => { throw new Error("Cannot perform IP discovery - socket closed"); };
    await bot.startDiscordTtsBot(); state.enter = undefined; state.initialVoiceStatus = "ready";
    await vi.advanceTimersByTimeAsync(1_500);
    expect(bot.getDiscordBotStatus()).toMatchObject({ state: "connected", connectionDiagnostics: { startupRetryAttempts: 0 } });
    expect(state.clients[0].destroy).toHaveBeenCalledTimes(1);
    expect(state.connections[1].subscribe).toHaveBeenCalledTimes(1);
    await bot.stopDiscordTtsBot();
    state.initialVoiceStatus = "connecting";
    state.enter = async () => { throw new Error("Cannot perform IP discovery - socket closed"); };
    await bot.startDiscordTtsBot(); await bot.stopDiscordTtsBot();
    const attempts = state.connections.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.connections).toHaveLength(attempts);
    expect(bot.getDiscordBotStatus().state).toBe("stopped");
  });

  it("Pause cancels an automatic startup network retry without resuming the bot", async () => {
    vi.useFakeTimers(); state.initialVoiceStatus = "connecting";
    state.enter = async () => { throw new Error("Cannot perform IP discovery - socket closed"); };
    await bot.startDiscordTtsBot(); bot.pauseDiscordTtsBot();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bot.getDiscordBotStatus().state).toBe("paused");
    expect(state.connections).toHaveLength(1);
    expect(state.spoken).toEqual([]);
  });

  it.each(["ready", "network-failure"])("Pause during initial readiness stays paused after late %s", async outcome => {
    vi.useFakeTimers(); state.initialVoiceStatus = "connecting";
    let complete!: () => void;
    state.enter = target => new Promise((resolve, reject) => {
      complete = () => outcome === "ready" ? resolve(target) : reject(new Error("Cannot perform IP discovery - socket closed"));
    });
    const startup = bot.startDiscordTtsBot(); await microtasks();
    expect(state.connections).toHaveLength(1);
    bot.pauseDiscordTtsBot(); complete();
    expect((await startup).state).toBe("paused");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.connections).toHaveLength(1);
    expect(bot.getDiscordBotStatus().state).toBe("paused");
    expect(state.spoken).toEqual([]);
  });

  it.each(["login", "permissions", "missing-token", "disabled", "other-voice-error"])("does not broaden network retry to %s failures", async failure => {
    vi.useFakeTimers();
    if (failure === "login") state.loginFailure = new Error("Cannot perform IP discovery - socket closed");
    if (failure === "permissions") state.permissionAllowed = false;
    if (failure === "missing-token") vi.stubEnv("DISCORD_BOT_TOKEN", "");
    if (failure === "disabled") vi.stubEnv("DISCORD_TTS_BOT_ENABLED", "false");
    if (failure === "other-voice-error") state.enter = async () => { throw new Error("Other socket closed failure"); };
    const status = await bot.startDiscordTtsBot();
    expect(status.state).toBe(["missing-token", "disabled"].includes(failure) ? "disabled" : "error");
    expect(status.connectionDiagnostics.startupRetryAttempts).toBe(0);
    const attempts = state.connections.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.connections).toHaveLength(attempts);
    expect(state.clients[0].login).toHaveBeenCalledTimes(["missing-token", "disabled"].includes(failure) ? 0 : 1);
  });
});
