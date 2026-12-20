// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  isServer,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { initTRPC, TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { z } from "zod";
import { trpc } from "../client/src/lib/trpc";
import { createAppHttpLinks } from "../client/src/lib/appHttpLinks";
import type { AppRouter } from "./routers";
import {
  RELAY_BASE64_LENGTH,
  RELAY_PCM_BYTES,
  type RelaySnapshot,
} from "../shared/openaiDiscordRelay";

type RelayCallbacks = ConstructorParameters<
  typeof import("../client/src/lib/openaiDiscordRelay").OpenaiDiscordRelay
>[0];
type SessionCallbacks = ConstructorParameters<
  typeof import("../client/src/lib/openaiTranslationSession").OpenaiTranslationSession
>[0];
const capture = vi.hoisted(() => ({
  callbacks: null as RelayCallbacks | null,
  stops: [] as Promise<RelaySnapshot>[],
  relayStarts: 0,
  sessionStarts: 0,
  disposals: 0,
}));

// Only the media boundaries are replaced. In particular, no tRPC hook, client,
// Provider, mutation observer, QueryClient, or cache implementation is mocked.
vi.mock("@/lib/openaiDiscordRelay", () => ({
  OpenaiDiscordRelay: class {
    private active = false;
    constructor(private callbacks: RelayCallbacks) {
      capture.callbacks = callbacks;
    }
    async start() {
      capture.relayStarts += 1;
      this.active = true;
      const next = await this.callbacks.begin(sessionId);
      if (this.active) this.callbacks.onState(next);
    }
    async attach() {}
    stop() {
      if (!this.active) return;
      this.active = false;
      const request = this.callbacks.stop(sessionId);
      capture.stops.push(request);
      // Match the real relay's best-effort, non-retrying teardown.
      void request.catch(() => {});
    }
    dispose() {
      capture.disposals += 1;
      this.stop();
    }
  },
}));
vi.mock("@/lib/openaiTranslationSession", async importOriginal => {
  const actual =
    await importOriginal<
      typeof import("../client/src/lib/openaiTranslationSession")
    >();
  return {
    ...actual,
    OpenaiTranslationSession: class {
      constructor(private callbacks: SessionCallbacks) {}
      async start() {
        capture.sessionStarts += 1;
        await this.callbacks.createSession();
        this.callbacks.onState({
          phase: "live",
          message: "Synthetic translation is live.",
          elapsedSeconds: 0,
        });
      }
      stop() {
        this.callbacks.onState({
          phase: "stopped",
          message: "Synthetic translation stopped.",
          elapsedSeconds: 0,
        });
      }
      dispose() {}
    },
  };
});
import OpenAiTranslationTrial from "../client/src/components/OpenAiTranslationTrial";

const sessionId = "00000000-0000-4000-8000-000000000001";
const pcmBase64 = Buffer.alloc(RELAY_PCM_BYTES, 0x5a).toString("base64");
const clients: QueryClient[] = [];
function snapshot(phase: RelaySnapshot["phase"] = "streaming"): RelaySnapshot {
  return {
    sessionId,
    phase,
    message: "Synthetic relay status; no audio in responses.",
    bufferedMs: 0,
    silenceFrames: 0,
    receivedBatches: 0,
  };
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices"
);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("React", React);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("RTCPeerConnection", class {});
  // Any unintended upstream fetch must fail instead of touching a provider.
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new Error("Unexpected upstream request"))
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(), enumerateDevices: async () => [] },
  });
  capture.callbacks = null;
  capture.stops = [];
  capture.relayStarts = capture.sessionStarts = capture.disposals = 0;
});
afterEach(async () => {
  cleanup();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
    await Promise.allSettled(capture.stops);
  });
  for (const client of clients.splice(0)) client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalMediaDevices)
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  else delete (navigator as { mediaDevices?: MediaDevices }).mediaDevices;
  vi.useRealTimers();
});

