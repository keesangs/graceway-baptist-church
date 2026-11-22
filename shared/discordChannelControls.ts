import { z } from "zod";

export function isDiscordSnowflake(value: string): boolean {
  return /^[1-9]\d{16,19}$/.test(value) && BigInt(value) <= BigInt("18446744073709551615");
}
const channelId = z.string().trim().refine(isDiscordSnowflake, "Discord ID는 17–20자리 숫자 문자열이어야 합니다. 채널 링크나 이름 대신 Copy Channel ID 값을 입력해 주세요.");
export const discordChannelInputSchema = z.object({ voiceChannelId: channelId, textChannelId: channelId }).strict();
export const savedDiscordChannelSchema = discordChannelInputSchema.extend({ guildId: channelId });
export type DiscordChannelSettings = z.infer<typeof savedDiscordChannelSchema>;
