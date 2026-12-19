import express from "express";
import { createServer } from "node:http";
import { afterEach, expect, it } from "vitest";
import { initTRPC } from "@trpc/server";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { z } from "zod";
import { createAppHttpLinks } from "../client/src/lib/appHttpLinks";
import { registerOpenaiDiscordIngressLimits } from "./openaiDiscordIngress";
import {
  RELAY_PCM_BYTES,
  RELAY_UPLOAD_BODY_BYTES,
} from "../shared/openaiDiscordRelay";

const date = new Date("2026-12-19T09:00:00Z");
const t = initTRPC
  .context<{ authorization?: string; cookie?: string }>()
  .create({ transformer: superjson });
const read = t.procedure.query(({ ctx }) => ({ date, ...ctx }));
const write = t.procedure
  .input(z.unknown())
  .mutation(({ input, ctx }) => ({ input, date, ...ctx }));
const router = t.router({
  openaiTranslation: t.router({
    status: read,
    relayStatus: read,
    beginRelay: write,
    appendRelay: write,
    appendRelayBatches: write,
    stopRelay: write,
    createSession: write,
    relayStatusExtra: read,
    beginRelayExtra: write,
  }),
  discordTts: t.router({ status: read, botStatus: read }),
  discordTranscript: t.router({ list: read, get: read, import: write }),
  other: t.router({ relayStatus: read, beginRelay: write }),
});
type Router = typeof router;
const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function fixture(legacy = false) {
  const requests: {
    path: string;
    method: string;
    bytes: number;
    status: number;
    cache: unknown;
  }[] = [];
  const credentials: (RequestCredentials | undefined)[] = [];
  let authorization = "Bearer synthetic-one";
  const app = express();
  app.use((req, res, next) => {
    const entry = {
      path: req.url,
      method: req.method,
      bytes: Number(req.headers["content-length"] ?? 0),
      status: 0,
      cache: undefined as unknown,
    };
    requests.push(entry);
    res.on("finish", () => {
      entry.status = res.statusCode;
      entry.cache = res.getHeader("cache-control");
    });
    next();
  });
  registerOpenaiDiscordIngressLimits(app);
  app.use(express.json({ limit: "50mb" }));
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router,
      createContext: ({ req }) => ({
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      }),
    })
  );
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/trpc`;
  const options = {
    url,
    transformer: superjson,
    headers: () =>
      authorization
        ? { Authorization: authorization, Cookie: "synthetic-cookie=present" }
        : { Cookie: "synthetic-cookie=present" },
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const authenticated = { ...init, credentials: "include" as const };
      credentials.push(authenticated.credentials);
      return globalThis.fetch(input, authenticated);
    },
  };
  const client = createTRPCClient<Router>({
    links: legacy
      ? [httpBatchLink<Router>(options)]
      : createAppHttpLinks<Router>(options),
  });
  return {
    client,
    requests,
    credentials,
    setAuthorization: (value: string) => {
      authorization = value;
    },
  };
}
function concurrentReads(client: ReturnType<typeof createTRPCClient<Router>>) {
  return [
    client.openaiTranslation.status.query(),
    client.openaiTranslation.relayStatus.query(),
    client.discordTts.status.query(),
    client.discordTts.botStatus.query(),
    client.discordTranscript.list.query(),
    client.discordTranscript.get.query(),
  ];
}
it("reproduces legacy mixed six-query HTTP413 with the real client and production guard", async () => {
  const f = await fixture(true);
  const results = await Promise.allSettled(concurrentReads(f.client));
  expect(results).toHaveLength(6);
  for (const result of results) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected")
      expect(result.reason.meta.response.status).toBe(413);
  }
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].path).toContain("openaiTranslation.relayStatus,");
  expect(f.requests[0].cache).toBe("private, no-store");
});
it("isolates relay status while five ordinary reads remain batched and all succeed", async () => {
  const f = await fixture();
  const results = await Promise.all(concurrentReads(f.client));
  expect(f.requests).toHaveLength(2);
  const relay = f.requests.find(r =>
    r.path.startsWith("/api/trpc/openaiTranslation.relayStatus")
  )!;
  expect(relay.method).toBe("GET");
  expect(relay.path).not.toContain("batch=1");
  expect(relay.path).not.toContain(",");
  expect(relay.cache).toBe("private, no-store");
  const ordinary = f.requests.find(r => r !== relay)!;
  expect(ordinary.path).toContain("batch=1");
  expect(ordinary.path.split("?")[0].split(",")).toHaveLength(5);
  for (const result of results) {
    expect(result.date).toEqual(date);
    expect(result.authorization).toBe("Bearer synthetic-one");
    expect(result.cookie).toBe("synthetic-cookie=present");
  }
  expect(f.credentials.every(c => c === "include")).toBe(true);
});
it("does not opt lookalike paths or normal OpenAI operations out of batching", async () => {
  const f = await fixture();
  await Promise.all([
    f.client.openaiTranslation.status.query(),
    f.client.openaiTranslation.relayStatusExtra.query(),
    f.client.other.relayStatus.query(),
  ]);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].path).toContain("batch=1");
  f.requests.length = 0;
  await Promise.all([
    f.client.openaiTranslation.createSession.mutate({ date }),
    f.client.openaiTranslation.beginRelayExtra.mutate({ date }),
    f.client.other.beginRelay.mutate({ date }),
  ]);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].path).toContain("batch=1");
});
it("isolates every exact relay mutation without changing serialization or methods", async () => {
  const f = await fixture();
  const input = { date, sessionId: "synthetic-session" };
  const results = await Promise.all([
    f.client.openaiTranslation.beginRelay.mutate(input),
    f.client.openaiTranslation.appendRelay.mutate(input),
    f.client.openaiTranslation.appendRelayBatches.mutate(input),
    f.client.openaiTranslation.stopRelay.mutate(input),
  ]);
  expect(f.requests).toHaveLength(4);
  for (const request of f.requests) {
    expect(request.method).toBe("POST");
    expect(request.path).not.toContain("batch=1");
    expect(request.path).not.toContain(",");
    expect(request.cache).toBe("private, no-store");
  }
  for (const result of results) expect(result.input).toEqual(input);
});
it.each([1, 2, 3])(
  "retains %i PCM chunks within one isolated append operation",
  async count => {
    const f = await fixture();
    const input = {
      sessionId: "synthetic-session",
      batches: Array.from({ length: count }, (_, sequence) => ({
        sequence,
        pcmBase64: Buffer.alloc(RELAY_PCM_BYTES, sequence).toString("base64"),
      })),
    };
    const result =
      await f.client.openaiTranslation.appendRelayBatches.mutate(input);
    expect(result.input).toEqual(input);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].bytes).toBeLessThan(RELAY_UPLOAD_BODY_BYTES);
    expect(f.requests[0].path).not.toContain("batch=1");
  }
);
it("keeps unrelated large document uploads outside the live audio byte envelope", async () => {
  const f = await fixture();
  await Promise.all([
    f.client.openaiTranslation.appendRelayBatches.mutate({
      batches: [
        { pcmBase64: Buffer.alloc(RELAY_PCM_BYTES).toString("base64") },
      ],
    }),
    f.client.discordTranscript.import.mutate({
      text: "synthetic".repeat(30000),
    }),
  ]);
  expect(f.requests).toHaveLength(2);
  expect(f.requests.every(r => r.status === 200)).toBe(true);
  expect(
    f.requests.find(r => r.path.includes("discordTranscript.import"))!.bytes
  ).toBeGreaterThan(RELAY_UPLOAD_BODY_BYTES);
});
it("still rejects oversized isolated relay payloads without reflecting their contents", async () => {
  const f = await fixture();
  const result = await f.client.openaiTranslation.appendRelayBatches
    .mutate({
      privateMarker: "synthetic-private",
      payload: "a".repeat(RELAY_UPLOAD_BODY_BYTES),
    })
    .catch(error => error);
  expect(result.meta.response.status).toBe(413);
  expect(result.message).not.toContain("synthetic-private");
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].cache).toBe("private, no-store");
});
it("uses fresh shared auth headers on both branches and supports absent Bearer fallback", async () => {
  const f = await fixture();
  f.setAuthorization("Bearer synthetic-two");
  const results = await Promise.all([
    f.client.openaiTranslation.relayStatus.query(),
    f.client.openaiTranslation.status.query(),
  ]);
  for (const result of results)
    expect(result.authorization).toBe("Bearer synthetic-two");
  f.setAuthorization("");
  const cookieOnly = await Promise.all([
    f.client.openaiTranslation.relayStatus.query(),
    f.client.openaiTranslation.status.query(),
  ]);
  for (const result of cookieOnly) {
    expect(result.authorization).toBeUndefined();
    expect(result.cookie).toBe("synthetic-cookie=present");
  }
  expect(f.credentials.every(c => c === "include")).toBe(true);
});
