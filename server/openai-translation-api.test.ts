import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appRouter } from "./routers";
import {
  getOpenaiTranslationStatus,
  resetOpenaiTranslationThrottleForTests,
  TRANSLATION_PILOT_SECONDS,
} from "./openaiTranslation";
import type { TrpcContext } from "./_core/context";
import {
  TRANSLATION_MAX_SECONDS,
  TRANSLATION_MAX_START_REQUESTS,
  TRANSLATION_START_LIMIT_MESSAGE,
  TRANSLATION_START_WINDOW_MS,
} from "../shared/openaiTranslationPolicy";

const key = "synthetic-permanent-openai-key";
// Synthetic mock credential, never issued by a provider.
const secret = "ek_synthetic_ephemeral_secret"; // pragma: allowlist secret
function ctx(role: "admin" | "user" | null): TrpcContext {
  return {
    user: role
      ? {
          id: 1,
          openId: "synthetic-admin",
          name: "Test",
          email: null,
          loginMethod: "test",
          role,
          createdAt: new Date(),
          updatedAt: new Date(),
          lastSignedIn: new Date(),
        }
      : null,
    req: { headers: {} } as TrpcContext["req"],
    res: { setHeader: vi.fn() } as unknown as TrpcContext["res"],
  };
}
const body = () => ({
  value: secret,
  expires_at: Math.floor(Date.now() / 1000) + 60,
  session: {
    model: "gpt-realtime-translate",
    type: "translation",
    audio: { output: { language: "en" } },
  },
});
const caller = () => appRouter.createCaller(ctx("admin"));
let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetOpenaiTranslationThrottleForTests();
  vi.stubEnv("GRACEWAY_OPENAI_API_KEY", key);
  fetcher = vi
    .fn()
    .mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify(body())))
    );
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetOpenaiTranslationThrottleForTests();
});

