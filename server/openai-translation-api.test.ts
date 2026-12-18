import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appRouter } from "./routers";
import {
  getOpenaiTranslationStatus,
  resetOpenaiTranslationThrottleForTests,
} from "./openaiTranslation";
import type { TrpcContext } from "./_core/context";

const key = "synthetic-permanent-openai-key";
const secret = "ek_synthetic_ephemeral_secret";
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
  resetOpenaiTranslationThrottleForTests();
});

describe("OpenAI administrator browser pilot", () => {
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
      pilotMaxSeconds: 120,
      pricePerMinute: 0.034,
    });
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
  it("bounds session requests per admin and permits new requests after the window", async () => {
    for (let i = 0; i < 3; i++)
      await caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      });
    await expect(
      caller().openaiTranslation.createSession({
        acknowledgeAudioProcessing: true,
      })
    ).rejects.toThrow("three session requests");
    expect(fetcher).toHaveBeenCalledTimes(3);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 301_000);
    await caller().openaiTranslation.createSession({
      acknowledgeAudioProcessing: true,
    });
    vi.restoreAllMocks();
  });
  it("rejects overlapping credential requests without making a second upstream call", async () => {
    let resolve!: (response: Response) => void;
    fetcher.mockReturnValue(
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
  });
});