async function fixture() {
  expect(isServer).toBe(false);
  const requests: Array<{
    path: string;
    method: string;
    authorization: string | null;
    cookie: string | null;
    credentials: RequestCredentials;
  }> = [];
  // Record only metadata, not PCM: the fake server must not itself look like a cache.
  const uploads: Array<{ sequences: number[]; lengths: number[] }> = [];
  const failures = new Set<number>();
  const pending = new Map<number, ReturnType<typeof deferred>>();
  let authorization = "Bearer synthetic-one";
  const t = initTRPC
    .context<{ authorized: boolean }>()
    .create({ transformer: superjson });
  const authenticated = t.procedure.use(({ ctx, next }) => {
    if (!ctx.authorized) throw new TRPCError({ code: "UNAUTHORIZED" });
    return next();
  });
  const id = z.object({ sessionId: z.literal(sessionId) });
  const batch = z.object({
    sequence: z.number().int().nonnegative(),
    pcmBase64: z.string().length(RELAY_BASE64_LENGTH),
  });
  async function upload(batches: z.infer<typeof batch>[]) {
    uploads.push({
      sequences: batches.map(value => value.sequence),
      lengths: batches.map(value => value.pcmBase64.length),
    });
    for (const value of batches) {
      // Assert actual serialization and exact synthetic PCM, not just a call count.
      expect(value.pcmBase64).toBe(pcmBase64);
      if (failures.has(value.sequence))
        throw new TRPCError({
          code: "CONFLICT",
          message: "Synthetic upload failed.",
        });
      await pending.get(value.sequence)?.promise;
    }
    return {
      ...snapshot(),
      receivedBatches: batches.at(-1)!.sequence + 1,
    };
  }
  const router = t.router({
    openaiTranslation: t.router({
      status: authenticated.query(() => ({ configured: true })),
      relayStatus: authenticated.query(() => snapshot()),
      createSession: authenticated
        .input(z.object({ acknowledgeAudioProcessing: z.literal(true) }))
        .mutation(() => ({
          clientSecret: "synthetic-test-only", // pragma: allowlist secret -- synthetic mock, never provider-issued
          expiresAt: Date.now() / 1000 + 60,
          model: "gpt-realtime-translate",
          targetLanguage: "en",
          pilotMaxSeconds: 3600,
        })),
      beginRelay: authenticated
        .input(id.extend({ acknowledgeDiscordBroadcast: z.literal(true) }))
        .mutation(() => snapshot("buffering")),
      appendRelay: authenticated
        .input(id.merge(batch))
        .mutation(({ input }) => upload([input])),
      appendRelayBatches: authenticated
        .input(id.extend({ batches: z.array(batch).min(1).max(3) }))
        .mutation(({ input }) => upload(input.batches)),
      stopRelay: authenticated.input(id).mutation(() => snapshot("stopped")),
    }),
  });
  const client = trpc.createClient({
    links: createAppHttpLinks<AppRouter>({
      url: "https://relay.test/api/trpc",
      transformer: superjson,
      headers: () => ({
        Authorization: authorization,
        Cookie: "synthetic-cookie=present",
      }),
      fetch: async (input, init) => {
        const request = new Request(input, { ...init, credentials: "include" });
        requests.push({
          path: new URL(request.url).pathname + new URL(request.url).search,
          method: request.method,
          authorization: request.headers.get("authorization"),
          cookie: request.headers.get("cookie"),
          credentials: request.credentials,
        });
        return fetchRequestHandler({
          endpoint: "/api/trpc",
          req: request,
          router,
          createContext: () => ({
            authorized: /^Bearer synthetic-(one|two)$/.test(
              request.headers.get("authorization") ?? ""
            ),
          }),
        });
      },
    }),
  });
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      // Relay callbacks must bypass even application-wide mutation retry defaults.
      mutations: { retry: 2, retryDelay: 100 },
    },
  });
  clients.push(queryClient);
  const ordinaryKey = ["unrelated", "settings"];
  await queryClient.fetchQuery({
    queryKey: ordinaryKey,
    queryFn: async () => ({ theme: "keep-this-cached" }),
    staleTime: Infinity,
  });
  const ordinaryQuery = queryClient
    .getQueryCache()
    .find({ queryKey: ordinaryKey })!;
  const ordinaryMutation = queryClient.getMutationCache().build(queryClient, {
    mutationKey: ["unrelated", "save-setting"],
    mutationFn: async (input: { preference: string }) => ({
      saved: input.preference,
    }),
  });
  await ordinaryMutation.execute({ preference: "keep-this-mutation" });
  // This is the normal browser retention window, not an artificial zero-GC test.
  expect(ordinaryMutation.gcTime).toBe(300_000);
  const ordinaryQueryState = ordinaryQuery.state;
  const ordinaryMutationState = ordinaryMutation.state;
  const view = render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(
        trpc.Provider,
        { client, queryClient },
        React.createElement(OpenAiTranslationTrial)
      )
    )
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  fireEvent.change(screen.getByLabelText("Translation output"), {
    target: { value: "discord" },
  });
  // These legacy cache/late-upload cases deliberately retain fail-closed mode.
  fireEvent.click(
    screen.getByRole("checkbox", { name: /Automatically recover/ })
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /I agree/ }));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Start translation trial" })
    );
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(screen.getByRole("status").textContent).toContain("live");
  expect(capture.relayStarts).toBe(1);
  expect(capture.sessionStarts).toBe(1);
  expect(
    requests.some(request => request.path.includes("openaiTranslation.status"))
  ).toBe(true);
  expect(
    requests.some(request =>
      request.path.includes("openaiTranslation.createSession")
    )
  ).toBe(true);

  function expectCleanCache() {
    const mutations = queryClient.getMutationCache().getAll();
    const queries = queryClient.getQueryCache().getAll();
    // Inspect complete states/options, including failed variables, pending inputs,
    // query data/errors, mutation meta, and nested grouped batches.
    const retained = JSON.stringify({
      mutations: mutations.map(mutation => ({
        state: mutation.state,
        options: mutation.options,
      })),
      queries: queries.map(query => ({
        state: query.state,
        options: query.options,
      })),
    });
    expect(retained).not.toContain("pcmBase64");
    expect(retained).not.toContain(pcmBase64);
    expect(mutations).toHaveLength(2); // ordinary mutation + unchanged createSession hook
    expect(mutations).toContain(ordinaryMutation);
    expect(ordinaryMutation.state).toBe(ordinaryMutationState);
    expect(ordinaryQuery.state).toBe(ordinaryQueryState);
    expect(queryClient.getQueryCache().find({ queryKey: ordinaryKey })).toBe(
      ordinaryQuery
    );
    expect(queryClient.getQueryData(ordinaryKey)).toEqual({
      theme: "keep-this-cached",
    });
    expect(ordinaryMutation.state.variables).toEqual({
      preference: "keep-this-mutation",
    });
    expect(ordinaryMutation.state.data).toEqual({
      saved: "keep-this-mutation",
    });
  }
  function relayRequests() {
    return requests.filter(request =>
      /openaiTranslation\.(beginRelay|appendRelay|appendRelayBatches|stopRelay)(?:\?|$)/.test(
        request.path
      )
    );
  }
  function expectIsolatedAndAuthenticated() {
    for (const request of relayRequests()) {
      expect(request.method).toBe("POST");
      expect(request.path).not.toContain("batch=1");
      expect(request.path).not.toContain(",");
      expect(request.authorization).toMatch(/^Bearer synthetic-(one|two)$/);
      expect(request.cookie).toBe("synthetic-cookie=present");
      expect(request.credentials).toBe("include");
    }
  }
  async function expectNoReplay() {
    const before = relayRequests().map(request => ({ ...request }));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await queryClient.resumePausedMutations();
      // Long enough for normal exponential/default retry delays, but less than GC.
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(relayRequests()).toEqual(before);
    expect(capture.relayStarts).toBe(1);
    expect(capture.sessionStarts).toBe(1);
    expectCleanCache();
  }
  return {
    view,
    uploads,
    failures,
    pending,
    requests,
    callbacks: capture.callbacks!,
    queryClient,
    expectCleanCache,
    expectIsolatedAndAuthenticated,
    expectNoReplay,
    setAuthorization: (value: string) => {
      authorization = value;
    },
  };
}

