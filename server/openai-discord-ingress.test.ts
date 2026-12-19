import express from "express";
import { createServer } from "node:http";
import { afterEach, expect, it } from "vitest";
import { registerOpenaiDiscordIngressLimits } from "./openaiDiscordIngress";
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function serve() {
  const app = express();
  registerOpenaiDiscordIngressLimits(app);
  app.use(express.json({ limit: "50mb" }));
  app.post("/api/trpc/*", (_req, res) => res.json({ accepted: true }));
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/api/trpc/`;
}
it("accepts one exact PCM batch but rejects an oversized envelope before the general50MB parser", async () => {
  const base = await serve();
  const send = (path: string, body: string) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  expect(
    (
      await send(
        "openaiTranslation.appendRelay",
        JSON.stringify({ pcmBase64: "a".repeat(51200) })
      )
    ).status
  ).toBe(200);
  const result = await send(
    "openaiTranslation.appendRelay",
    JSON.stringify({ pcmBase64: "private".repeat(20000) })
  );
  expect(result.status).toBe(413);
  expect(await result.text()).not.toContain("privateprivate");
  expect(
    (
      await send(
        "openaiTranslation%2EappendRelay",
        JSON.stringify({ payload: "a".repeat(90000) })
      )
    ).status
  ).toBe(413);
  expect(
    (await send("otherUpload", JSON.stringify({ payload: "a".repeat(90000) })))
      .status
  ).toBe(200);
});
it("limits mixed tRPC batch count and combined audio size", async () => {
  const base = await serve();
  const result = await fetch(
    base + Array(5).fill("openaiTranslation.appendRelay").join(","),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }
  );
  expect(result.status).toBe(413);
  const two = await fetch(
    base + "openaiTranslation.appendRelay,openaiTranslation.appendRelay",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        0: { pcmBase64: "a".repeat(51200) },
        1: { pcmBase64: "a".repeat(51200) },
      }),
    }
  );
  expect(two.status).toBe(413);
});
it("rejects form and text audio ingress before any large generic parser", async () => {
  const base = await serve();
  for (const contentType of [
    "application/x-www-form-urlencoded",
    "text/plain",
  ]) {
    const result = await fetch(base + "openaiTranslation.appendRelay", {
      method: "POST",
      headers: { "content-type": contentType },
      body: "private=" + "a".repeat(90_000),
    });
    expect(result.status).toBe(415);
    expect(await result.text()).not.toContain("private=");
  }
});
