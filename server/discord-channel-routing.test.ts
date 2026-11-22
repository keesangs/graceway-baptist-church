import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discordChannelInputSchema, isDiscordSnowflake } from "../shared/discordChannelControls";
const state = vi.hoisted(() => ({ clients: [] as any[], joined: [] as number[], channelIds: [] as string[], failVoice: false,
  saved: null as unknown, readFailure: false, writeFailure: false, hold: null as Promise<void>|null,
  read: vi.fn(), save: vi.fn() }));
vi.mock("./discordChannelPreferences", () => ({
  readChannelPreferences: async () => { state.read(); if(state.readFailure) throw Error("database secret"); return state.saved; },
  saveChannelPreferences: async (value: unknown) => { state.save(value); if(state.hold) await state.hold; if(state.writeFailure) throw Error("database secret"); state.saved = value; }
}));
vi.mock("discord.js", async () => {
  const { EventEmitter } = await import("node:events");
  class TestClient extends EventEmitter {
    ready = false;
    destroyed = false;
    user = { id: "bot-1", tag: "Test bot" };
    index = state.clients.length;
    guilds = { fetch: vi.fn(async () => ({
      id: "guild-1",
      voiceAdapterCreator: this.index,
      channels: { fetch: async (id: string) => ({
        id, isTextBased: () => true, isVoiceBased: () => true,
        permissionsFor: () => ({ has: () => true }),
      }) },
      members: { fetch: async () => ({ id: "bot-1" }) },
    })) };
    constructor() { super(); state.clients.push(this); }
    async login() {
      if (this.destroyed) throw new Error("Destroyed client reused");
      // Deliberately resolve login before the shard-ready event.
      setTimeout(() => { if (!this.destroyed) { this.ready = true; this.emit("clientReady", this); } }, 5);
      return "test-token";
    }
    isReady() { return this.ready && !this.destroyed; }
    async destroy() { this.destroyed = true; this.ready = false; }
  }
  return {
    Client: TestClient, Events: { ClientReady: "clientReady" },
    GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildVoiceStates: 8 },
    PermissionFlagsBits: { ViewChannel: 1n, Connect: 2n, Speak: 4n },
  };
});

vi.mock("@discordjs/voice", async importOriginal => {
  const actual = await importOriginal<typeof import("@discordjs/voice")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    createAudioPlayer: () => Object.assign(new EventEmitter(), { state: { status: "idle" }, stop: vi.fn() }),
    joinVoiceChannel: (argumentsInput: { adapterCreator: number; channelId: string }) => {
      const {adapterCreator} = argumentsInput;
      const client = state.clients[adapterCreator];
      if (!client.ready || client.destroyed) throw new Error("Voice attempted before shard readiness");
      state.joined.push(adapterCreator); state.channelIds.push((argumentsInput as {channelId:string}).channelId);
      return Object.assign(new EventEmitter(), {
        state: { status: "ready" }, ping: {}, subscribe: vi.fn(),
        destroy: vi.fn(), rejoin: () => true,
      });
    },
    entersState: async (target: unknown) => {
      if (state.failVoice) throw new Error("simulated voice failure");
      return target;
    },
  };
});


