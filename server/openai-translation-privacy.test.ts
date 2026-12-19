import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";

it("excludes live captions, ephemeral token requests and SDP from development debug reports", async () => {
  const dom = new JSDOM(
    '<div class="manus-no-record"><button id="caption">synthetic-private-caption</button></div>',
    {
      url: "https://fixture.example/admin/discord-tts",
      runScripts: "outside-only",
    }
  );
  const window = dom.window;
  const calls = vi
    .fn()
    .mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ clientSecret: "ek_synthetic_private_token" }),
          { headers: { "content-type": "application/json" } }
        )
    );
  Object.assign(window, { fetch: calls, Headers, Response });
  window.eval(
    readFileSync("client/public/__manus__/debug-collector.js", "utf8")
  );
  try {
    window.document.getElementById("caption")!.click();
    await window.fetch("/api/trpc/openaiTranslation.createSession", {
      method: "POST",
      body: "synthetic-token-request",
    });
    for (const route of [
      "beginRelay",
      "appendRelay",
      "appendRelayBatches",
      "stopRelay",
    ])
      await window.fetch(`/api/trpc/openaiTranslation.${route}`, {
        method: "POST",
        body: "synthetic-private-relay-audio-and-id",
      });
    await window.fetch(
      "https://api.openai.com/v1/realtime/translations/calls",
      {
        method: "POST",
        headers: { Authorization: "Bearer ek_synthetic_private_token" },
        body: "synthetic-private-SDP",
      }
    );
    const recorder = (
      window as unknown as {
        __MANUS_DEBUG_COLLECTOR__: {
          store: { uiEvents: unknown[]; networkRequests: unknown[] };
          forceReport: () => Promise<void>;
        };
      }
    ).__MANUS_DEBUG_COLLECTOR__;
    expect(recorder.store.networkRequests).toHaveLength(0);
    expect(JSON.stringify(recorder.store.uiEvents)).not.toContain(
      "synthetic-private-caption"
    );
    await recorder.forceReport();
    const reports = calls.mock.calls.filter(
      ([url]) => url === "/__manus__/logs"
    );
    for (const [, options] of reports) {
      expect(options.body).not.toContain("synthetic-private-caption");
      expect(options.body).not.toContain("synthetic_private_token");
      expect(options.body).not.toContain("synthetic-private-SDP");
      expect(options.body).not.toContain(
        "synthetic-private-relay-audio-and-id"
      );
    }
  } finally {
    window.close();
  }
});
