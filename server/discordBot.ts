import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { OpenaiDiscordAudio } from "./openaiDiscordAudio";
import { RELAY_MAX_BATCHES, RELAY_MAX_SECONDS, RELAY_PCM_BYTES, type RelaySnapshot } from "../shared/openaiDiscordRelay";
import { TRANSLATION_DURATION_LABEL } from "../shared/openaiTranslationPolicy";
import { discordChannelInputSchema, savedDiscordChannelSchema } from "../shared/discordChannelControls";
import { readChannelPreferences, saveChannelPreferences } from "./discordChannelPreferences";
import { prepareTranscriptFeed } from "../shared/discordTranscriptFeed";
import { once } from "node:events";
import { createBufferedOpusResource, encodeDiscordOpus, type PlaybackDiagnostics } from "./discordAudio";
import { summarizeVoiceConnection, voiceTimeoutMessage } from "./discordVoiceDiagnostics";
import { Client, Events, GatewayIntentBits, PermissionFlagsBits } from "discord.js";
import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
  createAudioPlayer,
  entersState,
  joinVoiceChannel,
  type VoiceConnection,
} from "@discordjs/voice";
import { convertAudioForDiscord, getDiscordTtsStatus, synthesizeDiscordText, type DiscordTtsSettings, type TtsEngine } from "./discordTts";

export type DiscordBotRuntimeState = "disabled" | "starting" | "reconnecting" | "connected" | "paused" | "error" | "stopped";

type HistoryItem = {
  id: string;
  text: string;
  engine: TtsEngine | null;
  status: "queued" | "playing" | "completed" | "failed";
  latencyMs: number | null;
  error: string | null;
  errorCode: VoiceFailureCode | null;
  createdAt: string;
  paragraphBatchId?: string;
};

export type VoiceFailureCode =
  | "configuration_invalid"
  | "connection_unavailable"
  | "synthesis_failed"
  | "audio_conversion_failed"
  | "voice_playback_failed"
  | "unknown";

type VoiceFailureStage = "synthesis" | "audio_conversion" | "voice_playback";

type BotStatus = {
  state: DiscordBotRuntimeState;
  botUser: string | null;
  guildId: string;
  textChannelId: string;
  voiceChannelId: string;
  allowedUserId: string;
  channelPreferencesError: string | null;
  channelSettingsEditable: boolean;
  queueDepth: number;
  currentText: string | null;
  lastError: string | null;
  lastErrorCode: VoiceFailureCode | null;
  lastFailed: HistoryItem | null;
  history: HistoryItem[];
  instanceId: string;
  playback: PlaybackDiagnostics | null;
  voicePing: { ws: number | null; udp: number | null };
  connectionDiagnostics: {
    stage: string;
    voiceState: string;
    networkPhase: string;
    startupRetryAttempts: number;
    transitions: Array<{ at: number; voiceState: string; networkPhase: string }>;
  };
};

const config = {
  guildId: process.env.DISCORD_TRANSLATION_GUILD_ID ?? "1558754920692457624",
  textChannelId: process.env.DISCORD_TRANSLATION_TEXT_CHANNEL_ID ?? "1558763380708216903",
  voiceChannelId: process.env.DISCORD_TRANSLATION_VOICE_CHANNEL_ID ?? "1558754922277765213",
  allowedUserId: process.env.DISCORD_TRANSLATION_ALLOWED_USER_ID ?? "438023171459776525",
};

function createDiscordClient() {
  return new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
  });
}
let client = createDiscordClient();
const player = createAudioPlayer();
let connection: VoiceConnection | undefined;
let started = false;
let listenersInstalled = false;
let playerListenerInstalled = false;
let processing = false;
let currentText: string | null = null;
let lastError: string | null = null;
let lastErrorCode: VoiceFailureCode | null = null;
let runtimeState: DiscordBotRuntimeState = "stopped";
let recoveryTimer: NodeJS.Timeout | undefined;
let recoveryInFlight: AbortController | undefined;
let recoveryAttempts = 0;
let startupRetryTimer: NodeJS.Timeout | undefined;
let startupRetryAttempts = 0;
let startupPromise: Promise<ReturnType<typeof getDiscordBotStatus>> | undefined;
const instanceId = randomUUID().slice(0, 8);
let playback: PlaybackDiagnostics | null = null;
let queueGeneration = 0;
let connectionStage = "not-started";
let voiceSnapshot = summarizeVoiceConnection(undefined);
const voiceTransitions: Array<{ at: number; voiceState: string; networkPhase: string }> = [];
const queue: HistoryItem[] = [];
const history: HistoryItem[] = [];
let channelPreferencesError: string | null = null;
let channelPreferencesInitialized = false;
let channelPreferencesPromise: Promise<void> | undefined;
let channelSaving = false;

