import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configureDiscordTts, convertAudioForDiscord, getDiscordTtsStatus, resetDiscordTtsForTests, synthesizeDiscordText } from "./discordTts";

const pageSource = readFileSync(resolve(process.cwd(), "client/src/pages/DiscordTtsAdmin.tsx"), "utf8");
const appSource = readFileSync(resolve(process.cwd(), "client/src/App.tsx"), "utf8");
const routerSource = readFileSync(resolve(process.cwd(), "server/routers.ts"), "utf8");

describe("Discord DeepInfra TTS", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.DEEPINFRA_API_KEY;
    resetDiscordTtsForTests();
  });

  it("uses the remote provider response and records the real engine", async () => {
    process.env.DEEPINFRA_API_KEY = "test-key";
    const audio = Buffer.from("RIFF-test-audio");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(audio, {
      status: 200,
      headers: { "content-type": "audio/wav" },
    })));

    configureDiscordTts({ remoteEnabled: true });
    const result = await synthesizeDiscordText("A short worship announcement.");

    expect(result.engine).toBe("deepinfra-inworld");
    expect(result.audio).toEqual(audio);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.deepinfra.com/v1/inference/inworld-ai/realtime-tts-1.5-mini",
      expect.objectContaining({
        body: expect.stringContaining('"text":"A short worship announcement."'),
      }),
    );
    expect(JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body)).toMatchObject({
      voice: "Dennis",
      language: "en",
      output_format: "wav",
      speaking_rate: 1,
      temperature: 1.1,
    });
    expect(result.playbackRate).toBe(1.1);
    expect(getDiscordTtsStatus()).toMatchObject({ lastEngine: "deepinfra-inworld", completedCount: 1, failedCount: 0 });
  });

  it("defaults to Dennis on startup/reset when no explicit voice override exists", async () => {
    vi.stubEnv("INWORLD_TTS_SPEAKER", "   ");
    vi.resetModules();
    const runtime = await import("./discordTts");
    expect(runtime.getDiscordTtsStatus().settings.speaker).toBe("Dennis");
    runtime.configureDiscordTts({ speaker: "Ashley" });
    runtime.resetDiscordTtsForTests();
    expect(runtime.getDiscordTtsStatus().settings.speaker).toBe("Dennis");
    expect(pageSource).toContain("<DiscordVoiceControls");
    expect(runtime.getDiscordTtsStatus().settings).toMatchObject({ speed: 1.1, temperature: 1.1 });
  });

  it("preserves an explicit configured voice override", async () => {
    vi.stubEnv("INWORLD_TTS_SPEAKER", "  Ashley  ");
    vi.resetModules();
    const runtime = await import("./discordTts");
    expect(runtime.getDiscordTtsStatus().settings.speaker).toBe("Ashley");
    runtime.configureDiscordTts({ speaker: "Dennis" });
    expect(runtime.getDiscordTtsStatus().settings.speaker).toBe("Dennis");
  });

  it("exposes configuration state without exposing credentials", () => {
    process.env.DEEPINFRA_API_KEY = "test-key";
    configureDiscordTts({ remoteEnabled: true });
    const status = getDiscordTtsStatus();
    expect(status.apiKeyConfigured).toBe(true);
    expect(JSON.stringify(status)).not.toContain("test-key");
  });

  it("converts standard PCM WAV natively when ffmpeg is unavailable", async () => {
    process.env.FFMPEG_PATH = "/definitely-missing/ffmpeg";
    const frames = 240;
    const wav = Buffer.alloc(44 + frames * 2);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(24_000, 24);
    wav.writeUInt32LE(48_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(frames * 2, 40);
    for (let index = 0; index < frames; index += 1) wav.writeInt16LE(index % 40, 44 + index * 2);

    const converted = await convertAudioForDiscord(wav, "wav");
    expect(converted.length).toBe(Math.round(frames * 48_000 / 24_000) * 4);
  });

  it("keeps the dashboard route, polling, toggle, and admin procedure contract", () => {
    expect(appSource).toContain("/admin/discord-tts");
    expect(pageSource).toContain("refetchInterval: 2_000");
    expect(pageSource).toContain("Enable remote TTS");
    expect(pageSource).toContain("DeepInfra Inworld active");
    expect(pageSource).toContain("Local fallback active");
    expect(pageSource).toContain("Admin only");
    expect(pageSource).toContain("Admin's live worship text announcements");
    expect(pageSource).toContain("deepinfra-api-key");
    expect(readFileSync(resolve(process.cwd(), "server/discordTts.ts"), "utf8")).toContain('"-nostdin"');
    expect(readFileSync(resolve(process.cwd(), "server/discordTts.ts"), "utf8")).toContain("inputCandidates");
    expect(routerSource).toContain("discordTts: router({");
    expect(routerSource).toContain("status: adminProcedure");
    expect(routerSource).toContain("configure: adminProcedure");
  });
});