describe("OpenAI administrator browser translation", () => {
  for (const role of [null, "user"] as const)
    it(`denies status and credentials to ${role}`, async () => {
      const client = appRouter.createCaller(ctx(role));
      await expect(client.openaiTranslation.status()).rejects.toThrow();
      await expect(
        client.openaiTranslation.createSession({
          acknowledgeAudioProcessing: true,
        })
      ).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
    });
  it("returns only presence metadata with no-store and no network call", async () => {
    const context = ctx("admin");
    const result = await appRouter
      .createCaller(context)
      .openaiTranslation.status();
    expect(result).toEqual({
      configured: true,
      model: "gpt-realtime-translate",
      targetLanguage: "en",
      pilotMaxSeconds: TRANSLATION_MAX_SECONDS,
      pricePerMinute: 0.034,
    });
    expect(TRANSLATION_PILOT_SECONDS).toBe(60 * 60);
    expect(context.res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "private, no-store"
    );
    expect(JSON.stringify(result)).not.toContain(key);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("uses only the project-specific key and does not fall back to a sandbox credential", async () => {
    vi.stubEnv("GRACEWAY_OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "unrelated-sandbox-key");
    expect(getOpenaiTranslationStatus().configured).toBe(false);
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toThrow("not configured");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("requires explicit acknowledgement and rejects injected model/endpoint fields", async () => {
    for (const input of [
      { acknowledgeAudioProcessing: false },
      { acknowledgeAudioProcessing: true, model: "other" },
      { acknowledgeAudioProcessing: true, endpoint: "https://evil.test" },
    ]) {
      await expect(
        caller().openaiTranslation.createSession(input as never)
      ).rejects.toThrow();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("mints only a 60-second English translation credential with fixed upstream and safe identity", async () => {
    const context = ctx("admin");
    const result = await appRouter
      .createCaller(context)
      .openaiTranslation.createSession({ acknowledgeAudioProcessing: true });
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe(
      "https://api.openai.com/v1/realtime/translations/client_secrets"
    );
    expect(options.headers.Authorization).toBe(`Bearer ${key}`);
    expect(options.headers["OpenAI-Safety-Identifier"]).toMatch(
      /^[a-f0-9]{64}$/
    );
    expect(options.redirect).toBe("error");
    expect(JSON.parse(options.body)).toEqual({
      expires_after: { anchor: "created_at", seconds: 60 },
      session: {
        model: "gpt-realtime-translate",
        audio: { output: { language: "en" } },
      },
    });
    expect(result.clientSecret).toBe(secret);
    expect(result.pilotMaxSeconds).toBe(TRANSLATION_MAX_SECONDS);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(result).not.toHaveProperty("session");
    expect(context.res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "private, no-store"
    );
  });
  for (const code of [401, 403, 404, 429, 500])
    it(`sanitizes provider ${code} without reflecting raw token/body`, async () => {
      fetcher.mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { message: `${key} ${secret} sensitive-source` },
          }),
          { status: code }
        )
      );
      try {
        await caller().openaiTranslation.createSession({
          acknowledgeAudioProcessing: true,
        });
        throw new Error("expected rejection");
      } catch (error) {
        expect((error as Error).message).not.toContain(key);
        expect((error as Error).message).not.toContain(secret);
        expect((error as Error).message).not.toContain("sensitive-source");
        expect((error as Error).message).toMatch(/OpenAI|project/);
      }
    });
  for (const invalid of [
    "expired",
    "wrong-model",
    "wrong-language",
    "oversized",
    "malformed",
  ])
    it(`rejects ${invalid} response`, async () => {
      const value = body();
      if (invalid === "expired") value.expires_at = 1;
      if (invalid === "wrong-model") value.session.model = "other";
      if (invalid === "wrong-language")
        value.session.audio.output.language = "es";
      fetcher.mockResolvedValue(
        new Response(
          invalid === "oversized"
            ? "x".repeat(70_000)
            : invalid === "malformed"
              ? "not JSON"
              : JSON.stringify(value)
        )
      );
      await expect(
        caller().openaiTranslation.createSession({
          acknowledgeAudioProcessing: true,
        })
      ).rejects.toThrow(/OpenAI/);
    });
  it("admits requests four through twenty, rejects twenty-one, and resets exactly at the fixed five-minute boundary", async () => {
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    expect(TRANSLATION_MAX_START_REQUESTS).toBe(20);
    for (let i = 0; i < TRANSLATION_MAX_START_REQUESTS; i++) {
      clock.mockReturnValue(start + i * 1_000);
      await expect(
        caller().openaiTranslation.createSession({
          acknowledgeAudioProcessing: true,
        })
      ).resolves.toMatchObject({ pilotMaxSeconds: TRANSLATION_MAX_SECONDS });
    }
    clock.mockReturnValue(start + TRANSLATION_START_WINDOW_MS - 1);
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: TRANSLATION_START_LIMIT_MESSAGE,
    });
    expect(fetcher).toHaveBeenCalledTimes(TRANSLATION_MAX_START_REQUESTS);
    clock.mockReturnValue(start + TRANSLATION_START_WINDOW_MS);
    await caller().openaiTranslation.createSession({
      acknowledgeAudioProcessing: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(TRANSLATION_MAX_START_REQUESTS + 1);
  });
  it("counts admitted provider failures toward the same twenty-request allowance", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    fetcher.mockImplementation(() =>
      Promise.resolve(new Response("private provider failure", { status: 500 }))
    );
    for (let i = 0; i < TRANSLATION_MAX_START_REQUESTS; i++)
      await expect(
        caller().openaiTranslation.createSession({
          acknowledgeAudioProcessing: true,
        })
      ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: TRANSLATION_START_LIMIT_MESSAGE,
    });
    expect(fetcher).toHaveBeenCalledTimes(TRANSLATION_MAX_START_REQUESTS);
  });
  it("rejects overlapping credential requests without an upstream call or consuming another admission", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    let resolve!: (response: Response) => void;
    fetcher.mockReturnValueOnce(
      new Promise<Response>(done => {
        resolve = done;
      })
    );
    const first = caller().openaiTranslation.createSession({
      acknowledgeAudioProcessing: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toThrow("already in progress");
    resolve(new Response(JSON.stringify(body())));
    await first;
    expect(fetcher).toHaveBeenCalledTimes(1);
    for (let i = 1; i < TRANSLATION_MAX_START_REQUESTS; i++)
      await caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      });
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: TRANSLATION_START_LIMIT_MESSAGE,
    });
    expect(fetcher).toHaveBeenCalledTimes(TRANSLATION_MAX_START_REQUESTS);
  });
  it("keeps an in-flight request exclusive even after its fixed window expires", async () => {
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let resolve!: (response: Response) => void;
    fetcher.mockReturnValueOnce(
      new Promise<Response>(done => {
        resolve = done;
      })
    );
    const first = caller().openaiTranslation.createSession({
      acknowledgeAudioProcessing: true,
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    clock.mockReturnValue(start + TRANSLATION_START_WINDOW_MS);
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    resolve(new Response(JSON.stringify(body())));
    await first;
    await caller().openaiTranslation.createSession({
      acknowledgeAudioProcessing: true,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