type RelayLease = {
  owner: number; id: string; snapshot: RelaySnapshot; audio?: OpenaiDiscordAudio;
  beginning?: Promise<RelaySnapshot>; retirement?: Promise<void>; timer?: NodeJS.Timeout;
  startedAt: number; lastIngressAt: number; nextSequence: number; generation: number;
};
let relayLease: RelayLease | undefined;
const relayTombstones = new Map<number, string[]>();
const relayLastStatus = new Map<number, RelaySnapshot>();
const relayResources = new WeakSet<object>();
const idleRelay = (): RelaySnapshot => ({ sessionId: null, phase: "idle", message: "Discord relay is idle.", bufferedMs: 0, silenceFrames: 0, receivedBatches: 0 });
function validateRelayOwner(userId: number, sessionId?: string) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || (sessionId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid Discord relay request." });
  }
}
function rememberRelayStop(owner: number, id: string) {
  const ids = relayTombstones.get(owner) ?? [];
  if (!ids.includes(id)) ids.push(id);
  if (ids.length > 64) ids.shift();
  relayTombstones.set(owner, ids);
  if (relayTombstones.size > 128) relayTombstones.delete(relayTombstones.keys().next().value!);
}
function relaySnapshot(lease: RelayLease): RelaySnapshot {
  return { ...lease.snapshot, bufferedMs: lease.audio?.bufferedMs ?? 0, silenceFrames: lease.audio?.silenceFrames ?? lease.snapshot.silenceFrames };
}
function terminateRelay(lease: RelayLease, phase: "stopped" | "error", message: string) {
  if (lease.retirement || ["stopped", "error"].includes(lease.snapshot.phase)) return;
  rememberRelayStop(lease.owner, lease.id);
  if (lease.timer) clearInterval(lease.timer);
  lease.snapshot = { ...relaySnapshot(lease), phase, message, bufferedMs: 0 };
  relayLastStatus.set(lease.owner, { ...lease.snapshot });
  if (relayLastStatus.size > 128) relayLastStatus.delete(relayLastStatus.keys().next().value!);
  // Stop only the resource belonging to this lease, never a newer paragraph
  // or relay. Keep the lease reserved until its own worker actually exits.
  if (lease.audio?.resource && player.state.status !== AudioPlayerStatus.Idle && player.state.resource === lease.audio.resource) player.stop(true);
  lease.retirement = (lease.audio?.close() ?? Promise.resolve()).then(() => {
    if (relayLease === lease) relayLease = undefined;
  });
}
function rejectRelayAdmission() {
  if (relayLease) throw new TRPCError({ code: "CONFLICT", message: "Stop the OpenAI Discord relay before manual playback." });
}

export function getOpenaiDiscordRelayStatus(userId: number): RelaySnapshot {
  validateRelayOwner(userId);
  if (relayLease?.owner === userId) return relaySnapshot(relayLease);
  return { ...(relayLastStatus.get(userId) ?? idleRelay()) };
}

export async function beginOpenaiDiscordRelay(userId: number, sessionId: string): Promise<RelaySnapshot> {
  validateRelayOwner(userId, sessionId);
  if (relayLease?.owner === userId && relayLease.id === sessionId) {
    const existing = relayLease;
    if (!existing.retirement) await existing.beginning;
    return relaySnapshot(existing);
  }
  if (relayTombstones.get(userId)?.includes(sessionId)) throw new TRPCError({ code: "CONFLICT", message: "This Discord relay session has already stopped. Start a new session explicitly." });
  if (relayLease) throw new TRPCError({ code: "CONFLICT", message: "Discord player is reserved. Wait for playback cleanup." });
  if (runtimeState !== "connected" || connection?.state.status !== VoiceConnectionStatus.Ready) throw new TRPCError({ code: "CONFLICT", message: "Discord bot must already be Connected and voice Ready." });
  if (processing || currentText || queue.length || player.state.status !== AudioPlayerStatus.Idle
    || Array.from(paragraphBatches.values()).some(batch => ["queued", "playing"].includes(batch.value.status))) throw new TRPCError({ code: "CONFLICT", message: "Discord player must be idle before starting the relay." });
  const now = Date.now();
  const lease: RelayLease = { owner: userId, id: sessionId, snapshot: { ...idleRelay(), sessionId, phase: "starting", message: "Preparing Discord relay encoder." }, startedAt: now, lastIngressAt: now, nextSequence: 0, generation: queueGeneration };
  relayLease = lease;
  lease.timer = setInterval(() => {
    if (relayLease !== lease || lease.retirement) return;
    if (Date.now() - lease.startedAt >= RELAY_MAX_SECONDS * 1_000) terminateRelay(lease, "stopped", `Discord relay reached its ${TRANSLATION_DURATION_LABEL} limit.`);
    else if (lease.nextSequence === 0 ? Date.now() - lease.startedAt >= 25_000 : Date.now() - lease.lastIngressAt >= 3_000) terminateRelay(lease, "error", "Discord relay audio ingress timed out.");
    else if (runtimeState !== "connected" || connection?.state.status !== VoiceConnectionStatus.Ready || lease.generation !== queueGeneration) terminateRelay(lease, "error", "Discord relay lost its ready connection.");
  }, 100);
  lease.timer.unref();
  lease.beginning = (async () => {
    try {
      lease.audio = new OpenaiDiscordAudio({
        onPlayable: resource => {
          relayResources.add(resource);
          if (relayLease !== lease || lease.retirement || lease.generation !== queueGeneration || runtimeState !== "connected" || connection?.state.status !== VoiceConnectionStatus.Ready) {
            terminateRelay(lease, "error", "Discord relay lost its ready connection.");
            resource.playStream.destroy();
            return;
          }
          lease.snapshot.phase = "streaming";
          lease.snapshot.message = "Relaying English audio to Discord.";
          player.play(resource);
        },
        onFailure: message => terminateRelay(lease, "error", message),
      });
      await lease.audio.ready;
      if (relayLease === lease && !lease.retirement) {
        lease.snapshot.phase = "buffering";
        lease.snapshot.message = "Buffering English audio for Discord.";
      }
    } catch { terminateRelay(lease, "error", "Discord relay encoder could not start."); }
    return relaySnapshot(lease);
  })();
  return lease.beginning;
}

