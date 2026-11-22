import { eq } from "drizzle-orm";
import { discordChannelPreferences } from "../drizzle/schema";
import { getDb } from "./db";
import type { DiscordChannelSettings } from "../shared/discordChannelControls";

export async function readChannelPreferences(): Promise<unknown> {
  const db = await getDb();
  if (!db) throw new Error("Channel preference database is unavailable.");
  const [row] = await db.select().from(discordChannelPreferences).where(eq(discordChannelPreferences.id, 1)).limit(1);
  return row?.channels ?? null;
}
export async function saveChannelPreferences(channels: DiscordChannelSettings) {
  const db = await getDb();
  if (!db) throw new Error("Channel preference database is unavailable; settings were not applied.");
  const safeChannels = { guildId: channels.guildId, textChannelId: channels.textChannelId, voiceChannelId: channels.voiceChannelId };
  const updatedAtMs = Date.now();
  await db.insert(discordChannelPreferences).values({ id: 1, channels: safeChannels, updatedAtMs })
    .onDuplicateKeyUpdate({ set: { channels: safeChannels, updatedAtMs } });
}
