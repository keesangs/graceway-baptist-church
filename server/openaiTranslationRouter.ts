import { z } from "zod";
import { adminProcedure, router } from "./_core/trpc";
import {
  createOpenaiTranslationSession,
  getOpenaiTranslationStatus,
} from "./openaiTranslation";

export const openaiTranslationRouter = router({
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