export async function appendOpenaiDiscordRelay(userId: number, sessionId: string, sequence: number, pcm: Buffer): Promise<RelaySnapshot> {
  validateRelayOwner(userId, sessionId);
  const lease = relayLease;
  if (!lease || lease.owner !== userId || lease.id !== sessionId) throw new TRPCError({ code: "FORBIDDEN", message: "Discord relay session is not owned by this operator." });
  if (lease.retirement || !lease.audio || !["buffering", "streaming"].includes(lease.snapshot.phase)) throw new TRPCError({ code: "CONFLICT", message: "Discord relay is not accepting audio." });
  if (runtimeState !== "connected" || connection?.state.status !== VoiceConnectionStatus.Ready || lease.generation !== queueGeneration) {
    terminateRelay(lease, "error", "Discord relay lost its ready connection.");
    throw new TRPCError({ code: "CONFLICT", message: "Discord relay lost its ready connection." });
  }
  const elapsed = Date.now() - lease.startedAt;
  if (!Number.isSafeInteger(sequence) || sequence !== lease.nextSequence || !Buffer.isBuffer(pcm) || pcm.length !== RELAY_PCM_BYTES
    || lease.nextSequence >= RELAY_MAX_BATCHES || elapsed >= RELAY_MAX_SECONDS * 1_000
    || (lease.nextSequence + 1) * 200 > elapsed + 1_200) {
    terminateRelay(lease, "error", "Discord relay audio sequence, size or rate exceeded the safe limit.");
    throw new TRPCError({ code: "BAD_REQUEST", message: "Discord relay audio sequence, size or rate exceeded the safe limit." });
  }
  lease.nextSequence += 1;
  lease.lastIngressAt = Date.now();
  try { await lease.audio.append(pcm); }
  catch {
    terminateRelay(lease, "error", "Discord relay audio encoding failed.");
    throw new TRPCError({ code: "CONFLICT", message: "Discord relay audio was not delivered. Start a new session explicitly." });
  }
  // Never consult the global status here: an old append cannot report a new
  // administrator's id or succeed after Stop/reset/retirement.
  if (relayLease !== lease || lease.retirement || lease.generation !== queueGeneration) throw new TRPCError({ code: "CONFLICT", message: "Discord relay stopped before audio acknowledgement." });
  lease.snapshot.receivedBatches += 1;
  return relaySnapshot(lease);
}

export function stopOpenaiDiscordRelay(userId: number, sessionId: string): RelaySnapshot {
  validateRelayOwner(userId, sessionId);
  if (relayLease?.id === sessionId && relayLease.owner !== userId) throw new TRPCError({ code: "FORBIDDEN", message: "Discord relay session is not owned by this operator." });
  rememberRelayStop(userId, sessionId); // Stop before a delayed Begin is terminal.
  if (relayLease?.owner === userId && relayLease.id === sessionId) {
    terminateRelay(relayLease, "stopped", "Discord relay stopped by operator.");
    return relaySnapshot(relayLease);
  }
  const result: RelaySnapshot = { ...idleRelay(), sessionId, phase: "stopped", message: "Discord relay stopped by operator." };
  relayLastStatus.set(userId, result);
  if (relayLastStatus.size > 128) relayLastStatus.delete(relayLastStatus.keys().next().value!);
  return { ...result };
}

function canEditChannelSettings() {
  return ["stopped", "disabled"].includes(runtimeState) && !started && !connection && !startupPromise
    && !processing && !queue.length && !recoveryTimer && !recoveryInFlight && !startupRetryTimer && !channelSaving && !relayLease;
}

export async function initializeDiscordChannelPreferences() {
  if (channelPreferencesInitialized || channelSaving) return;
  if (channelPreferencesPromise) return channelPreferencesPromise;
  channelPreferencesPromise = (async () => {
    try {
      const saved = await readChannelPreferences();
      if (saved !== null) {
        const channels = savedDiscordChannelSchema.parse(saved);
        if (channels.guildId !== config.guildId) throw new Error("Saved channel server differs from configured server");
        config.voiceChannelId = channels.voiceChannelId;
        config.textChannelId = channels.textChannelId;
      }
      channelPreferencesError = null;
      channelPreferencesInitialized = true;
    } catch {
      // Fail closed: never silently connect to an obsolete/default channel.
      channelPreferencesError = "저장된 채널 설정을 읽지 못했습니다. DB 연결·migration 또는 서버 ID를 확인하고, 봇을 중지한 뒤 채널 ID를 다시 저장해 주세요. 연결은 자동으로 시작되지 않습니다.";
    }
  })();
  try { await channelPreferencesPromise; } finally { channelPreferencesPromise = undefined; }
}

export async function configureDiscordChannels(input: { voiceChannelId: string; textChannelId: string }) {
  const channels = discordChannelInputSchema.parse(input);
  if (!canEditChannelSettings()) throw new TRPCError({ code: "CONFLICT", message: "채널 변경 전 Stop bot을 눌러 봇과 송출을 완전히 중지해 주세요. 연결·저장 작업 중에는 변경할 수 없습니다." });
  channelSaving = true;
  try {
    if (channelPreferencesPromise) await channelPreferencesPromise;
    await saveChannelPreferences({ guildId: config.guildId, ...channels });
    Object.assign(config, channels);
    channelPreferencesInitialized = true;
    channelPreferencesError = null;
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "채널 설정을 저장하지 못했습니다. 기존 설정은 변경하지 않았습니다. DB 연결을 확인한 뒤 다시 저장해 주세요." });
  } finally {
    channelSaving = false;
  }
  return getDiscordBotStatus();
}


