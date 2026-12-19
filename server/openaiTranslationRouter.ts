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
} from "../shared/openaiDiscordRelay";
import {
  createOpenaiTranslationSession,
  getOpenaiTranslationStatus,
} from "./openaiTranslation";

const relayId = z.object({ sessionId: z.string().uuid() }).strict();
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
    .input(
      relayId
        .extend({
          sequence: z.number().int().min(0).max(599),
          pcmBase64: z
            .string()
            .length(RELAY_BASE64_LENGTH)
            .regex(/^[A-Za-z0-9+/]+$/),
        })
        .strict()
    )
    .mutation(({ ctx, input }) => {
      const pcm = Buffer.from(input.pcmBase64, "base64");
      if (
        pcm.length !== RELAY_PCM_BYTES ||
        pcm.toString("base64") !== input.pcmBase64
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Discord audio batch must be exactly200ms of48kHz stereo PCM.",
        });
      return safeRelayCall(() =>
        appendOpenaiDiscordRelay(
          ctx.user.id,
          input.sessionId,
          input.sequence,
          pcm
        )
      );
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
