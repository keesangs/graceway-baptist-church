import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, router } from "./_core/trpc";
import {
  beginOpenaiDiscordRelay,
  appendOpenaiDiscordRelay,
  stopOpenaiDiscordRelay,
  getOpenaiDiscordRelayStatus,
} from "./discordBot";
import {
  RELAY_PCM_BYTES,
  RELAY_BASE64_LENGTH,
  RELAY_MAX_UPLOAD_BATCHES,
  RELAY_MAX_BATCHES,
} from "../shared/openaiDiscordRelay";
import {
  createOpenaiTranslationSession,
  getOpenaiTranslationStatus,
} from "./openaiTranslation";

const relayId = z.object({ sessionId: z.string().uuid() }).strict();
const relayBatch = z
  .object({
    sequence: z.number().int().min(0).max(RELAY_MAX_BATCHES - 1),
    pcmBase64: z
      .string()
      .length(RELAY_BASE64_LENGTH)
      .regex(/^[A-Za-z0-9+/]+$/),
  })
  .strict();
const relayBatches = z
  .array(relayBatch)
  .min(1)
  .max(RELAY_MAX_UPLOAD_BATCHES)
  .superRefine((batches, ctx) => {
    for (let index = 1; index < batches.length; index += 1) {
      if (batches[index].sequence !== batches[index - 1].sequence + 1)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "sequence"],
          message: "Discord audio batches must have consecutive sequences.",
        });
    }
  });
function decodeRelayPcm(pcmBase64: string): Buffer {
  const pcm = Buffer.from(pcmBase64, "base64");
  if (pcm.length !== RELAY_PCM_BYTES || pcm.toString("base64") !== pcmBase64)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Discord audio batch must be exactly200ms of48kHz stereo PCM.",
    });
  return pcm;
}
const relayAdmin = adminProcedure.use(({ ctx, next }) => {
  ctx.res.setHeader("Cache-Control", "private, no-store");
  if (ctx.req.headers["sec-fetch-site"] === "cross-site")
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Open the Discord relay in this website's own administrator tab.",
    });
  return next({ ctx });
});
async function safeRelayCall<T>(action: () => T | Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const code = error instanceof TRPCError ? error.code : "CONFLICT";
    throw new TRPCError({
      code,
      message:
        code === "FORBIDDEN"
          ? "This Discord relay belongs to another administrator."
          : code === "BAD_REQUEST"
            ? "Discord rejected an invalid or out-of-order audio batch. Stop translation and start again."
            : "Discord relay is unavailable or busy. The existing bot must be Connected/Ready with an empty queue. Stop translation, check the bot and start again.",
    });
  }
}

export const openaiTranslationRouter = router({
  relayStatus: relayAdmin.query(({ ctx }) =>
    getOpenaiDiscordRelayStatus(ctx.user.id)
  ),
  beginRelay: relayAdmin
    .input(
      relayId.extend({ acknowledgeDiscordBroadcast: z.literal(true) }).strict()
    )
    .mutation(({ ctx, input }) =>
      safeRelayCall(() => beginOpenaiDiscordRelay(ctx.user.id, input.sessionId))
    ),
  appendRelay: relayAdmin
    .input(relayId.merge(relayBatch).strict())
    .mutation(({ ctx, input }) => {
      const pcm = decodeRelayPcm(input.pcmBase64);
      return safeRelayCall(() =>
        appendOpenaiDiscordRelay(
          ctx.user.id,
          input.sessionId,
          input.sequence,
          pcm
        )
      );
    }),
  appendRelayBatches: relayAdmin
    .input(relayId.extend({ batches: relayBatches }).strict())
    .mutation(({ ctx, input }) => {
      // Validate the entire group before the first runtime mutation. Runtime
      // ownership, sequencing and lease checks still apply to every append.
      const batches = input.batches.map(batch => ({
        sequence: batch.sequence,
        pcm: decodeRelayPcm(batch.pcmBase64),
      }));
      return safeRelayCall(async () => {
        let snapshot = await appendOpenaiDiscordRelay(
          ctx.user.id,
          input.sessionId,
          batches[0].sequence,
          batches[0].pcm
        );
        for (const batch of batches.slice(1))
          snapshot = await appendOpenaiDiscordRelay(
            ctx.user.id,
            input.sessionId,
            batch.sequence,
            batch.pcm
          );
        return snapshot;
      });
    }),
  stopRelay: relayAdmin
    .input(relayId)
    .mutation(({ ctx, input }) =>
      safeRelayCall(() => stopOpenaiDiscordRelay(ctx.user.id, input.sessionId))
    ),
  status: adminProcedure.query(({ ctx }) => {
    ctx.res.setHeader("Cache-Control", "private, no-store");
    return getOpenaiTranslationStatus();
  }),
  createSession: adminProcedure
    .input(z.object({ acknowledgeAudioProcessing: z.literal(true) }).strict())
    .mutation(({ ctx }) => {
      ctx.res.setHeader("Cache-Control", "private, no-store");
      return createOpenaiTranslationSession(ctx.user.id);
    }),
});