export type ParagraphBatch = { id: string; transcriptId: number; paragraphIndex: number; status: "queued" | "playing" | "completed" | "failed" | "cancelled"; sentenceCount: number; completedCount: number; error: string | null };
const paragraphBatches = new Map<string, { value: ParagraphBatch; onUpdate: (batch: ParagraphBatch) => void }>();
export function getDiscordParagraphBatch(id: string): ParagraphBatch | null {
  const batch = paragraphBatches.get(id);
  return batch ? { ...batch.value } : null;
}
function emitParagraphBatch(batch: { value: ParagraphBatch; onUpdate: (value: ParagraphBatch) => void }) {
  try { batch.onUpdate({ ...batch.value }); }
  catch { console.warn("[discord-tts] paragraph progress callback unavailable"); }
}
function updateParagraphBatch(item: HistoryItem, status: "playing" | "completed" | "failed") {
  if (!item.paragraphBatchId) return;
  const batch = paragraphBatches.get(item.paragraphBatchId);
  if (!batch || ["completed", "failed", "cancelled"].includes(batch.value.status)) return;
  if (status === "completed") {
    batch.value.completedCount += 1;
    batch.value.status = batch.value.completedCount === batch.value.sentenceCount ? "completed" : "playing";
  } else {
    batch.value.status = status;
    batch.value.error = item.error;
    if (status === "failed") {
      // Do not speak the rest of a paragraph after a lost sentence.
      for (let i = queue.length - 1; i >= 0; i -= 1) if (queue[i].paragraphBatchId === item.paragraphBatchId) queue.splice(i, 1);
    }
  }
  emitParagraphBatch(batch);
}
export function queueDiscordTranscriptParagraph(input: { id: string; transcriptId: number; paragraphIndex: number; text: string }, onUpdate: (batch: ParagraphBatch) => void): ParagraphBatch {
  rejectRelayAdmission();
  const existing = getDiscordParagraphBatch(input.id);
  if (existing) return existing;
  if (runtimeState !== "connected" || connection?.state.status !== VoiceConnectionStatus.Ready) throw new Error("Discord 봇이 Connected 상태일 때 문단을 송출할 수 있습니다.");
  if (processing || currentText || queue.length) throw new Error("현재 송출이 끝난 뒤 다음 문단을 선택해 주세요.");
  const text = prepareTranscriptFeed(input.text);
  // Legacy counter names remain compatible; new runs have one whole-paragraph unit.
  const value: ParagraphBatch = { id: input.id, transcriptId: input.transcriptId, paragraphIndex: input.paragraphIndex, status: "queued", sentenceCount: 1, completedCount: 0, error: null };
  for (const [id, batch] of Array.from(paragraphBatches.entries())) {
    if (paragraphBatches.size <= 40) break;
    if (["completed", "failed", "cancelled"].includes(batch.value.status)) paragraphBatches.delete(id);
  }
  paragraphBatches.set(input.id, { value, onUpdate });
  queue.push({ id: randomUUID(), text, engine: null, status: "queued", latencyMs: null, error: null, errorCode: null, createdAt: new Date().toISOString(), paragraphBatchId: input.id });
  emitParagraphBatch(paragraphBatches.get(input.id)!);
  void processQueue();
  return { ...value };
}

function recordVoiceSnapshot(state: unknown) {
  const next = summarizeVoiceConnection(state);
  if (next.voiceState !== voiceSnapshot.voiceState || next.networkPhase !== voiceSnapshot.networkPhase) {
    voiceTransitions.push({ at: Date.now(), ...next });
    if (voiceTransitions.length > 20) voiceTransitions.shift();
  }
  voiceSnapshot = next;
}

function addHistory(item: HistoryItem) {
  history.unshift(item);
  if (history.length > 50) history.length = 50;
}

export function splitDiscordTextIntoSentences(text: string, maxLength = 400): string[] {
  const normalized = text.replace(/[ \t]+/g, " ").trim();
  if (!normalized) return [];
  // Split both conventional "A. B" boundaries and adjacent boundaries such
  // as "A.B" while leaving decimal numbers like 3.14 intact. Newlines are
  // treated as whitespace boundaries by the first branch.
  const chunks = normalized.split(/(?<=[.!?。！？])\s+|(?<=[.!?。！？])(?=[A-Za-z가-힣])/).filter(Boolean);
  const result: string[] = [];
  for (const chunk of chunks.length ? chunks : [normalized]) {
    if (chunk.length <= maxLength) {
      result.push(chunk);
      continue;
    }
    for (let start = 0; start < chunk.length; start += maxLength) result.push(chunk.slice(start, start + maxLength).trim());
  }
  return result.filter(Boolean);
}

function markError(item: HistoryItem, stage: VoiceFailureStage, error: unknown) {
  const failures = {
    synthesis: { code: "synthesis_failed" as const, message: "음성 합성에 실패했습니다. DeepInfra 연결 또는 API 설정을 확인해 주세요." },
    audio_conversion: { code: "audio_conversion_failed" as const, message: "생성된 오디오를 Discord 형식으로 변환하지 못했습니다." },
    voice_playback: { code: "voice_playback_failed" as const, message: "Discord 음성 채널로 송출하지 못했습니다. 봇 연결과 음성 권한을 확인해 주세요." },
  };
  const failure = failures[stage];
  item.status = "failed";
  const detail = error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 220) : String(error).replace(/\s+/g, " ").slice(0, 220);
  item.error = detail ? `${failure.message} 원인: ${detail}` : failure.message;
  item.errorCode = failure.code;
  lastError = item.error;
  lastErrorCode = failure.code;
  addHistory(item);
}