let runtime: typeof import("./discordBot");
const ids={voiceChannelId:"1558754922277765222",textChannelId:"1558763380708216922"};
beforeEach(async()=>{ vi.resetModules(); state.clients=[];state.joined=[];state.channelIds=[];state.saved=null;state.readFailure=false;state.writeFailure=false;state.hold=null;state.read.mockClear();state.save.mockClear(); vi.stubEnv("DISCORD_BOT_TOKEN","test-token");vi.stubEnv("DISCORD_TTS_BOT_ENABLED","true"); runtime=await import("./discordBot"); });
afterEach(async()=>{ await runtime.stopDiscordTtsBot();vi.unstubAllEnvs(); });
describe("editable Discord routing",()=>{
 it("validates exact string snowflakes with trim, uint64 bounds and no number coercion",()=>{
  expect(discordChannelInputSchema.parse({voiceChannelId:"  "+ids.voiceChannelId+" ",textChannelId:ids.textChannelId})).toEqual(ids);
  for(const value of ["", "channel-name", "https://discord.com/channels/123", "1e18", "15587549222777652.0", "0123456789012345678","18446744073709551616","9".repeat(21)]) expect(isDiscordSnowflake(value)).toBe(false);
  expect(isDiscordSnowflake("18446744073709551615")).toBe(true);
  expect(()=>discordChannelInputSchema.parse({...ids, voiceChannelId:1558754922277765222})).toThrow();
 });
 it("stores only routing IDs, no login/reconnect or voice-settings change",async()=>{
  const before=runtime.getDiscordBotStatus();const result=await runtime.configureDiscordChannels(ids);
  expect(result).toMatchObject({...ids,state:"stopped",channelSettingsEditable:true});
  expect(state.saved).toEqual({guildId:before.guildId,...ids});expect(state.joined).toHaveLength(0);
  expect(result.settings).toEqual(before.settings);expect(result.allowedUserId).toBe(before.allowedUserId);
 });
 it("restores persisted IDs on fresh import before joining the voice channel",async()=>{
  await runtime.configureDiscordChannels(ids);vi.resetModules();runtime=await import("./discordBot");
  const result=await runtime.startDiscordTtsBot();expect(result.state).toBe("connected");expect(state.channelIds).toEqual([ids.voiceChannelId]);
 });
 it("rejects connected, paused and startup changes without touching persistence",async()=>{
  const startup=runtime.startDiscordTtsBot();await expect(runtime.configureDiscordChannels(ids)).rejects.toThrow("Stop bot");
  await startup;await expect(runtime.configureDiscordChannels(ids)).rejects.toThrow("Stop bot");
  runtime.pauseDiscordTtsBot();await expect(runtime.configureDiscordChannels(ids)).rejects.toThrow("Stop bot");expect(state.save).not.toHaveBeenCalled();
  await runtime.stopDiscordTtsBot();await expect(runtime.configureDiscordChannels(ids)).resolves.toMatchObject(ids);
 });
 it("keeps original settings if persistence fails and permits explicit retry",async()=>{
  state.writeFailure=true;const before=runtime.getDiscordBotStatus();await expect(runtime.configureDiscordChannels(ids)).rejects.toThrow("기존 설정");
  expect(runtime.getDiscordBotStatus().voiceChannelId).toBe(before.voiceChannelId);state.writeFailure=false;await runtime.configureDiscordChannels(ids);
 });
 it("blocks duplicate save/start while the atomic write is pending",async()=>{
  let release!:()=>void;state.hold=new Promise<void>(r=>{release=r;});const save=runtime.configureDiscordChannels(ids);
  await expect(runtime.configureDiscordChannels(ids)).rejects.toThrow("Stop bot");await expect(runtime.startDiscordTtsBot()).rejects.toThrow("저장이 끝난");
  expect(state.joined).toHaveLength(0);release();await save;expect(state.save).toHaveBeenCalledTimes(1);
 });
 for(const corrupt of ["db-error","wrong-guild","invalid-id"]){
  it("fails closed without login for "+corrupt+" then can explicitly repair",async()=>{
   if(corrupt==="db-error")state.readFailure=true;
   else state.saved={guildId:corrupt==="wrong-guild"?"1558754920692457600":runtime.getDiscordBotStatus().guildId,...ids, ...(corrupt==="invalid-id"?{voiceChannelId:"bad"}:{})};
   const result=await runtime.startDiscordTtsBot();expect(result.state).toBe("error");expect(result.channelPreferencesError).toContain("읽지 못했습니다");expect(state.joined).toHaveLength(0);
   expect(JSON.stringify(result)).not.toContain("database secret");await runtime.stopDiscordTtsBot();state.readFailure=false;await runtime.configureDiscordChannels(ids);expect(runtime.getDiscordBotStatus().channelPreferencesError).toBeNull();
  });
 }
 it("rejects guest/non-admin API writes and invalid IDs before persistence",async()=>{
  const {appRouter}=await import("./routers");
  for(const role of [null,"user"]){const caller=appRouter.createCaller({user:role?{id:1,role}:null,req:{headers:{}},res:{}} as any);await expect(caller.discordTts.configureChannels(ids)).rejects.toThrow();}
  const caller=appRouter.createCaller({user:{id:1,role:"admin"},req:{headers:{}},res:{}} as any);
  await expect(caller.discordTts.configureChannels({...ids,voiceChannelId:"bad"})).rejects.toThrow();expect(state.save).not.toHaveBeenCalled();
  expect(await caller.discordTts.configureChannels(ids)).toMatchObject(ids);
 });
});
