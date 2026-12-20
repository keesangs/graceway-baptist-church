import { TRANSLATION_MAX_SECONDS } from "./openaiTranslationPolicy";

export const RELAY_SAMPLE_RATE = 48_000;
export const RELAY_CHANNELS = 2;
export const RELAY_BATCH_MS = 200;
export const RELAY_PCM_BYTES = 38_400;
export const RELAY_BASE64_LENGTH = 51_200;
export const RELAY_MAX_UPLOAD_BATCHES = 3;
export const RELAY_UPLOAD_BODY_BYTES = 163_840;
export const RELAY_MAX_SECONDS = TRANSLATION_MAX_SECONDS;
export const RELAY_MAX_BATCHES = (RELAY_MAX_SECONDS * 1_000) / RELAY_BATCH_MS;
export type RelaySnapshot = {
  sessionId: string | null;
  phase: "idle" | "starting" | "buffering" | "streaming" | "stopped" | "error";
  message: string;
  bufferedMs: number;
  silenceFrames: number;
  receivedBatches: number;
};