function clearVoiceRecovery() {
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
  const pending = recoveryInFlight;
  recoveryInFlight = undefined;
  pending?.abort();
}

function restoreVoiceReady() {
  clearVoiceRecovery();
  recoveryAttempts = 0;
  if (runtimeState !== "paused") runtimeState = "connected";
  lastError = null;
  lastErrorCode = null;
  // Relay admission required an empty text queue, and relay-time messages
  // were discarded. Ready never restores a terminal lease or failed audio.
  if (runtimeState === "connected") void processQueue();
}

function scheduleVoiceRecovery() {
  if (!connection || !started || connectionStage !== "ready" || recoveryTimer || recoveryInFlight
    || ["paused", "stopped", "disabled"].includes(runtimeState)) return;
  const attempt = recoveryAttempts + 1;
  if (attempt > 5) {
    runtimeState = "error";
    lastErrorCode = "connection_unavailable";
    lastError = "Discord 음성 연결이 복구되지 않았습니다. 재시도 버튼을 눌러 주세요.";
    return;
  }
  recoveryAttempts = attempt;
  runtimeState = "reconnecting";
  lastErrorCode = "connection_unavailable";
  // Networking errors may contain private state; expose only bounded labels.
  lastError = `Discord 음성 연결을 자동으로 재연결하는 중입니다 (${attempt}/5).`;
  const recoveringConnection = connection;
  const generation = queueGeneration;
  recoveryTimer = setTimeout(async () => {
    recoveryTimer = undefined;
    if (connection !== recoveringConnection || !started || generation !== queueGeneration
      || ["paused", "stopped", "disabled"].includes(runtimeState)) return;
    const pending = new AbortController();
    recoveryInFlight = pending;
    const timeout = setTimeout(() => pending.abort(), 10_000);
    let failed = false;
    try {
      if (!connection.rejoin()) throw new Error("Discord voice rejoin was rejected");
      await entersState(recoveringConnection, VoiceConnectionStatus.Ready, pending.signal);
    } catch {
      failed = true;
    } finally {
      clearTimeout(timeout);
      // Ready/Stop/reset can invalidate this wait before it settles. Never
      // clear or schedule over a newer generation's recovery operation.
      if (recoveryInFlight === pending) {
        recoveryInFlight = undefined;
        if (connection === recoveringConnection && started && generation === queueGeneration
          && !["paused", "stopped", "disabled"].includes(runtimeState)) {
          if (failed) scheduleVoiceRecovery();
          else if (recoveringConnection.state.status === VoiceConnectionStatus.Ready) restoreVoiceReady();
        }
      }
    }
  }, Math.min(1_000 * 2 ** (attempt - 1), 16_000));
}

async function playPcm(pcm: Buffer) {
  if (!connection) throw new Error("Discord voice connection is not ready");
  const generation = queueGeneration;
  const readyConnection = connection;
  const audio = await encodeDiscordOpus(pcm);
  if (generation !== queueGeneration) throw new Error("Discord playback was stopped");
  await entersState(readyConnection, VoiceConnectionStatus.Ready, 10_000);
  if (generation !== queueGeneration || readyConnection !== connection) throw new Error("Discord connection changed before playback");
  const { resource, diagnostics } = createBufferedOpusResource(audio);
  playback = diagnostics;
  const onConnectionState = (_old: unknown, next: { status: string }) => {
    if (next.status !== VoiceConnectionStatus.Ready) diagnostics.connectionInterruptions += 1;
  };
  readyConnection.on("stateChange", onConnectionState);
  const begin = performance.now();
  try {
    player.play(resource);
    await entersState(player, AudioPlayerStatus.Playing, 10_000);
    await entersState(player, AudioPlayerStatus.Idle, Math.max(120_000, Math.ceil(pcm.length / 192_000 * 1000) + 30_000));
    if (generation !== queueGeneration) throw new Error("Discord playback was stopped");
  } finally {
    diagnostics.wallPlaybackMs = Math.round(performance.now() - begin);
    readyConnection.off("stateChange", onConnectionState);
    if (player.state.status !== AudioPlayerStatus.Idle && player.state.resource === resource) player.stop(true);
    console.info("[discord-tts] playback metrics", JSON.stringify({ instanceId, ...diagnostics }));
  }
}

async function processQueue() {
  if (processing || relayLease) return;
  processing = true;
  const generation = queueGeneration;
  try {
    // Live text uses sentence items; manual transcripts use one full paragraph.
    // Complete the current synthesis/resource before advancing the queue.
    while (queue.length && runtimeState === "connected" && generation === queueGeneration) {
      const item = queue.shift()!;
      currentText = item.text;
      item.status = "playing";
      updateParagraphBatch(item, "playing");
      let stage: VoiceFailureStage = "synthesis";
      try {
        const result = await synthesizeDiscordText(item.text);
        item.engine = result.engine;
        item.latencyMs = result.latencyMs;
        stage = "audio_conversion";
        const pcm = await convertAudioForDiscord(result.audio, result.format, result.playbackRate);
        if (generation !== queueGeneration) break;
        stage = "voice_playback";
        await playPcm(pcm);
        item.status = "completed";
        lastError = null;
        lastErrorCode = null;
        addHistory(item);
        updateParagraphBatch(item, "completed");
      } catch (error) {
        if (generation === queueGeneration) {
          markError(item, stage, error);
          updateParagraphBatch(item, "failed");
        }
      } finally {
        currentText = null;
      }
    }
  } finally {
    processing = false;
    if (queue.length && runtimeState === "connected") void processQueue();
  }
}

