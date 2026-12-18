import type { Express } from "express";

/** Explicit browser-safe allowlist. Never serialize process.env wholesale. */
export function getPublicRuntimeConfig(env: NodeJS.ProcessEnv = process.env) {
  return {
    oauthPortalUrl:
      env.VITE_OAUTH_PORTAL_URL || env.MANUS_OAUTH_PORTAL_URL || "",
    appId: env.VITE_APP_ID || env.MANUS_PROJECT_ID || "",
    mapsBaseUrl: env.VITE_FRONTEND_FORGE_API_URL || env.MANUS_API_URL || "",
    mapsBrowserKey:
      env.VITE_FRONTEND_FORGE_API_KEY || env.MANUS_API_BROWSER_KEY || "",
    analyticsEndpoint:
      env.VITE_ANALYTICS_ENDPOINT || env.MANUS_ANALYTICS_ENDPOINT || "",
    analyticsWebsiteId:
      env.VITE_ANALYTICS_WEBSITE_ID || env.MANUS_ANALYTICS_WEBSITE_ID || "",
  };
}

export function registerPublicRuntimeRoutes(app: Express) {
  app.get("/_app/health", (_req, res) => res.status(200).json({ ok: true }));
  app.get("/api/public-runtime.js", (_req, res) => {
    const serialized = JSON.stringify(getPublicRuntimeConfig())
      .replace(/</g, "\\u003c")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    res
      .set("Cache-Control", "no-store")
      .type("application/javascript")
      .send(`window.__GRACEWAY_PUBLIC_CONFIG__=${serialized};`);
  });
}
