import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { TrpcContext } from "./_core/context";
import {
  RELAY_MAX_BATCHES,
  RELAY_MAX_UPLOAD_BATCHES,
  RELAY_PCM_BYTES,
  RELAY_UPLOAD_BODY_BYTES,
} from "../shared/openaiDiscordRelay";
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
const batch = (sequence = 0) => ({
  sequence,
  pcmBase64: Buffer.alloc(RELAY_PCM_BYTES, sequence % 256).toString("base64"),
});
const input = () => ({ sessionId, ...batch() });
const group = (count = 3, start = 0) => ({
  sessionId,
  batches: Array.from({ length: count }, (_, index) => batch(start + index)),
});
const snapshot = (receivedBatches = 0) => ({
  sessionId,
  phase: "buffering" as const,
  message: "Ready",
  bufferedMs: receivedBatches * 200,
  silenceFrames: 0,
  receivedBatches,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
beforeEach(() => {
  for (const fn of Object.values(runtime))
    fn.mockReset().mockReturnValue(snapshot());
});
describe("administrator Discord audio ingress", () => {
  it("exports bounded upload constants", () => {
    expect(RELAY_MAX_UPLOAD_BATCHES).toBe(3);
    expect(RELAY_UPLOAD_BODY_BYTES).toBe(163840);
    expect(RELAY_MAX_BATCHES).toBe(18_000);
  });
  for (const role of [null, "user"] as const)
    it(`rejects all relay operations for ${role}`, async () => {
      const caller = openaiTranslationRouter.createCaller(context(role));
      await expect(
        caller.beginRelay({ sessionId, acknowledgeDiscordBroadcast: true })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller.appendRelay(input())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(caller.appendRelayBatches(group())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(caller.stopRelay({ sessionId })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(caller.relayStatus()).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      for (const fn of Object.values(runtime))
        expect(fn).not.toHaveBeenCalled();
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
  it("keeps the original append API, authenticated owner, exact PCM and no-store", async () => {
    const ctx = context();
    const caller = openaiTranslationRouter.createCaller(ctx);
    await caller.beginRelay({ sessionId, acknowledgeDiscordBroadcast: true });
    const result = await caller.appendRelay(input());
    await caller.stopRelay({ sessionId });
    await caller.relayStatus();
    expect(result).toEqual(snapshot());
    expect(runtime.begin).toHaveBeenCalledWith(7, sessionId);
    expect(runtime.append).toHaveBeenCalledWith(
      7,
      sessionId,
      0,
      Buffer.alloc(RELAY_PCM_BYTES)
    );
    expect(runtime.stop).toHaveBeenCalledWith(7, sessionId);
    expect(runtime.status).toHaveBeenCalledWith(7);
    expect(ctx.res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "private, no-store"
    );
  });
  it("rejects oversized, short, malformed, padded, out-of-range and extra-field single batches", async () => {
    const caller = openaiTranslationRouter.createCaller(context());
    for (const bad of [
      { ...input(), pcmBase64: "a" },
      { ...input(), pcmBase64: "a".repeat(51201) },
      { ...input(), pcmBase64: "!".repeat(51200) },
      { ...input(), pcmBase64: "=".repeat(51200) },
      { ...input(), sequence: -1 },
      { ...input(), sequence: RELAY_MAX_BATCHES },
      { ...input(), sequence: 0.5 },
      { ...input(), targetLanguage: "ko" },
      { ...input(), sessionId: "not-a-uuid" },
    ])
      await expect(caller.appendRelay(bad as never)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    expect(runtime.append).not.toHaveBeenCalled();
  });
  it.each([600, RELAY_MAX_BATCHES - 1])("accepts single sequence %i beyond the old pilot boundary", async sequence => {
    await openaiTranslationRouter.createCaller(context()).appendRelay({ sessionId, ...batch(sequence) });
    expect(runtime.append).toHaveBeenCalledWith(7, sessionId, sequence, Buffer.alloc(RELAY_PCM_BYTES, sequence % 256));
  });
  it("rejects cross-site requests for every relay operation even with an administrator cookie", async () => {
    const ctx = context("admin", { "sec-fetch-site": "cross-site" });
    const caller = openaiTranslationRouter.createCaller(ctx);
    const calls = [
      caller.beginRelay({ sessionId, acknowledgeDiscordBroadcast: true }),
      caller.appendRelay(input()),
      caller.appendRelayBatches(group()),
      caller.stopRelay({ sessionId }),
      caller.relayStatus(),
    ];
    for (const call of calls)
      await expect(call).rejects.toThrow("own administrator tab");
    for (const fn of Object.values(runtime)) expect(fn).not.toHaveBeenCalled();
    expect(ctx.res.setHeader).toHaveBeenCalledWith(
      "Cache-Control",
      "private, no-store"
    );
  });
  it("does not reflect arbitrary runtime/provider/audio errors in the original API", async () => {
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

describe("bounded grouped Discord audio appends", () => {
  for (const count of [1, 2, 3])
    it(`awaits ${count} ordered runtime calls and returns only the final owned snapshot`, async () => {
      const ctx = context("admin", { "sec-fetch-site": "same-site" });
      const start = RELAY_MAX_BATCHES - count;
      runtime.append.mockImplementation(async (_owner, _id, sequence) =>
        snapshot(sequence + 1)
      );
      const result = await openaiTranslationRouter
        .createCaller(ctx)
        .appendRelayBatches(group(count, start));
      expect(runtime.append).toHaveBeenCalledTimes(count);
      for (let index = 0; index < count; index += 1)
        expect(runtime.append).toHaveBeenNthCalledWith(
          index + 1,
          7,
          sessionId,
          start + index,
          Buffer.alloc(RELAY_PCM_BYTES, (start + index) % 256)
        );
      expect(result).toEqual(snapshot(RELAY_MAX_BATCHES));
      expect(runtime.status).not.toHaveBeenCalled();
      expect(ctx.res.setHeader).toHaveBeenCalledWith(
        "Cache-Control",
        "private, no-store"
      );
    });
  it("never starts the next runtime append until the prior acknowledgement", async () => {
    const first = deferred<ReturnType<typeof snapshot>>();
    const second = deferred<ReturnType<typeof snapshot>>();
    runtime.append
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(snapshot(3));
    const pending = openaiTranslationRouter
      .createCaller(context())
      .appendRelayBatches(group());
    await vi.waitFor(() => expect(runtime.append).toHaveBeenCalledTimes(1));
    first.resolve(snapshot(1));
    await vi.waitFor(() => expect(runtime.append).toHaveBeenCalledTimes(2));
    second.resolve(snapshot(2));
    await expect(pending).resolves.toEqual(snapshot(3));
    expect(runtime.append.mock.calls.map(call => call[2])).toEqual([0, 1, 2]);
  });

  const invalidGroups: [string, unknown][] = [
    ["missing input", undefined],
    ["null input", null],
    ["missing session", { batches: [batch()] }],
    ["invalid UUID", { ...group(), sessionId: "not-a-uuid" }],
    ["unknown root field", { ...group(), channelId: "other" }],
    ["legacy root sequence", { ...group(), sequence: 0 }],
    ["missing batches", { sessionId }],
    ["non-array batches", { sessionId, batches: batch() }],
    ["empty group", group(0)],
    ["four batches", group(4)],
    ["duplicate sequence", { sessionId, batches: [batch(0), batch(0)] }],
    ["gap sequence", { sessionId, batches: [batch(0), batch(2)] }],
    ["descending sequence", { sessionId, batches: [batch(1), batch(0)] }],
  ];
  const invalidLastBatches: [string, unknown][] = [
    ["negative sequence", { ...batch(2), sequence: -1 }],
    [`sequence ${RELAY_MAX_BATCHES}`, batch(RELAY_MAX_BATCHES)],
    ["fractional sequence", { ...batch(2), sequence: 2.5 }],
    ["string sequence", { ...batch(2), sequence: "2" }],
    ["NaN sequence", { ...batch(2), sequence: Number.NaN }],
    ["infinite sequence", { ...batch(2), sequence: Number.POSITIVE_INFINITY }],
    ["missing sequence", { pcmBase64: batch(2).pcmBase64 }],
    ["duplicate last sequence", batch(1)],
    ["nonconsecutive last sequence", batch(3)],
    ["extra batch control", { ...batch(2), targetLanguage: "ko" }],
    ["extra batch session", { ...batch(2), sessionId }],
    ["missing PCM", { sequence: 2 }],
    ["non-string PCM", { ...batch(2), pcmBase64: 51200 }],
    [
      "short PCM",
      { ...batch(2), pcmBase64: Buffer.alloc(38397).toString("base64") },
    ],
    [
      "long PCM",
      { ...batch(2), pcmBase64: Buffer.alloc(38403).toString("base64") },
    ],
    ["invalid base64", { ...batch(2), pcmBase64: "!".repeat(51200) }],
    ["padded base64", { ...batch(2), pcmBase64: "A".repeat(51199) + "=" }],
    ["whitespace base64", { ...batch(2), pcmBase64: "A".repeat(51199) + "\n" }],
    ["URL-safe base64", { ...batch(2), pcmBase64: "-".repeat(51200) }],
    ["null batch", null],
  ];
  for (const [name, bad] of invalidGroups)
    it(`rejects ${name} before any runtime append`, async () => {
      const ctx = context();
      await expect(
        openaiTranslationRouter
          .createCaller(ctx)
          .appendRelayBatches(bad as never)
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(runtime.append).not.toHaveBeenCalled();
      expect(ctx.res.setHeader).toHaveBeenCalledWith(
        "Cache-Control",
        "private, no-store"
      );
    });
  for (const [name, bad] of invalidLastBatches)
    it(`rejects the entire group with ${name} in its last batch before any runtime append`, async () => {
      await expect(
        openaiTranslationRouter.createCaller(context()).appendRelayBatches({
          sessionId,
          batches: [batch(0), batch(1), bad],
        } as never)
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(runtime.append).not.toHaveBeenCalled();
    });
  it("rejects a group whose final consecutive sequence exceeds the session limit before the first call", async () => {
    await expect(
      openaiTranslationRouter
        .createCaller(context())
        .appendRelayBatches(group(3, RELAY_MAX_BATCHES - 2))
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(runtime.append).not.toHaveBeenCalled();
  });
  for (const failureIndex of [0, 1, 2])
    it(`stops at failed runtime append ${failureIndex + 1} without later calls or retries`, async () => {
      runtime.append.mockImplementation(async (_owner, _id, sequence) => {
        if (sequence === failureIndex)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "private-provider-payload-and-token",
          });
        return snapshot(sequence + 1);
      });
      const error = await openaiTranslationRouter
        .createCaller(context())
        .appendRelayBatches(group())
        .catch(error => error);
      expect(error).toMatchObject({ code: "BAD_REQUEST" });
      expect(String(error)).toContain("invalid or out-of-order");
      expect(String(error)).not.toContain("private-provider");
      expect(runtime.append.mock.calls.map(call => call[2])).toEqual(
        Array.from({ length: failureIndex + 1 }, (_, index) => index)
      );
      expect(runtime.status).not.toHaveBeenCalled();
    });
  it("does not append remaining batches when Stop invalidates an in-flight acknowledgement", async () => {
    const acknowledgement = deferred<ReturnType<typeof snapshot>>();
    runtime.append.mockReturnValueOnce(acknowledgement.promise);
    runtime.stop.mockImplementation(() => {
      acknowledgement.reject(
        new TRPCError({
          code: "CONFLICT",
          message: "private stopped lease before acknowledgement",
        })
      );
      return { ...snapshot(), phase: "stopped" };
    });
    const caller = openaiTranslationRouter.createCaller(context());
    const result = caller.appendRelayBatches(group()).catch(error => error);
    await vi.waitFor(() => expect(runtime.append).toHaveBeenCalledTimes(1));
    await expect(caller.stopRelay({ sessionId })).resolves.toMatchObject({
      phase: "stopped",
    });
    const error = await result;
    expect(error).toMatchObject({ code: "CONFLICT" });
    expect(String(error)).not.toContain("private stopped lease");
    expect(runtime.append).toHaveBeenCalledTimes(1);
    expect(runtime.stop).toHaveBeenCalledWith(7, sessionId);
    expect(runtime.status).not.toHaveBeenCalled();
  });
  it("preserves ownership rejection without disclosing provider details or appending later batches", async () => {
    runtime.append.mockRejectedValue(
      new TRPCError({ code: "FORBIDDEN", message: "private owner identity" })
    );
    await expect(
      openaiTranslationRouter
        .createCaller(context())
        .appendRelayBatches(group())
    ).rejects.toThrow("another administrator");
    expect(runtime.append).toHaveBeenCalledTimes(1);
  });
  it("sanitizes unexpected runtime errors and never replays accepted earlier batches", async () => {
    runtime.append
      .mockResolvedValueOnce(snapshot(1))
      .mockRejectedValueOnce(new Error("private-provider-token"));
    const error = await openaiTranslationRouter
      .createCaller(context())
      .appendRelayBatches(group())
      .catch(error => error);
    expect(error).toMatchObject({ code: "CONFLICT" });
    expect(String(error)).not.toContain("private-provider");
    expect(runtime.append.mock.calls.map(call => call[2])).toEqual([0, 1]);
  });
});