function enqueueText(text: string) {
  if (relayLease) return; // Discard live messages; never defer them for replay.
  for (const sentence of splitDiscordTextIntoSentences(text)) {
    const item: HistoryItem = {
      id: randomUUID(),
      text: sentence,
      engine: null,
      status: "queued",
      latencyMs: null,
      error: null,
      errorCode: null,
      createdAt: new Date().toISOString(),
    };
    queue.push(item);
  }
  void processQueue();
}

export function queueDiscordTtsTest(text: string) {
  rejectRelayAdmission();
  if (runtimeState !== "connected" || !connection) throw new Error("Discord 봇이 연결된 후 송출 테스트를 실행해 주세요.");
  enqueueText(text);
  return { message: "Discord 송출 테스트를 대기열에 추가했습니다. 재생 후 아래 진단 수치를 확인해 주세요." };
}

export async function enqueueDiscordTtsSmokeMessages(messages: string[]) {
  rejectRelayAdmission();
  if (runtimeState !== "connected" || !connection) throw new Error("Discord bot is not connected to the configured voice channel");
  messages.forEach(enqueueText);
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (!processing && queue.length === 0) {
        clearInterval(timer);
        resolve();
      }
    }, 250);
  });
  return history.slice(0, messages.length);
}

export async function retryLastDiscordTtsMessage() {
  rejectRelayAdmission();
  const failed = history.find(item => item.status === "failed");
  if (failed?.paragraphBatchId) throw new Error("원고의 실패 문단은 문단 제어 패널에서 전체 문단 재송출을 확인해 주세요.");
  if (runtimeState !== "connected") {
    let next = getDiscordBotStatus();
    for (let attempt = 0; attempt < 3 && next.state !== "connected"; attempt += 1) {
      if (started) await stopDiscordTtsBot();
      await new Promise(resolve => setTimeout(resolve, 750 * (attempt + 1)));
      next = await startDiscordTtsBot();
    }
    if (next.state !== "connected") throw new Error(next.lastError ?? "Discord 음성 연결을 시작하지 못했습니다.");
    if (!failed) return { retried: false, reconnected: true, message: "Discord 음성 연결을 다시 시작했습니다. 이제 문장을 입력해 주세요." } as const;
  }
  if (!failed) return { retried: false, reconnected: false, message: "재시도할 실패 메시지가 없습니다." } as const;
  queue.unshift({
    ...failed,
    id: randomUUID(),
    status: "queued",
    engine: null,
    latencyMs: null,
    error: null,
    errorCode: null,
    createdAt: new Date().toISOString(),
  });
  void processQueue();
  return { retried: true, message: "마지막 실패 메시지를 다시 송출 대기열에 추가했습니다." } as const;
}

async function retireDiscordClient() {
  const retiredClient = client;
  try {
    // destroy() is terminal: a later attempt gets fresh guild/shard adapters,
    // even if the previous client never reached Ready or has already failed.
    await retiredClient.destroy();
  } finally {
    retiredClient.removeAllListeners();
    if (client === retiredClient) {
      client = createDiscordClient();
      listenersInstalled = false;
    }
  }
}

function installListeners() {
  if (!playerListenerInstalled) {
    playerListenerInstalled = true;
    player.on("error", error => {
      if (relayLease && error.resource === relayLease.audio?.resource) {
        terminateRelay(relayLease, "error", "Discord relay player failed.");
        return;
      }
      if (error.resource && relayResources.has(error.resource)) return;
      lastErrorCode = "voice_playback_failed";
      lastError = `Discord 오디오 player 오류: ${error.message.slice(0, 220)}`;
    });
    player.on("stateChange", (oldState, newState) => {
      const lease = relayLease;
      if (lease && !lease.retirement && lease.audio?.resource && oldState.status !== AudioPlayerStatus.Idle && oldState.resource === lease.audio.resource
        && (newState.status === AudioPlayerStatus.Idle || newState.resource !== lease.audio.resource || ["paused", "autopaused"].includes(newState.status))) {
        terminateRelay(lease, "error", "Discord relay playback was interrupted.");
      }
    });
  }
  if (listenersInstalled) return;
  listenersInstalled = true;
  client.on("messageCreate", (message) => {
    if (runtimeState !== "connected" || relayLease) return;
    if (!message.guildId || message.guildId !== config.guildId) return;
    if (message.channelId !== config.textChannelId) return;
    if (message.author.bot || message.author.id !== config.allowedUserId) return;
    enqueueText(message.content);
  });
  const monitoredClient = client;
  const generation = queueGeneration;
  client.on("error", () => {
    if (client !== monitoredClient || generation !== queueGeneration || !started
      || ["stopped", "disabled"].includes(runtimeState)) return;
    if (relayLease) terminateRelay(relayLease, "error", "Discord relay bot connection failed.");
    if (connectionStage === "ready") scheduleVoiceRecovery();
    else if (runtimeState !== "paused") {
      runtimeState = "error";
      lastErrorCode = "connection_unavailable";
      lastError = "Discord bot connection failed.";
    }
  });
}

