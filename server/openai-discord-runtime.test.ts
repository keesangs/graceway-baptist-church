import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { AudioResource } from "@discordjs/voice";
import { RELAY_BATCH_MS, RELAY_MAX_BATCHES, RELAY_MAX_SECONDS, RELAY_PCM_BYTES } from "../shared/openaiDiscordRelay";
import { TRANSLATION_DURATION_LABEL } from "../shared/openaiTranslationPolicy";

const state = vi.hoisted(() => ({
  clients: [] as any[], connections: [] as any[], players: [] as any[],
  spoken: [] as string[], synthesisHold: undefined as Promise<void> | undefined,
  syntheticEncoder: false,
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
      return state.syntheticEncoder ? new SyntheticEncoder(options) : new actual.OpenaiDiscordAudio(options);
    }
  } };
});
vi.mock("./discordChannelPreferences", () => ({ readChannelPreferences: vi.fn().mockResolvedValue(null), saveChannelPreferences: vi.fn() }));
vi.mock("discord.js", async () => {
  const { EventEmitter } = await import("node:events");
  class Client extends EventEmitter {
    user = { id: "bot", tag: "Synthetic bot" };
    guilds = { fetch: async () => ({ id: "guild", voiceAdapterCreator: {}, channels: { fetch: async (id: string) => ({ id, isTextBased: () => true, isVoiceBased: () => true, permissionsFor: () => ({ has: () => true }) }) }, members: { fetch: async () => ({ id: "bot" }) } }) };
    constructor() { super(); state.clients.push(this); }
    login = vi.fn(async () => "synthetic-token");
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
      const connection = Object.assign(new EventEmitter(), { state: { status: "ready" }, ping: {}, subscribe: vi.fn(), destroy: vi.fn(), rejoin: vi.fn(() => true) });
      state.connections.push(connection); return connection;
    },
    entersState: async (target: unknown) => target,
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
  state.syntheticEncoder = false;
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

  it.each(["pause", "stop", "disconnect", "client-error", "player-error", "player-pause", "idle", "reset"])("terminates promptly on %s without reconnect/replay", async reason => {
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
      expect(bot.getDiscordBotStatus().state).toBe("error");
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
