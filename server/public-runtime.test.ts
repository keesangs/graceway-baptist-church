import express from "express";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getPublicRuntimeConfig,
  registerPublicRuntimeRoutes,
} from "./_core/publicRuntime";

afterEach(() => vi.unstubAllEnvs());
describe("container runtime public configuration", () => {
  it("allowlists public values and never falls back to server/API/session credentials", () => {
    const config = getPublicRuntimeConfig({
      MANUS_PROJECT_ID: "public-app",
      MANUS_OAUTH_PORTAL_URL: "https://login.example",
      MANUS_API_URL: "https://api.example",
      MANUS_API_BROWSER_KEY: "public-browser",
      MANUS_API_KEY: "private-service",
      JWT_SECRET: "private-jwt",
      GRACEWAY_OPENAI_API_KEY: "private-openai",
      DISCORD_BOT_TOKEN: "private-discord",
    });
    expect(config.appId).toBe("public-app");
    expect(config.mapsBrowserKey).toBe("public-browser");
    expect(JSON.stringify(config)).not.toContain("private-");
    expect(
      getPublicRuntimeConfig({ MANUS_API_KEY: "private-service" })
        .mapsBrowserKey
    ).toBe("");
  });
  it("preserves legacy aliases when they exist", () => {
    const config = getPublicRuntimeConfig({
      VITE_APP_ID: "legacy",
      MANUS_PROJECT_ID: "canonical",
      VITE_OAUTH_PORTAL_URL: "https://legacy.example",
      VITE_FRONTEND_FORGE_API_KEY: "browser-only",
    });
    expect(config.appId).toBe("legacy");
    expect(config.mapsBrowserKey).toBe("browser-only");
  });
  it("serves health and safe no-store executable configuration without authentication", async () => {
    vi.stubEnv("VITE_APP_ID", "public-app</script>");
    vi.stubEnv("GRACEWAY_OPENAI_API_KEY", "synthetic-private-openai");
    const app = express();
    registerPublicRuntimeRoutes(app);
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing test port");
      const origin = `http://127.0.0.1:${address.port}`;
      const health = await fetch(`${origin}/_app/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
      const response = await fetch(`${origin}/api/public-runtime.js`);
      const script = await response.text();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toContain("javascript");
      expect(script).toContain("window.__GRACEWAY_PUBLIC_CONFIG__=");
      expect(script).not.toContain("</script>");
      expect(script).not.toContain("synthetic-private-openai");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      );
    }
  });
});