async function startDiscordTtsBotInternal() {
  const initializationGeneration = queueGeneration;
  await initializeDiscordChannelPreferences();
  if (initializationGeneration !== queueGeneration) return getDiscordBotStatus();
  if (channelPreferencesError) {
    runtimeState = "error";
    lastErrorCode = "configuration_invalid";
    lastError = channelPreferencesError;
    return getDiscordBotStatus();
  }
  if (started) {
    if (runtimeState === "paused") {
      runtimeState = "connected";
      void processQueue();
    }
    return getDiscordBotStatus();
  }
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!token || process.env.DISCORD_TTS_BOT_ENABLED === "false") {
    runtimeState = "disabled";
    return getDiscordBotStatus();
  }

  started = true;
  runtimeState = "starting";
  installListeners();
  const generation = queueGeneration;
  let stage = "login";
  connectionStage = stage;
  try {
    await client.login(token);
    if (generation !== queueGeneration) return getDiscordBotStatus();
    stage = "gateway readiness";
    connectionStage = stage;
    // login() establishes the WebSocket, but voiceAdapterCreator only sends
    // packets once the guild's shard is Ready. Do not race this event.
    if (!client.isReady()) await once(client, Events.ClientReady, { signal: AbortSignal.timeout(20_000) });
    if (generation !== queueGeneration) return getDiscordBotStatus();
    stage = "guild lookup";
    connectionStage = stage;
    const guild = await client.guilds.fetch(config.guildId);
    stage = "text channel lookup";
    connectionStage = stage;
    const textChannel = await guild.channels.fetch(config.textChannelId);
    if (!textChannel?.isTextBased()) throw new Error(`Configured text channel ${config.textChannelId} was not found or is not text-based`);
    stage = "voice channel lookup";
    connectionStage = stage;
    const channel = await guild.channels.fetch(config.voiceChannelId);
    if (!channel?.isVoiceBased()) throw new Error(`Configured voice channel ${config.voiceChannelId} was not found or is not voice-based`);
    const botMember = await guild.members.fetch(client.user!.id);
    const permissions = channel.permissionsFor(botMember);
    const requiredPermissions: Array<[bigint, string]> = [
      [PermissionFlagsBits.ViewChannel, "View Channel"],
      [PermissionFlagsBits.Connect, "Connect"],
      [PermissionFlagsBits.Speak, "Speak"],
    ];
    const missingPermissions = requiredPermissions.filter(([permission]) => !permissions?.has(permission as never)).map(([, label]) => label);
    if (missingPermissions.length) throw new Error(`Missing voice permissions: ${missingPermissions.join(", ")}`);
    if (generation !== queueGeneration) return getDiscordBotStatus();
    stage = "voice connection";
    connectionStage = stage;
    connection = joinVoiceChannel({ channelId: channel.id, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false });
    recordVoiceSnapshot(connection.state);
    // Discord voice can emit networking errors during IP discovery, before the
    // connection reaches Ready. Register handlers immediately so a closed UDP
    // discovery socket never becomes an unhandled EventEmitter error.
    const monitoredConnection = connection;
    connection.on("stateChange", (_oldState, newState) => {
      if (connection !== monitoredConnection || generation !== queueGeneration) return;
      recordVoiceSnapshot(newState);
      if (relayLease && newState.status !== VoiceConnectionStatus.Ready) {
        terminateRelay(relayLease, "error", "Discord relay lost its ready connection.");
      }
      if (newState.status === VoiceConnectionStatus.Disconnected) {
        scheduleVoiceRecovery();
      } else if (newState.status === VoiceConnectionStatus.Ready) {
        if (!started || ["stopped", "disabled"].includes(runtimeState)) return;
        restoreVoiceReady();
      } else if (runtimeState === "connected") {
        runtimeState = "reconnecting";
      }
    });
    connection.on("error", (error) => {
      if (connection !== monitoredConnection || generation !== queueGeneration) return;
      if (relayLease) terminateRelay(relayLease, "error", "Discord relay lost its ready connection.");
      scheduleVoiceRecovery();
    });
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    if (generation !== queueGeneration) return getDiscordBotStatus();
    connection.subscribe(player);
    if ((runtimeState as DiscordBotRuntimeState) !== "paused") runtimeState = "connected";
    lastError = null;
    lastErrorCode = null;
    startupRetryAttempts = 0;
    connectionStage = "ready";
  } catch (error) {
    if (generation !== queueGeneration) return getDiscordBotStatus();
    const errorMessage = error instanceof Error ? error.message : String(error);
    const wasAborted = /aborted/i.test(errorMessage);
    const discoverySocketClosed = stage === "voice connection" && /^Cannot perform IP discovery - socket closed$/i.test(errorMessage.trim());
    const timeoutDetail = stage === "voice connection" && wasAborted ? voiceTimeoutMessage(connection?.state) : null;
    if (connection) recordVoiceSnapshot(connection.state);
    const failureSnapshot = voiceSnapshot;
    started = false;
    clearVoiceRecovery();
    connection?.destroy();
    connection = undefined;
    // Keep the pre-destroy phase rather than replacing it with "destroyed".
    voiceSnapshot = failureSnapshot;
    await retireDiscordClient();
    if (generation !== queueGeneration) return getDiscordBotStatus();
    const paused = (runtimeState as DiscordBotRuntimeState) === "paused";
    runtimeState = paused ? "paused" : "error";
    const detail = (timeoutDetail ?? errorMessage).replace(/\s+/g, " ").slice(0, 300);
    const networkHint = /IP discovery|socket closed|UDP/i.test(detail)
      ? " 현재 WebDev 웹 런타임의 UDP 제한일 수 있어 Discord 봇을 고정 공인 IP의 persistent worker로 분리해야 할 수 있습니다."
      : "";
    const abortHint = wasAborted
      ? " 연결 준비 대기가 시간 초과되었거나 연결이 중단되었습니다. 이 메시지만으로 HTTP 요청 취소나 UDP 제한을 확정할 수는 없습니다."
      : "";
    const baseError = stage === "voice connection"
      ? `Discord 음성 채널에 연결하지 못했습니다. 봇 연결과 음성 권한을 확인한 뒤 재시도해 주세요.${detail ? ` 원인: ${detail}` : ""}${networkHint}${abortHint}`
      : stage === "text channel lookup" || stage === "voice channel lookup" || stage === "guild lookup"
        ? `Discord 서버 또는 채널 설정을 확인해 주세요. 서버·Text 채널·음성 채널 ID가 올바른지 확인해야 합니다.${detail ? ` 원인: ${detail}` : ""}`
        : `Discord ${stage} failed: ${detail}`;
    lastError = baseError;
    lastErrorCode = stage === "voice connection"
      ? "connection_unavailable"
      : stage === "text channel lookup" || stage === "voice channel lookup" || stage === "guild lookup"
        ? "configuration_invalid"
        : "unknown";
    if (!paused && (wasAborted || discoverySocketClosed) && startupRetryAttempts < 3) {
      startupRetryAttempts += 1;
      runtimeState = "starting";
      lastError = `${baseError} 자동 연결 재시도 중입니다 (${startupRetryAttempts}/3).`;
      if (startupRetryTimer) clearTimeout(startupRetryTimer);
      startupRetryTimer = setTimeout(() => {
        startupRetryTimer = undefined;
        if (generation !== queueGeneration || runtimeState !== "starting") return;
        void startDiscordTtsBot().catch(() => console.error("[discord-tts] automatic startup retry failed"));
      }, 1_500 * startupRetryAttempts);
    }
  }
  return getDiscordBotStatus();
}

