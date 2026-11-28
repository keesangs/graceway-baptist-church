import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const MAX_FRAMES = 48_000 * 120;
// Embedded worker survives the production single-file ESM build. Import the
// installed, unmodified MPL-2.0 core; no browser, native binary or TS loader.
const tempoWorker = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  try {
    const { Stretch } = await import(workerData.coreUrl);
    const pcm = Buffer.from(workerData.pcm.buffer, workerData.pcm.byteOffset, workerData.pcm.byteLength);
    const frames = pcm.length / 4;
    const processor = new Stretch({ sampleRate: 48000, createBuffers: true });
    processor.tempo = workerData.speed;
    // WSOLA uses original sample periods, not resampling, preserving pitch.
    // Lookahead must be flushed even for clips shorter than a processing window.
    const paddingFrames = processor.sampleReq * 3;
    const result = Buffer.alloc(workerData.targetFrames * 4);
    const output = new Float32Array(4096 * 2);
    let written = 0;
    // Keep Float32/FIFO working memory bounded instead of retaining whole-clip
    // float copies in the small Reserved process. Only final PCM is buffered.
    for (let start = 0; start < frames + paddingFrames && written < workerData.targetFrames; start += 4096) {
      const count = Math.min(4096, frames + paddingFrames - start);
      const input = new Float32Array(count * 2);
      for (let i = 0; i < count * 2 && start * 2 + i < frames * 2; i++) input[i] = pcm.readInt16LE((start * 2 + i) * 2) / 32768;
      processor.inputBuffer.putSamples(input);
      processor.process();
      while (processor.outputBuffer.frameCount && written < workerData.targetFrames) {
        const available = Math.min(4096, processor.outputBuffer.frameCount, workerData.targetFrames - written);
        processor.outputBuffer.extract(output, 0, available);
        for (let i = 0; i < available * 2; i++) {
          if (!Number.isFinite(output[i])) throw Error('Tempo processor returned invalid samples');
          result.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(output[i] * 32768))), written * 4 + i * 2);
        }
        processor.outputBuffer.receive(available);
        written += available;
      }
    }
    if (written !== workerData.targetFrames) throw Error('Tempo processor returned incomplete audio');
    parentPort.postMessage({ pcm: result }, [result.buffer]);
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
})();
`;

/** Apply exactly one pitch-preserving multiplier to native-rate 48kHz stereo.
 * Speed 1 is bit-identical and allocates no worker. Bounds match Opus limits. */
export function applyDiscordTempo(pcm: Buffer, speed = 1): Promise<Buffer> {
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 1.5) return Promise.reject(new Error("Speaking rate must be between 0.5 and 1.5."));
  if (!pcm.length || pcm.length % 4) return Promise.reject(new Error("Tempo input must contain complete 48 kHz stereo samples"));
  const targetFrames = Math.max(1, Math.round(pcm.length / 4 / speed));
  if (pcm.length / 4 > MAX_FRAMES || targetFrames > MAX_FRAMES) return Promise.reject(new Error("Rate-adjusted Discord audio exceeds 120 seconds; use a shorter paragraph or faster rate."));
  if (speed === 1) return Promise.resolve(pcm);
  const coreUrl = pathToFileURL(createRequire(import.meta.url).resolve("@soundtouchjs/core")).href;
  return new Promise((resolve, reject) => {
    const worker = new Worker(tempoWorker, { eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192 }, workerData: { pcm, speed, targetFrames, coreUrl } });
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("Speaking rate audio processing timed out")), 30_000);
    function finish(error?: Error, result?: Buffer) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      void worker.terminate();
      if (error) reject(error); else resolve(result!);
    }
    worker.once("message", (message: { error?: string; pcm?: Uint8Array }) => {
      if (message.error) return finish(new Error(message.error));
      if (!message.pcm || message.pcm.length !== targetFrames * 4) return finish(new Error("Tempo worker returned incomplete audio"));
      finish(undefined, Buffer.from(message.pcm));
    });
    worker.once("error", error => finish(error));
    worker.once("exit", code => { if (!settled) finish(new Error(`Tempo worker exited before returning audio (${code})`)); });
  });
}
