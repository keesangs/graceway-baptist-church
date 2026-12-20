import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  TRANSLATION_MAX_SECONDS,
  TRANSLATION_MAX_START_REQUESTS,
  TRANSLATION_START_LIMIT_MESSAGE,
  TRANSLATION_START_WINDOW_MS,
} from "../shared/openaiTranslationPolicy";

export const OPENAI_TRANSLATION_MODEL = "gpt-realtime-translate" as const;
// Keep the existing response field and import compatible; this is a local cap,
// not a guarantee that an upstream translation session lasts this long.
export const TRANSLATION_PILOT_SECONDS = TRANSLATION_MAX_SECONDS;
const TOKEN_URL =
  "https://api.openai.com/v1/realtime/translations/client_secrets";
const grants = new Map<
  string,
  { attempts: number; until: number; pending: boolean }
>();
const tokenResponse = z.object({
  value: z.string().min(8).max(4096).startsWith("ek_"),
  expires_at: z.number().int().positive(),
  session: z.object({
    model: z.literal(OPENAI_TRANSLATION_MODEL),
    type: z.literal("translation"),
    audio: z.object({ output: z.object({ language: z.literal("en") }) }),
  }),
});

export function getOpenaiTranslationStatus() {
  return {
    configured: Boolean(process.env.GRACEWAY_OPENAI_API_KEY?.trim()),
    model: OPENAI_TRANSLATION_MODEL,
    targetLanguage: "en" as const,
    pilotMaxSeconds: TRANSLATION_PILOT_SECONDS,
    pricePerMinute: 0.034,
  };
}

/** In-memory admission only. No keys, audio or transcripts are retained here. */
export async function createOpenaiTranslationSession(userId: number) {
  const key = process.env.GRACEWAY_OPENAI_API_KEY?.trim();
  if (!key)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "OpenAI API key is not configured. Add GRACEWAY_OPENAI_API_KEY through the project secret settings.",
    });
  const identity = createHash("sha256")
    .update(`graceway-translation-admin:${userId}`)
    .digest("hex");
  const now = Date.now();
  grants.forEach((grant, id) => {
    if (grant.until <= now && !grant.pending) grants.delete(id);
  });
  let grant = grants.get(identity);
  if (grant?.pending)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "A translation session request is already in progress. Wait before trying again.",
    });
  if (!grant || grant.until <= now) {
    if (grants.size >= 512 && !grant)
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message:
          "Translation session requests are busy. Please try again later.",
      });
    grant = { attempts: 0, until: now + TRANSLATION_START_WINDOW_MS, pending: false };
    grants.set(identity, grant);
  }
  if (grant.attempts >= TRANSLATION_MAX_START_REQUESTS)
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: TRANSLATION_START_LIMIT_MESSAGE,
    });
  grant.attempts += 1;
  grant.pending = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "OpenAI-Safety-Identifier": identity,
      },
      body: JSON.stringify({
        expires_after: { anchor: "created_at", seconds: 60 },
        session: {
          model: OPENAI_TRANSLATION_MODEL,
          audio: { output: { language: "en" } },
        },
      }),
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      const message =
        response.status === 401
          ? "OpenAI rejected the API key. Check the project key in secret settings."
          : response.status === 403 || response.status === 404
            ? "This OpenAI project cannot access gpt-realtime-translate. Check model access and API billing."
            : response.status === 429
              ? "OpenAI quota or rate limit was reached. Check API billing and try again later."
              : "OpenAI could not create the translation session. Please try again later.";
      throw new TRPCError({ code: "BAD_GATEWAY", message });
    }
    // Bound upstream JSON without logging or retaining its token/session object.
    const reader = response.body?.getReader();
    if (!reader) throw new Error("empty");
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > 65_536) {
          await reader.cancel();
          throw new Error("oversized");
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    const parsed = tokenResponse.safeParse(
      JSON.parse(Buffer.concat(chunks).toString("utf8"))
    );
    const epoch = Math.floor(Date.now() / 1000);
    if (
      !parsed.success ||
      parsed.data.expires_at <= epoch ||
      parsed.data.expires_at > epoch + 90
    ) {
      throw new TRPCError({
        code: "BAD_GATEWAY",
        message:
          "OpenAI returned an invalid or expired translation credential. Please start a new trial.",
      });
    }
    return {
      clientSecret: parsed.data.value,
      expiresAt: parsed.data.expires_at,
      model: OPENAI_TRANSLATION_MODEL,
      targetLanguage: "en" as const,
      pilotMaxSeconds: TRANSLATION_PILOT_SECONDS,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({
      code: "BAD_GATEWAY",
      message: controller.signal.aborted
        ? "OpenAI session request timed out. Please try again."
        : "OpenAI session request failed. Check the connection and try again.",
    });
  } finally {
    clearTimeout(timeout);
    grant.pending = false;
  }
}

/** Unit tests use synthetic provider responses; never call this from application routes. */
export function resetOpenaiTranslationThrottleForTests() {
  grants.clear();
}
