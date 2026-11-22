import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { isDiscordSnowflake } from "../shared/discordChannelControls";
import { getDiscordBotStatus } from "./discordBot";

// Sandbox TLS 1.3 currently stalls for these API hosts; validation uses TLS 1.2.
// Never put a credential in argv or output. Production transport is unchanged.
function readConfiguredTextChannel(id: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("curl", ["--config", "-", "--tls-max", "1.2", "--silent", "--show-error", "--fail", "--max-time", "30"], { stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = [];
    child.stdout.on("data", chunk => output.push(chunk));
    child.stderr.resume();
    child.on("error", () => reject(new Error("Read-only Discord channel check could not start.")));
    child.on("close", code => code === 0 ? resolve(Buffer.concat(output).toString()) : reject(new Error("Read-only Discord channel lookup failed; verify network and configured channel access.")));
    child.stdin.end(`url = "https://discord.com/api/v10/channels/${id}"\nheader = ${JSON.stringify(`Authorization: Bot ${token}`)}\n`);
  });
}

describe("configured Discord text channel", () => {
  it("matches the environment and is accessible to the bot as a guild text channel without connecting or sending", async () => {
    const id = process.env.DISCORD_TRANSLATION_TEXT_CHANNEL_ID?.trim() ?? "";
    expect(isDiscordSnowflake(id), "A valid configured text channel ID is required").toBe(true);
    const token = process.env.DISCORD_BOT_TOKEN?.trim() ?? "";
    expect(Boolean(token), "Bot server credential is required for the read-only check").toBe(true);
    const channel = JSON.parse(await readConfiguredTextChannel(id, token));
    expect(channel.id).toBe(id);
    expect(channel.guild_id).toBe(getDiscordBotStatus().guildId);
    expect([0, 5]).toContain(channel.type);
    expect(getDiscordBotStatus().textChannelId).toBe(id);
    expect(getDiscordBotStatus().state).toBe("stopped");
  }, 40_000);
});
