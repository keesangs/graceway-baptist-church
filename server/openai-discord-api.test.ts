import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { TrpcContext } from "./_core/context";
const runtime = vi.hoisted(() => ({
  begin: vi.fn(),
  append: vi.fn(),
  stop: vi.fn(),
  status: vi.fn(),
}));
vi.mock("./discordBot", () => ({
  beginOpenaiDiscordRelay: runtime.begin,
  appendOpenaiDiscordRelay: runtime.append,
  stopOpenaiDiscordRelay: runtime.stop,
  getOpenaiDiscordRelayStatus: runtime.status,
}));
import { openaiTranslationRouter } from "./openaiTranslationRouter";
const sessionId = "9c9e1ffd-611f-4330-9ab7-b7daf56e2a21";
function context(
  role: "admin" | "user" | null = "admin",
  headers: Record<string, string> = {}
): TrpcContext {
  return {
    user: role ? ({ id: 7, role } as TrpcContext["user"]) : null,
    req: { headers } as TrpcContext["req"],
    res: { setHeader: vi.fn() } as unknown as TrpcContext["res"],
  };
}
const input = () => ({
  sessionId,
  sequence: 0,
  pcmBase64: Buffer.alloc(38400).toString("base64"),
});
beforeEach(() => {
  for (const fn of Object.values(runtime))
    fn.mockReset().mockReturnValue({
      sessionId,
      phase: "buffering",
      message: "Ready",
      bufferedMs: 0,
      silenceFrames: 0,
      receivedBatches: 0,
    });
});
describe("administrator Discord audio ingress", () => {
  for (const role of [null, "user"] as const)
    it(`rejects all relay operations for ${role}`, async () => {
      const caller = openaiTranslationRouter.createCaller(context(role));
      await expect(
        caller.beginRelay({ sessionId, acknowledgeDiscordBroadcast: true })
      ).rejects.toThrow();
      await expect(caller.appendRelay(input())).rejects.toThrow();
      await expect(caller.stopRelay({ sessionId })).rejects.toThrow();
      await expect(caller.relayStatus()).rejects.toThrow();
      expect(runtime.begin).not.toHaveBeenCalled();
      expect(runtime.append).not.toHaveBeenCalled();
      expect(runtime.stop).not.toHaveBeenCalled();
    });
  it("requires explicit broadcast consent and rejects unknown controls", async () => {
    const caller = openaiTranslationRouter.createCaller(context());
    for (const bad of [
      { sessionId },
      { sessionId, acknowledgeDiscordBroadcast: false },
      { sessionId, acknowledgeDiscordBroadcast: true, channelId: "other" },
    ])
      await expect(caller.beginRelay(bad as never)).rejects.toThrow();
    expect(runtime.begin).not.toHaveBeenCalled();
  });
  it("passes authenticated owner and exact PCM only, and sets no-store", async () => {
    const ctx = context();
    const caller = openaiTranslationRouter.createCaller(ctx);
    await caller.beginRelay({ sessionId, acknowledgeDiscordBroadcast: true });
    await caller.appendRelay(input());
    await caller.stopRelay({ sessionId });
    await caller.relayStatus();
    expect(runtime.begin).toHaveBeenCalledWith(7, sessionId);
    expect(runtime.append).toHaveBeenCalledWith(
      7,
      sessionId,
      0,
      Buffer.alloc(38400)
    );
    expect(runtime.stop).toHaveBeenCalledWith(7, sessionId);
    expect(runtime.status).toHaveBeenCalledWith(7);
    expect(ctx.res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "private, no-store"
    );
  });
  it("rejects oversized, short, malformed, padded, out-of-range and extra-field batches", async () => {
    const caller = openaiTranslationRouter.createCaller(context());
    for (const bad of [
      { ...input(), pcmBase64: "a" },
      { ...input(), pcmBase64: "a".repeat(51201) },
      { ...input(), pcmBase64: "!".repeat(51200) },
      { ...input(), pcmBase64: "=".repeat(51200) },
      { ...input(), sequence: -1 },
      { ...input(), sequence: 600 },
      { ...input(), sequence: 0.5 },
      { ...input(), targetLanguage: "ko" },
      { ...input(), sessionId: "not-a-uuid" },
    ])
      await expect(caller.appendRelay(bad as never)).rejects.toThrow();
    expect(runtime.append).not.toHaveBeenCalled();
  });
  it("rejects cross-site requests even with an administrator cookie", async () => {
    const caller = openaiTranslationRouter.createCaller(
      context("admin", { "sec-fetch-site": "cross-site" })
    );
    await expect(
      caller.beginRelay({ sessionId, acknowledgeDiscordBroadcast: true })
    ).rejects.toThrow("own administrator tab");
    expect(runtime.begin).not.toHaveBeenCalled();
  });
  it("does not reflect arbitrary runtime/provider/audio errors", async () => {
    runtime.append.mockRejectedValue(
      new TRPCError({
        code: "BAD_REQUEST",
        message: "private-provider-payload-and-token",
      })
    );
    await expect(
      openaiTranslationRouter.createCaller(context()).appendRelay(input())
    ).rejects.toThrow("invalid or out-of-order");
    try {
      await openaiTranslationRouter
        .createCaller(context())
        .appendRelay(input());
    } catch (error) {
      expect(String(error)).not.toContain("private-provider");
    }
  });
});
