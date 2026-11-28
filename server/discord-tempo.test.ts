import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { applyDiscordTempo } from "./discordTempo";
import { discordPcmToWav, smoothDiscordSentencePcm } from "./discordAudio";
import { configureDiscordTts, convertAudioForDiscord, resetDiscordTtsForTests, synthesizeDiscordText } from "./discordTts";

const processes = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: processes.spawn }));
vi.mock("./discordTtsPreferences", () => ({ readVoicePreferences: vi.fn().mockResolvedValue(null), saveVoicePreferences: vi.fn().mockResolvedValue(undefined) }));
function tone(seconds = 2, hz = 440) {
  const pcm = Buffer.alloc(Math.round(48_000 * seconds) * 4);
  for (let frame = 0; frame < pcm.length / 4; frame++) {
    const sample = Math.round(Math.sin(2 * Math.PI * hz * frame / 48_000) * 12_000);
    pcm.writeInt16LE(sample, frame * 4); pcm.writeInt16LE(Math.round(sample / 2), frame * 4 + 2);
  }
  return pcm;
}
function frequency(pcm: Buffer) {
  const first = Math.floor(pcm.length / 4 * 0.2), last = Math.floor(pcm.length / 4 * 0.8);
  let crossings = 0;
  for (let frame = first + 1; frame < last; frame++) if (pcm.readInt16LE((frame - 1) * 4) <= 0 && pcm.readInt16LE(frame * 4) > 0) crossings++;
  return crossings * 48_000 / (last - first);
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); processes.spawn.mockReset(); resetDiscordTtsForTests(); });

describe("pitch-preserving Discord speaking rate", () => {
  for (const speed of [0.5, 0.75, 1, 1.1, 1.25, 1.5]) {
    it(`measures inverse duration and stable pitch at ${speed}x without source mutation`, async () => {
      const source = tone(), original = Buffer.from(source);
      const result = await applyDiscordTempo(source, speed);
      expect(result.length).toBe(Math.round(source.length / 4 / speed) * 4);
      expect(source).toEqual(original);
      expect(frequency(result)).toBeGreaterThan(435); expect(frequency(result)).toBeLessThan(445);
      for (let frame = 0; frame < result.length / 4; frame += 103) {
        expect(Math.abs(result.readInt16LE(frame * 4 + 2) * 2 - result.readInt16LE(frame * 4))).toBeLessThanOrEqual(2);
      }
      expect(smoothDiscordSentencePcm(result).length).toBe(result.length);
      if (speed === 1) expect(result).toBe(source);
    });
  }
  for (const speed of [0.5, 1.5]) {
    it(`flushes very short clips and digital silence at ${speed}`, async () => {
      const source = Buffer.alloc(4 * 48);
      const result = await applyDiscordTempo(source, speed);
      expect(result.length).toBe(Math.round(48 / speed) * 4); expect(result.every(v => v === 0)).toBe(true);
      const short = await applyDiscordTempo(tone(0.01), speed);
      expect(short.some(v => v !== 0)).toBe(true);
    });
    it(`preserves terminal speech energy at ${speed} rather than dropping the final processing window`, async () => {
      const source = tone(2);
      source.fill(0, 0, Math.floor(1.8 * 48_000) * 4);
      const output = await applyDiscordTempo(source, speed);
      let peak = 0;
      for (let offset = Math.max(0, output.length - 48_000 * 4 * 0.2 / speed); offset < output.length; offset += 4) peak = Math.max(peak, Math.abs(output.readInt16LE(offset)));
      expect(peak).toBeGreaterThan(10_000);
    });
  }
  it("rejects malformed input, invalid rates and output over the existing Opus limit", async () => {
    for (const rate of [NaN, Infinity, 0, 0.49, 1.51]) await expect(applyDiscordTempo(tone(0.01), rate)).rejects.toThrow("Speaking rate");
    await expect(applyDiscordTempo(Buffer.alloc(0))).rejects.toThrow("complete");
    await expect(applyDiscordTempo(Buffer.alloc(3), 0.75)).rejects.toThrow("complete");
    await expect(applyDiscordTempo(Buffer.alloc(48_000 * 4 * 61), 0.5)).rejects.toThrow("120 seconds");
  });
  it("provider stays at native1 and conversion applies the immutable snapshot exactly once, with no ffmpeg", async () => {
    resetDiscordTtsForTests(); vi.stubEnv("DEEPINFRA_API_KEY", "synthetic-test-key"); vi.stubEnv("FFMPEG_PATH", "/definitely-missing/ffmpeg");
    configureDiscordTts({ remoteEnabled: true, speaker: "Dennis", speed: 0.75, temperature: 0 });
    const source = tone(), wav = discordPcmToWav(source);
    let release!: (response: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { release = resolve; }));
    vi.stubGlobal("fetch", fetcher);
    const synthesis = synthesizeDiscordText("Synthetic rate verification.");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    configureDiscordTts({ speed: 1.5 });
    release(new Response(wav, { headers: { "content-type": "audio/wav" } }));
    const result = await synthesis;
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ speaking_rate: 1, voice: "Dennis", temperature: 0 });
    expect(result.playbackRate).toBe(0.75);
    const output = await convertAudioForDiscord(result.audio, result.format, result.playbackRate);
    expect(output.length).toBe(Math.round(source.length / 4 / 0.75) * 4);
    expect(frequency(output)).toBeGreaterThan(435); expect(frequency(output)).toBeLessThan(445);
    expect(result.audio).toEqual(wav); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("local fallback applies speed in espeak but receives no second tempo multiplier", async () => {
    resetDiscordTtsForTests();
    configureDiscordTts({ remoteEnabled: false, speed: 0.75 });
    const localPcm = Buffer.alloc(24_000 * 2);
    processes.spawn.mockImplementation((command: string) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.stdin.on("finish", () => { child.stdout.emit("data", command === "espeak-ng" ? Buffer.from("synthetic-wav") : localPcm); child.emit("close", 0); });
      return child;
    });
    const result = await synthesizeDiscordText("Synthetic fallback.");
    expect(processes.spawn.mock.calls[0][1]).toContain(String(Math.round(145 * 0.75)));
    expect(result).toMatchObject({ engine: "local-fallback", playbackRate: 1 });
    expect((await convertAudioForDiscord(result.audio, result.format, result.playbackRate)).length).toBe(48_000 * 4);
    expect(processes.spawn).toHaveBeenCalledTimes(2);
  });
});
