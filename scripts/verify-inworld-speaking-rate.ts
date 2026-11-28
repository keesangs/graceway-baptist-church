/** Off-channel rate diagnostic: at most ONE short paid TTS request, or zero
 * with GRACEWAY_RATE_AUDIT_INPUT_WAV. No DB writes, bot login or playback.
 * Run: node --env-file=.env --import tsx scripts/verify-inworld-speaking-rate.ts
 * All audio stays outside the public repository. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { createHash } from "node:crypto";
import { configureDiscordTts, convertAudioForDiscord, synthesizeDiscordText } from "../server/discordTts";
import { discordPcmToWav } from "../server/discordAudio";

const output = resolve(process.env.GRACEWAY_RATE_AUDIT_OUTPUT || "/tmp/graceway-speaking-rate-corrected");
const inside = relative(process.cwd(), output);
if (!inside.startsWith("..") && !inside.startsWith("/")) throw Error("Diagnostic audio output must be outside the public project repository.");
const text = "Welcome to Graceway Baptist Church. We are thankful to worship together today. Please take a moment to listen carefully as we prepare our hearts for the message.";
const voice = "Dennis";
// This applies only to the diagnostic process and prevents a preferences read.
configureDiscordTts({ remoteEnabled: true, speaker: voice, speed: 1, temperature: 0 });
const fixture = process.env.GRACEWAY_RATE_AUDIT_INPUT_WAV;
let source: Buffer;
let latencyMs: number | null = null;
if (fixture) source = await readFile(resolve(fixture));
else {
  const baseline = await synthesizeDiscordText(text, { speaker: voice, speed: 1, temperature: 0, instruct: "" });
  if (baseline.engine !== "deepinfra-inworld") throw Error("Remote synthesis failed; do not measure fallback as Inworld.");
  source = baseline.audio; latencyMs = baseline.latencyMs;
}
await mkdir(output, { recursive: true });
const nativePcm = await convertAudioForDiscord(source, "wav", 1);
const nativeDurationMs = nativePcm.length / 192;
const sourceHash = createHash("sha256").update(source).digest("hex");
await writeFile(resolve(output, "native-provider.wav"), source);
const measurements = [];
for (const speed of [0.75, 1, 1.1, 1.5]) {
  const started = performance.now();
  const pcm = await convertAudioForDiscord(source, "wav", speed);
  const result = { requestedRate: speed, appliedRate: speed, nativeDurationMs: Math.round(nativeDurationMs), durationMs: Math.round(pcm.length / 192), expectedFrames: Math.round(nativePcm.length / 4 / speed), actualFrames: pcm.length / 4, tempoProcessingMs: Math.round(performance.now() - started) };
  if (result.actualFrames !== result.expectedFrames) throw Error("Duration did not match requested rate.");
  measurements.push(result);
  await writeFile(resolve(output, `dennis-rate-${speed}.wav`), discordPcmToWav(pcm));
  console.log(JSON.stringify(result));
}
if (createHash("sha256").update(source).digest("hex") !== sourceHash) throw Error("Provider source was mutated.");
await writeFile(resolve(output, "measurements.json"), JSON.stringify({ measuredAt: new Date().toISOString(), text: fixture ? undefined : text, voice, temperature: 0, providerRate: 1, providerSha256: sourceHash, requestCount: fixture ? 0 : 1, latencyMs, note: "Native provider output plus application WSOLA once; no preferences save or Discord speech.", measurements }, null, 2) + "\n");
console.log("Completed off-channel comparison; no bot started or persistent settings changed.");
