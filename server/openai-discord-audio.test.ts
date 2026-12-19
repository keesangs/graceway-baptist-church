import { afterEach, describe, expect, it, vi } from "vitest";
import OpusScript from "opusscript";
import { Worker } from "node:worker_threads";
import { AudioPlayerStatus, NoSubscriberBehavior, createAudioPlayer, entersState, type AudioResource } from "@discordjs/voice";
import { OpenaiDiscordAudio } from "./openaiDiscordAudio";
import { RELAY_PCM_BYTES } from "../shared/openaiDiscordRelay";

function tone(batch: number) {
  const pcm = Buffer.alloc(RELAY_PCM_BYTES);
  for (let frame = 0; frame < pcm.length / 4; frame++) {
    const sample = Math.round(Math.sin((batch * 9600 + frame) * 2 * Math.PI * 440 / 48_000) * 8000);
    pcm.writeInt16LE(sample, frame * 4);
    pcm.writeInt16LE(sample, frame * 4 + 2);
  }
  return pcm;
}
const owned: OpenaiDiscordAudio[] = [];
function audio(callback?: (resource: AudioResource) => void) {
  const onPlayable = vi.fn(callback ?? ((_resource: AudioResource) => undefined));
  const failure = vi.fn();
  const encoder = new OpenaiDiscordAudio({ onPlayable, onFailure: failure });
  owned.push(encoder);
  return { encoder, failure, onPlayable };
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(owned.splice(0).map(item => item.close()));
  vi.restoreAllMocks();
});

describe("OpenAI Discord continuous audio", () => {
  it("uses one persistent isolated encoder, exact 20ms packets and no per-batch padding/fades", async () => {
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    const { encoder, onPlayable, failure } = audio();
    await encoder.ready;
    const original = tone(0);
    await encoder.append(original);
    expect(onPlayable).not.toHaveBeenCalled();
    await encoder.append(tone(1));
    expect(onPlayable).toHaveBeenCalledTimes(1);
    expect(encoder.bufferedMs).toBe(400);
    expect(terminate).not.toHaveBeenCalled();
    expect(original.equals(tone(0))).toBe(true);
    const resource = encoder.resource!;
    expect(resource.edges).toHaveLength(0);
    const decoder = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
    let energy = 0;
    try {
      for (let index = 0; index < 20; index++) {
        const pcm = decoder.decode(resource.read()!);
        expect(pcm).toHaveLength(3840);
        for (let offset = 0; offset < pcm.length; offset += 2) energy += Math.abs(pcm.readInt16LE(offset));
      }
      expect(energy).toBeGreaterThan(1_000_000);
      expect(encoder.bufferedMs).toBe(0);
      expect(resource.playbackDuration).toBe(400);
      // A brief underrun is real decodable silence, not null/EOF; the same
      // resource resumes the next batch and no speech packet is dropped.
      expect(decoder.decode(resource.read()!)).toHaveLength(3840);
      expect(resource.ended).toBe(false);
      expect(resource.readable).toBe(true);
      expect(encoder.silenceFrames).toBe(1);
      await encoder.append(tone(2));
      for (let i = 0; i < 10; i++) expect(decoder.decode(resource.read()!)).toHaveLength(3840);
      expect(onPlayable).toHaveBeenCalledTimes(1);
      expect(failure).not.toHaveBeenCalled();
    } finally { decoder.delete(); }
    await encoder.close();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(resource.ended).toBe(true);
    expect(resource.read()).toBeNull();
    await expect(encoder.append(tone(3))).rejects.toThrow(/stopped/);
  });

  it("keeps the real timed player Playing over brief underflow and terminates sustained starvation", async () => {
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    const { encoder, failure } = audio(resource => player.play(resource));
    await encoder.ready;
    await encoder.append(tone(0));
    await encoder.append(tone(1));
    try {
      await entersState(player, AudioPlayerStatus.Playing, 2000);
      await vi.waitFor(() => expect(encoder.silenceFrames).toBeGreaterThan(0), { timeout: 1000 });
      expect(player.state.status).toBe(AudioPlayerStatus.Playing);
      expect(encoder.resource?.ended).toBe(false);
      const resource = encoder.resource;
      await encoder.append(tone(2));
      expect(encoder.resource).toBe(resource);
      await entersState(player, AudioPlayerStatus.Idle, 2500);
      expect(failure).toHaveBeenCalledWith("Discord relay audio stopped arriving.");
      expect(encoder.silenceFrames).toBeGreaterThanOrEqual(60);
      expect(resource?.ended).toBe(true);
    } finally { player.stop(true); }
  });

  it("fails closed on 1.2s backlog instead of dropping queued speech", async () => {
    const { encoder, failure } = audio();
    await encoder.ready;
    for (let index = 0; index < 6; index++) await encoder.append(tone(index));
    expect(encoder.bufferedMs).toBe(1200);
    await expect(encoder.append(tone(6))).rejects.toThrow(/backlog/);
    expect(failure).toHaveBeenCalledWith("Discord relay audio backlog exceeded the safe limit.");
    expect(encoder.bufferedMs).toBe(0);
    expect(encoder.resource?.ended).toBe(true);
  });

  it("bounds concurrent encoding batches and rejects malformed input", async () => {
    const { encoder, failure } = audio();
    await encoder.ready;
    const first = encoder.append(tone(0));
    const second = encoder.append(tone(1));
    const third = encoder.append(tone(2));
    const results = Promise.allSettled([first, second, third]);
    await expect(encoder.append(tone(3))).rejects.toThrow(/backlog/);
    expect((await results).every(result => result.status === "rejected")).toBe(true);
    expect(failure).toHaveBeenCalledTimes(1);
    const invalid = audio();
    await invalid.encoder.ready;
    await expect(invalid.encoder.append(Buffer.alloc(3840))).rejects.toThrow(/invalid/);
    expect(invalid.failure).toHaveBeenCalledTimes(1);
  });

  it("rejects a pending append on Stop and ignores late worker acknowledgements", async () => {
    const { encoder, onPlayable, failure } = audio();
    await encoder.ready;
    const pending = encoder.append(tone(0));
    const rejected = expect(pending).rejects.toThrow(/stopped/);
    const closure = encoder.close();
    expect(encoder.close()).toBe(closure);
    await rejected;
    await closure;
    expect(onPlayable).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
    expect(encoder.bufferedMs).toBe(0);
  });

  it("times out unacknowledged batches and safely handles unexpected worker exit", async () => {
    const { encoder, failure } = audio();
    await encoder.ready;
    const worker = (encoder as unknown as { worker: Worker }).worker;
    vi.spyOn(worker, "postMessage").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const pending = encoder.append(tone(0));
    const rejected = expect(pending).rejects.toThrow(/stopped/);
    await vi.advanceTimersByTimeAsync(2001);
    await rejected;
    expect(failure).toHaveBeenCalledWith("Discord relay audio encoding timed out.");
    vi.useRealTimers();
    await encoder.close();
    const exited = audio();
    await exited.encoder.ready;
    await (exited.encoder as unknown as { worker: Worker }).worker.terminate();
    await vi.waitFor(() => expect(exited.failure).toHaveBeenCalledWith("Discord relay encoder stopped unexpectedly."));
  });
});
