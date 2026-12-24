import type { Express } from "express";
import { completeGooglePhotosAuthorization, getGooglePhotosSafeProviderCode, GooglePhotosError } from "./googlePhotos";
import { createContext } from "./_core/context";

function callbackLocation(status: "connected" | "error", reason?: string) {
  const params = new URLSearchParams({ tab: "gallery", googlePhotos: status });
  if (status === "error") params.set("reason", getGooglePhotosSafeProviderCode(reason) ?? "authorization_failed");
  return `/admin?${params.toString()}`;
}

/** OAuth callbacks require an Express route; all app operations remain admin-only tRPC procedures. */
export function registerGooglePhotosRoutes(app: Express) {
  app.get("/api/google-photos/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : null;
    const state = typeof req.query.state === "string" ? req.query.state : null;
    const providerError = typeof req.query.error === "string" ? req.query.error : null;
    if (providerError || !code || !state) {
      res.redirect(callbackLocation("error", providerError ?? undefined));
      return;
    }
    try {
      const context = await createContext({ req, res, info: {} as never });
      if (!context.user || context.user.role !== "admin") throw new Error("Sign in with an administrator account before connecting Google Photos");
      await completeGooglePhotosAuthorization(code, state, context.user.id);
      res.redirect(callbackLocation("connected"));
    } catch (error) {
      const failure = error instanceof GooglePhotosError ? error : null;
      console.warn("[Google Photos] OAuth callback failed", {
        phase: failure?.phase ?? "token_exchange", httpStatus: failure?.httpStatus, providerCode: failure?.providerCode,
      });
      res.redirect(callbackLocation("error", failure?.providerCode));
    }
  });
}
