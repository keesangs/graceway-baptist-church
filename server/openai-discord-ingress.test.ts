import express from "express";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { afterEach, expect, it } from "vitest";
import { registerOpenaiDiscordIngressLimits } from "./openaiDiscordIngress";
import {
  RELAY_PCM_BYTES,
  RELAY_UPLOAD_BODY_BYTES,
} from "../shared/openaiDiscordRelay";
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function serve(declaredLength?: string) {
  const app = express();
  if (declaredLength !== undefined)
    // Simulate a malformed length forwarded by upstream middleware: Node's
    // own HTTP parser rejects these headers before Express can see them.
    app.use((req, _res, next) => {
      req.headers["content-length"] = declaredLength;
      next();
    });
  registerOpenaiDiscordIngressLimits(app);
  app.use(express.json({ limit: "50mb" }));
  app.post("/api/trpc/*", (_req, res) => res.json({ accepted: true }));
  app.get("/api/trpc/*", (_req, res) => res.json({ accepted: true }));
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return `http://127.0.0.1:${port}/api/trpc/`;
}
const send = (base: string, path: string, body: string) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
const groupBody = (count: number) =>
  JSON.stringify({
    json: {
      sessionId: "9c9e1ffd-611f-4330-9ab7-b7daf56e2a21",
      batches: Array.from({ length: count }, (_, sequence) => ({
        sequence,
        pcmBase64: Buffer.alloc(RELAY_PCM_BYTES, sequence).toString("base64"),
      })),
    },
  });
async function chunked(base: string, path: string, body: string) {
  return new Promise<{ status: number; body: string; cacheControl?: string }>(
    (resolve, reject) => {
      const req = request(
        base + path,
        { method: "POST", headers: { "content-type": "application/json" } },
        res => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", chunk => (text += chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              body: text,
              cacheControl: res.headers["cache-control"],
            })
          );
        }
      );
      req.on("error", reject);
      // No Content-Length: the parser must enforce the actual streamed bytes.
      for (let offset = 0; offset < body.length; offset += 4096)
        req.write(body.slice(offset, offset + 4096));
      req.end();
    }
  );
}
async function raw(base: string, headers: string, body = "{}") {
  const url = new URL(base);
  return new Promise<string>((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname);
    let response = "";
    socket.setEncoding("utf8");
    socket.setTimeout(3000, () =>
      socket.destroy(new Error("HTTP test timeout"))
    );
    socket.on("error", reject);
    socket.on("data", chunk => (response += chunk));
    socket.on("end", () => resolve(response));
    socket.on("connect", () =>
      socket.write(
        `POST /api/trpc/openaiTranslation.appendRelayBatches HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\n${headers}\r\n\r\n${body}`
      )
    );
  });
}
it("accepts the existing single batch and 1/2/3 exact batches in the new narrow envelope", async () => {
  const base = await serve();
  const single = await send(
    base,
    "openaiTranslation.appendRelay",
    JSON.stringify({
      pcmBase64: Buffer.alloc(RELAY_PCM_BYTES).toString("base64"),
    })
  );
  expect(single.status).toBe(200);
  expect(single.headers.get("cache-control")).toBe("private, no-store");
  for (const count of [1, 2, 3]) {
    const body = groupBody(count);
    expect(Buffer.byteLength(body)).toBeLessThan(RELAY_UPLOAD_BODY_BYTES);
    const result = await send(
      base,
      "openaiTranslation.appendRelayBatches",
      body
    );
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  }
});
it("uses exactly the 160 KiB bound before the unchanged general 50 MB parser", async () => {
  const base = await serve();
  const atLimit = "{}".padEnd(RELAY_UPLOAD_BODY_BYTES, " ");
  expect(
    (await send(base, "openaiTranslation.appendRelayBatches", atLimit)).status
  ).toBe(200);
  const overLimit = JSON.stringify({
    private: "a".repeat(RELAY_UPLOAD_BODY_BYTES),
  });
  for (const path of [
    "openaiTranslation.appendRelay",
    "openaiTranslation.appendRelayBatches",
    "openaiTranslation%2EappendRelayBatches",
    "openaiTranslation.beginRelay",
    "openaiTranslation.stopRelay",
    "openaiTranslation.relayStatus",
  ]) {
    const result = await send(base, path, overLimit);
    expect(result.status).toBe(413);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.text()).not.toContain('"private"');
  }
  expect(
    (
      await send(
        base,
        "otherUpload",
        JSON.stringify({ payload: "a".repeat(200000) })
      )
    ).status
  ).toBe(200);
  expect(
    (await send(base, "openaiTranslation.createSession", overLimit)).status
  ).toBe(200);
});
it("applies the 160 KiB limit to actual chunked bytes without Content-Length", async () => {
  const base = await serve();
  expect(
    (await chunked(base, "openaiTranslation.appendRelayBatches", groupBody(3)))
      .status
  ).toBe(200);
  const result = await chunked(
    base,
    "openaiTranslation.appendRelayBatches",
    JSON.stringify({ private: "a".repeat(RELAY_UPLOAD_BODY_BYTES) })
  );
  expect(result.status).toBe(413);
  expect(result.cacheControl).toBe("private, no-store");
  expect(result.body).not.toContain('"private"');
});
it("limits mixed tRPC requests to four operations and the same combined byte bound", async () => {
  const base = await serve();
  const four = [
    "otherUpload",
    "openaiTranslation.appendRelayBatches",
    "openaiTranslation.relayStatus",
    "openaiTranslation.stopRelay",
  ].join(",");
  const result = await send(base, four + ",otherUpload", "{}");
  expect(result.status).toBe(413);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect((await send(base, four, groupBody(3))).status).toBe(200);
  const combined = (count: number) =>
    JSON.stringify(
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          index,
          { pcmBase64: Buffer.alloc(RELAY_PCM_BYTES).toString("base64") },
        ])
      )
    );
  expect(
    (
      await send(
        base,
        Array(2).fill("openaiTranslation.appendRelay").join(","),
        combined(2)
      )
    ).status
  ).toBe(200);
  expect(
    (
      await send(
        base,
        Array(3).fill("openaiTranslation.appendRelay").join(","),
        combined(3)
      )
    ).status
  ).toBe(200);
  expect(
    (
      await send(
        base,
        Array(4).fill("openaiTranslation.appendRelay").join(","),
        combined(4)
      )
    ).status
  ).toBe(413);
});
it("rejects malformed and non-object JSON with controlled no-store errors", async () => {
  const base = await serve();
  for (const body of [
    '{"private":"secret",',
    '"private secret"',
    "null",
    "true",
    "42",
  ]) {
    const result = await send(
      base,
      "openaiTranslation.appendRelayBatches",
      body
    );
    expect(result.status).toBe(413);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.text()).toBe(
      JSON.stringify({ error: "Live audio request is too large or malformed." })
    );
  }
});
it("rejects a length-delimited truncated JSON body with a controlled error", async () => {
  const base = await serve();
  // Strict JSON parsing rejects this truncated body rather than allowing it
  // through to the general parser or exposing parser details.
  const response = await raw(base, "Content-Length: 1", "{");
  expect(response).toContain("413 Payload Too Large");
  expect(response).toContain("Cache-Control: private, no-store");
  expect(response).toContain("Live audio request is too large or malformed.");
});
it("rejects an actual body shorter than a forwarded Content-Length", async () => {
  const result = await send(
    await serve("3"),
    "openaiTranslation.appendRelayBatches",
    "{}"
  );
  expect(result.status).toBe(413);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(await result.text()).toBe(
    JSON.stringify({ error: "Live audio request is too large or malformed." })
  );
});
it("rejects oversized declared length without waiting for the full body", async () => {
  const base = await serve();
  const response = await raw(
    base,
    `Content-Length: ${RELAY_UPLOAD_BODY_BYTES + 1}`
  );
  expect(response).toContain("413 Payload Too Large");
  expect(response).toContain("Cache-Control: private, no-store");
  expect(response).toContain("Live audio request is too large.");
});
for (const length of [
  "private",
  "-1",
  "1.5",
  "NaN",
  "Infinity",
  "9007199254740992",
])
  it(`rejects malformed forwarded Content-Length ${length} before parsing`, async () => {
    const base = await serve(length);
    const result = await send(
      base,
      "openaiTranslation.appendRelayBatches",
      "{}"
    );
    expect(result.status).toBe(413);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.text()).toBe(
      JSON.stringify({ error: "Live audio request is too large." })
    );
  });
