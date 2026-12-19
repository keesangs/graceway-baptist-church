import express, { type Express } from "express";
/** Live PCM ingress must not inherit the site's large file-upload envelope. */
export function registerOpenaiDiscordIngressLimits(app: Express) {
  const parse = express.json({ limit: "80kb", strict: true });
  app.use("/api/trpc", (req, res, next) => {
    let methods: string[];
    try {
      methods = decodeURIComponent(req.path).replace(/^\//, "").split(",");
    } catch {
      res.status(400).json({ error: "Invalid API path." });
      return;
    }
    if (
      !methods.some(method =>
        /^openaiTranslation\.(?:beginRelay|appendRelay|stopRelay|relayStatus)$/.test(
          method
        )
      )
    )
      return next();
    res.setHeader("Cache-Control", "private, no-store");
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "Live audio requests must use JSON." });
      return;
    }
    const declaredLength = Number(req.headers["content-length"] ?? 0);
    if (!Number.isFinite(declaredLength) || declaredLength > 81_920) {
      res.status(413).json({ error: "Live audio request is too large." });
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
