import express, { type Express } from "express";
import { RELAY_UPLOAD_BODY_BYTES } from "../shared/openaiDiscordRelay";
/** Live PCM ingress must not inherit the site's large file-upload envelope. */
export function registerOpenaiDiscordIngressLimits(app: Express) {
  const parse = express.json({ limit: RELAY_UPLOAD_BODY_BYTES, strict: true });
  app.use("/api/trpc", (req, res, next) => {
    let methods: string[];
    try {
      // Match the installed Express adapter's final-segment resolver, including
      // prefixed and double-slash paths that still reach the same procedure.
      methods = decodeURIComponent(
        req.path.slice(req.path.lastIndexOf("/") + 1)
      ).split(",");
    } catch {
      res.setHeader("Cache-Control", "private, no-store");
      res.status(400).json({ error: "Invalid API path." });
      return;
    }
    if (
      !methods.some(method =>
        /^openaiTranslation\.(?:beginRelay|appendRelay|appendRelayBatches|stopRelay|relayStatus)$/.test(
          method
        )
      )
    )
      return next();
    res.setHeader("Cache-Control", "private, no-store");
    const contentLength = req.headers["content-length"];
    const declaredLength = Number(contentLength ?? 0);
    if (
      (contentLength !== undefined && !/^\d+$/.test(contentLength)) ||
      !Number.isSafeInteger(declaredLength) ||
      declaredLength > RELAY_UPLOAD_BODY_BYTES
    ) {
      res.status(413).json({ error: "Live audio request is too large." });
      return;
    }
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "Live audio requests must use JSON." });
      return;
    }
    if (methods.length > 4) {
      res
        .status(413)
        .json({ error: "Too many live audio operations in one request." });
      return;
    }
    parse(req, res, error => {
      if (error) {
        res
          .status(413)
          .json({ error: "Live audio request is too large or malformed." });
        return;
      }
      next();
    });
  });
}