it("keeps a sustained stream of single/grouped component uploads out of real React Query caches without clearing ordinary state", async () => {
  const f = await fixture();
  let sequence = 0;
  for (let request = 0; request < 96; request += 1) {
    if (request === 48) f.setAuthorization("Bearer synthetic-two");
    if (request % 2 === 0) {
      await act(async () => {
        await f.callbacks.append(sessionId, sequence++, pcmBase64);
      });
    } else {
      const batches = Array.from({ length: 3 }, () => ({
        sequence: sequence++,
        pcmBase64,
      }));
      await act(async () => {
        await f.callbacks.appendBatches!(sessionId, batches);
      });
    }
    if (request % 16 === 15) f.expectCleanCache();
  }
  expect(f.uploads).toHaveLength(96);
  expect(f.uploads.flatMap(upload => upload.sequences)).toEqual(
    Array.from({ length: 192 }, (_, index) => index)
  );
  expect(
    f.uploads.every(upload =>
      upload.lengths.every(length => length === RELAY_BASE64_LENGTH)
    )
  ).toBe(true);
  expect(
    f.requests.filter(request => request.path.includes("appendRelayBatches"))
  ).toHaveLength(48);
  expect(
    f.requests.filter(
      request =>
        request.path.includes("appendRelay") &&
        !request.path.includes("appendRelayBatches")
    )
  ).toHaveLength(48);
  expect(
    f.requests.find(request => request.path.includes("appendRelay"))!
      .authorization
  ).toBe("Bearer synthetic-one");
  expect(
    f.requests.filter(request => request.path.includes("appendRelay")).at(-1)!
      .authorization
  ).toBe("Bearer synthetic-two");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
    await Promise.all(capture.stops);
  });
  f.view.unmount();
  expect(capture.disposals).toBe(1);
  expect(
    f.requests.filter(request => request.path.includes("stopRelay"))
  ).toHaveLength(1);
  f.expectCleanCache();
  f.expectIsolatedAndAuthenticated();
  await f.expectNoReplay();
});