it("the HTTP server rejects malformed Content-Length before it reaches Express", async () => {
  const base = await serve();
  for (const length of ["private", "-1", "1.5"]) {
    const response = await raw(base, `Content-Length: ${length}`);
    expect(response).toContain("400 Bad Request");
    expect(response).not.toContain("private");
  }
});
it("rejects form, text, missing type and non-JSON ingress before any generic parser", async () => {
  const base = await serve();
  for (const path of [
    "openaiTranslation.appendRelay",
    "openaiTranslation.appendRelayBatches",
  ])
    for (const contentType of [
      "application/x-www-form-urlencoded",
      "text/plain",
      "application/octet-stream",
      "",
    ]) {
      const result = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": contentType },
        body: "private=" + "a".repeat(90000),
      });
      expect(result.status).toBe(415);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      expect(await result.text()).not.toContain("private=");
    }
});
it("keeps same-origin status GET available without a JSON content type", async () => {
  const result = await fetch((await serve()) + "openaiTranslation.relayStatus");
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
});
it("rejects malformed encoded paths without exposing request details", async () => {
  const result = await send(
    await serve(),
    "openaiTranslation.appendRelayBatches%ZZ",
    "{}"
  );
  expect(result.status).toBe(400);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(await result.text()).toBe(
    JSON.stringify({ error: "Invalid API path." })
  );
});

for (const prefix of ["nested/", "/", "nested/deeper/"])
  it(`enforces the narrow body and operation limits on adapter-resolved ${prefix} paths`, async () => {
    const base = await serve();
    const path = prefix + "openaiTranslation.appendRelayBatches";
    const accepted = await send(base, path, groupBody(3));
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("cache-control")).toBe("private, no-store");
    const oversized = await send(
      base,
      path,
      JSON.stringify({ payload: "a".repeat(RELAY_UPLOAD_BODY_BYTES) })
    );
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get("cache-control")).toBe("private, no-store");
    const methods = [
      "otherUpload",
      "openaiTranslation.appendRelayBatches",
      "openaiTranslation.relayStatus",
      "otherUpload",
      "otherUpload",
    ].join(",");
    const tooMany = await send(base, prefix + methods, "{}");
    expect(tooMany.status).toBe(413);
    expect(await tooMany.text()).toContain("Too many live audio operations");
    const wrongType = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);
  });