export function startDiscordTtsBot() {
  if (relayLease) return Promise.reject(new TRPCError({ code: "CONFLICT", message: "Stop the OpenAI Discord relay before starting or reconnecting the bot." }));
  if (channelSaving) return Promise.reject(new TRPCError({ code: "CONFLICT", message: "채널 설정 저장이 끝난 뒤 Start bot을 눌러 주세요." }));
  if (startupPromise) return startupPromise;
  startupPromise = startDiscordTtsBotInternal();
  void startupPromise.then(
    () => { startupPromise = undefined; },
    () => { startupPromise = undefined; },
  );
  return startupPromise;
}

export async function stopDiscordTtsBot() {
  const retiringRelay = relayLease;
  if (retiringRelay) terminateRelay(retiringRelay, "stopped", "Discord relay stopped with the bot.");
  queueGeneration += 1;
  player.stop(true);
  for (const batch of Array.from(paragraphBatches.values())) {
    if (batch.value.status === "queued" || batch.value.status === "playing") {
      batch.value.status = "cancelled";
      batch.value.error = "운영자가 송출을 중지했습니다. 다시 듣기에는 전체 문단 재송출 확인이 필요합니다.";
      emitParagraphBatch(batch);
    }
  }
  queue.length = 0;
  currentText = null;
  clearVoiceRecovery();
  if (startupRetryTimer) clearTimeout(startupRetryTimer);
  startupRetryTimer = undefined;
  recoveryAttempts = 0;
  startupRetryAttempts = 0;
  connection?.destroy();
  connection = undefined;
  await retireDiscordClient();
  if (retiringRelay?.retirement) await retiringRelay.retirement;
  started = false;
  runtimeState = "stopped";
  connectionStage = "stopped";
  return getDiscordBotStatus();
}

export function pauseDiscordTtsBot() {
  if (relayLease) terminateRelay(relayLease, "stopped", "Discord relay stopped because the bot was paused.");
  // Exhausted voice recovery still owns a started runtime; late Ready must
  // respect Pause without changing truly stopped/disabled or startup failures.
  if (["connected", "starting", "reconnecting"].includes(runtimeState)
    || (started && runtimeState === "error")) runtimeState = "paused";
  clearVoiceRecovery();
  return getDiscordBotStatus();
}

export function getDiscordBotStatus(): BotStatus & { tts: ReturnType<typeof getDiscordTtsStatus>; settings: DiscordTtsSettings } {
  if (connection) recordVoiceSnapshot(connection.state);
  return {
    state: runtimeState,
    botUser: client.user?.tag ?? null,
    guildId: config.guildId,
    textChannelId: config.textChannelId,
    voiceChannelId: config.voiceChannelId,
    allowedUserId: config.allowedUserId,
    channelPreferencesError,
    channelSettingsEditable: canEditChannelSettings(),
    queueDepth: queue.length,
    currentText,
    lastError,
    lastErrorCode,
    lastFailed: history.find(item => item.status === "failed") ?? null,
    history: [...history],
    instanceId,
    playback: playback ? { ...playback } : null,
    voicePing: { ws: connection?.ping.ws ?? null, udp: connection?.ping.udp ?? null },
    connectionDiagnostics: { stage: connectionStage, ...voiceSnapshot, startupRetryAttempts, transitions: voiceTransitions.map(item => ({ ...item })) },
    tts: getDiscordTtsStatus(),
    settings: getDiscordTtsStatus().settings,
  };
}

export function resetDiscordBotForTests() {
  if (relayLease) terminateRelay(relayLease, "stopped", "Discord relay runtime was reset.");
  queueGeneration += 1;
  clearVoiceRecovery();
  if (startupRetryTimer) clearTimeout(startupRetryTimer);
  startupRetryTimer = undefined;
  recoveryAttempts = 0;
  startupRetryAttempts = 0;
  queue.length = 0;
  history.length = 0;
  paragraphBatches.clear();
  currentText = null;
  lastError = null;
  runtimeState = "stopped";
  processing = false;
}