it("does not retain or retry a failed grouped upload before or after Stop/unmount", async () => {
  const f = await fixture();
  await act(async () => {
    await f.callbacks.append(sessionId, 0, pcmBase64);
  });
  f.failures.add(1);
  const result = await f.callbacks.appendBatches!(sessionId, [
    { sequence: 1, pcmBase64 },
    { sequence: 2, pcmBase64 },
  ]).then(
    () => null,
    error => error
  );
  expect(result).toMatchObject({ data: { code: "CONFLICT" } });
  f.expectCleanCache();
  await f.expectNoReplay();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
    await Promise.all(capture.stops);
  });
  f.view.unmount();
  f.expectCleanCache();
  f.expectIsolatedAndAuthenticated();
  await f.expectNoReplay();
  expect(f.uploads.map(upload => upload.sequences)).toEqual([[0], [1, 2]]);
});

it.each(["resolve", "reject"] as const)(
  "keeps pending audio out of caches through Stop/unmount and late %s without replay",
  async outcome => {
    const f = await fixture();
    const gate = deferred();
    f.pending.set(1, gate);
    const upload = f.callbacks.appendBatches!(sessionId, [
      { sequence: 0, pcmBase64 },
      { sequence: 1, pcmBase64 },
    ]).then(
      value => ({ value, error: null }),
      error => ({ value: null, error })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(f.uploads).toHaveLength(1);
    f.expectCleanCache(); // Must also be clean while the HTTP request is in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop translation" }));
      await Promise.all(capture.stops);
    });
    f.expectCleanCache();
    f.view.unmount();
    f.expectCleanCache();
    await act(async () => {
      if (outcome === "resolve") gate.resolve();
      else
        gate.reject(
          new TRPCError({
            code: "CONFLICT",
            message: "Synthetic late failure.",
          })
        );
      const result = await upload;
      if (outcome === "resolve")
        expect(result.value).toMatchObject({ sessionId });
      else expect(result.error).toMatchObject({ data: { code: "CONFLICT" } });
    });
    f.expectCleanCache();
    f.expectIsolatedAndAuthenticated();
    await f.expectNoReplay();
    expect(f.uploads.map(value => value.sequences)).toEqual([[0, 1]]);
    expect(
      f.requests.filter(request => request.path.includes("stopRelay"))
    ).toHaveLength(1);
    expect(capture.disposals).toBe(1);
  }
);
