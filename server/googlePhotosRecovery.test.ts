import type { Express, Request, Response } from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  // Every credential is synthetic, set before the actual ENV module is imported.
  vi.stubEnv("JWT_SECRET", "synthetic-google-photos-test-signing-secret");
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_ID", "synthetic-client-id");
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_SECRET", "synthetic-client-secret");
  vi.stubEnv("GOOGLE_PHOTOS_REDIRECT_URI", "https://graceway-baptist.org/api/google-photos/callback");
  vi.stubEnv("OAUTH_SERVER_URL", "https://oauth.example.test");
  vi.stubEnv("VITE_APP_ID", "synthetic-app-id");
  vi.stubEnv("DATABASE_URL", "");
  return {
    consumeGooglePhotosOAuthState: vi.fn(), createGalleryPhoto: vi.fn(), createGooglePhotosOAuthState: vi.fn(),
    getGalleryPhotoByGooglePhotosSourceItemId: vi.fn(), getGooglePhotosConnectionForUser: vi.fn(), saveGooglePhotosConnection: vi.fn(),
    getUserByOpenId: vi.fn(), upsertUser: vi.fn(), storagePut: vi.fn(), fetch: vi.fn(),
  };
});
vi.mock("./db", () => mocks);
vi.mock("./storage", () => ({ storagePut: mocks.storagePut }));

import {
  beginGooglePhotosAuthorization, completeGooglePhotosAuthorization, createGooglePhotosPickerSession,
  decryptGooglePhotosRefreshToken, encryptGooglePhotosRefreshToken, getGooglePhotosPickerSession,
  GooglePhotosError, importGooglePhotosSelection,
} from "./googlePhotos";
import { registerGooglePhotosRoutes } from "./googlePhotosRoutes";
import { ENV } from "./_core/env";
import { sdk } from "./_core/sdk";
import { adminProcedure, router } from "./_core/trpc";

const userId = 42;
const refreshToken = "synthetic-refresh-token";
const accessToken = "synthetic-access-token";
const privateText = "PRIVATE_PROVIDER_DESCRIPTION https://private.example.test/token synthetic-refresh-token synthetic-access-token";
const tokenUrl = "https://oauth2.googleapis.com/token";
const pickerBaseUrl = "https://photospicker.googleapis.com/v1";
const states = new Map<string, { userId: number; expiresAt: Date }>();
const syntheticUser = { id: userId, openId: "synthetic-admin", name: "Test Admin", role: "admin" };

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}
function refreshSuccess() {
  mocks.fetch.mockResolvedValueOnce(json({ access_token: accessToken }));
}
function noContentWrites() {
  expect(mocks.storagePut).not.toHaveBeenCalled();
  expect(mocks.createGalleryPhoto).not.toHaveBeenCalled();
  expect(mocks.saveGooglePhotosConnection).not.toHaveBeenCalled();
  expect(mocks.createGooglePhotosOAuthState).not.toHaveBeenCalled();
}
function safeFailure(error: unknown, phase: "token_refresh" | "token_exchange" | "picker", httpStatus?: number, providerCode?: string) {
  expect(error).toBeInstanceOf(GooglePhotosError);
  expect(error).toMatchObject({ phase, httpStatus, providerCode });
  const message = (error as Error).message;
  expect(message).toContain(phase);
  if (httpStatus) expect(message).toContain(`HTTP ${httpStatus}`);
  if (providerCode) expect(message).toContain(providerCode);
  for (const secret of [privateText, "PRIVATE_PROVIDER_DESCRIPTION", "private.example.test", refreshToken, accessToken, "synthetic-client-secret"]) {
    expect(message).not.toContain(secret);
  }
  expect((error as Error).cause).toBeUndefined();
  return message;
}

beforeEach(() => {
  vi.clearAllMocks();
  states.clear();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockReset();
  mocks.fetch.mockImplementation(() => { throw new Error("Unexpected external HTTP request"); });
  mocks.getGooglePhotosConnectionForUser.mockReset();
  mocks.getGooglePhotosConnectionForUser.mockResolvedValue({ userId, encryptedRefreshToken: encryptGooglePhotosRefreshToken(refreshToken) });
  mocks.createGooglePhotosOAuthState.mockImplementation(async (state: string, owner: number, expiresAt: Date) => {
    states.set(state, { userId: owner, expiresAt });
  });
  mocks.consumeGooglePhotosOAuthState.mockImplementation(async (state: string) => {
    const record = states.get(state);
    states.delete(state);
    return record && record.expiresAt.getTime() >= Date.now() ? record : null;
  });
  mocks.saveGooglePhotosConnection.mockReset();
  mocks.saveGooglePhotosConnection.mockImplementation(async data => data);
  mocks.getGalleryPhotoByGooglePhotosSourceItemId.mockReset();
  mocks.getGalleryPhotoByGooglePhotosSourceItemId.mockResolvedValue(null);
  mocks.storagePut.mockResolvedValue({ key: "synthetic-storage-key", url: "https://storage.example.test/selected-photo" });
  mocks.getUserByOpenId.mockReset();
  mocks.getUserByOpenId.mockResolvedValue(syntheticUser);
  mocks.upsertUser.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => vi.unstubAllEnvs());

describe("Google Photos safe recovery", () => {
  it.each([
    ["create", () => createGooglePhotosPickerSession(userId)],
    ["status", () => getGooglePhotosPickerSession(userId, "synthetic-session")],
    ["import", () => importGooglePhotosSelection(userId, 7, "synthetic-session")],
  ] as const)("stops %s at rejected refresh without Picker, storage, writes or retries", async (_, operation) => {
    mocks.fetch.mockResolvedValueOnce(json({ error: "invalid_grant", error_description: privateText }, 400));
    const error = await operation().catch(error => error);
    const message = safeFailure(error, "token_refresh", 400, "invalid_grant");
    expect(message).toContain("Google Photos 연결이 만료되었거나 취소되었습니다. 다시 연결해 주세요.");
    expect(mocks.getGooglePhotosConnectionForUser).toHaveBeenCalledTimes(1);
    expect(mocks.getGooglePhotosConnectionForUser).toHaveBeenCalledWith(userId);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, request] = mocks.fetch.mock.calls[0];
    expect(url).toBe(tokenUrl);
    expect(request.method).toBe("POST");
    expect(request.body.get("grant_type")).toBe("refresh_token");
    expect(request.body.get("refresh_token")).toBe(refreshToken);
    expect(request.signal).toBeInstanceOf(AbortSignal);
    noContentWrites();
  });

  it.each(["invalid_client", "unauthorized_client"])("distinguishes %s OAuth configuration from expired authorization", async code => {
    mocks.fetch.mockResolvedValueOnce(json({ error: code, error_description: privateText }, 400));
    const message = safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), "token_refresh", 400, code);
    expect(message).toContain("OAuth 설정");
    expect(message).not.toContain("만료되었거나 취소");
    noContentWrites();
  });

  it("distinguishes a Picker HTTP400 and preserves UUIDv4 requestId with an empty PickingSession body", async () => {
    refreshSuccess();
    mocks.fetch.mockResolvedValueOnce(json({ error: { status: "INVALID_ARGUMENT", message: privateText } }, 400));
    const message = safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), "picker", 400, "INVALID_ARGUMENT");
    expect(message).toContain("새 사진 선택");
    expect(message).not.toContain("다시 연결");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    const [url, request] = mocks.fetch.mock.calls[1];
    const target = new URL(url);
    expect(`${target.origin}${target.pathname}`).toBe(`${pickerBaseUrl}/sessions`);
    expect([...target.searchParams.keys()]).toEqual(["requestId"]);
    expect(target.searchParams.get("requestId")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(request).toMatchObject({ method: "POST", body: "{}", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } });
    noContentWrites();
  });

  it.each([
    [401, "UNAUTHENTICATED", "다시 연결"],
    [403, "PERMISSION_DENIED", "API 설정"],
    [404, "NOT_FOUND", "새 사진 선택"],
    [429, "RESOURCE_EXHAUSTED", "일시적으로"],
    [503, "UNAVAILABLE", "일시적으로"],
  ])("classifies Picker HTTP%s without reflecting provider text", async (status, code, expected) => {
    refreshSuccess();
    mocks.fetch.mockResolvedValueOnce(json({ error: { status: code, message: privateText } }, status));
    const message = safeFailure(await getGooglePhotosPickerSession(userId, "synthetic-session").catch(error => error), "picker", status, code);
    expect(message).toContain(expected);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    noContentWrites();
  });

  it.each(["token_refresh", "picker"] as const)("redacts unallowlisted %s provider codes", async phase => {
    if (phase === "picker") refreshSuccess();
    mocks.fetch.mockResolvedValueOnce(json({ error: phase === "picker" ? { status: privateText, message: privateText } : privateText, error_description: privateText }, 400));
    safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), phase, 400);
    noContentWrites();
  });

  it.each(["token_refresh", "picker"] as const)("redacts %s network failures without retrying", async phase => {
    if (phase === "picker") refreshSuccess();
    mocks.fetch.mockRejectedValueOnce(new Error(privateText));
    const message = safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), phase);
    expect(message).toContain("네트워크");
    expect(mocks.fetch).toHaveBeenCalledTimes(phase === "picker" ? 2 : 1);
    noContentWrites();
  });

  it.each([
    ["token_refresh", 200], ["token_refresh", 400], ["picker", 200], ["picker", 400],
  ] as const)("handles %s HTTP%s non-JSON responses safely", async (phase, status) => {
    if (phase === "picker") refreshSuccess();
    mocks.fetch.mockResolvedValueOnce(new Response(privateText, { status }));
    safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), phase, status);
    noContentWrites();
  });

  it.each([
    ["token_refresh", "fetch"], ["token_refresh", "body"], ["picker", "fetch"], ["picker", "body"],
  ] as const)("bounds a hanging %s %s to 20 seconds and aborts without retries", async (phase, stage) => {
    vi.useFakeTimers();
    if (phase === "picker") refreshSuccess();
    if (stage === "fetch") mocks.fetch.mockImplementationOnce(() => new Promise(() => {}));
    else mocks.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: () => new Promise(() => {}) });
    const result = createGooglePhotosPickerSession(userId).catch(error => error);
    await vi.advanceTimersByTimeAsync(19_999);
    const request = mocks.fetch.mock.calls.at(-1)![1];
    expect(request.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(safeFailure(await result, phase, stage === "body" ? 200 : undefined)).toContain("시간이 초과");
    expect(request.signal.aborted).toBe(true);
    expect(mocks.fetch).toHaveBeenCalledTimes(phase === "picker" ? 2 : 1);
    expect(vi.getTimerCount()).toBe(0);
    noContentWrites();
  });

  it.each(["malformed", "wrong-key"])("maps %s stored ciphertext to safe reconnect without HTTP", async kind => {
    let encrypted = "malformed-ciphertext";
    if (kind === "wrong-key") {
      const key = ENV.cookieSecret;
      ENV.cookieSecret = "synthetic-other-encryption-key";
      try { encrypted = encryptGooglePhotosRefreshToken(refreshToken); } finally { ENV.cookieSecret = key; }
    }
    mocks.getGooglePhotosConnectionForUser.mockResolvedValueOnce({ encryptedRefreshToken: encrypted });
    expect(safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), "token_refresh")).toContain("다시 연결");
    expect(mocks.fetch).not.toHaveBeenCalled();
    noContentWrites();
  });

  it("handles missing connection and missing OAuth configuration without HTTP or content writes", async () => {
    mocks.getGooglePhotosConnectionForUser.mockResolvedValueOnce(null);
    expect(safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), "token_refresh")).toContain("먼저");
    const clientSecret = ENV.googlePhotosClientSecret;
    ENV.googlePhotosClientSecret = "";
    try {
      expect(safeFailure(await createGooglePhotosPickerSession(userId).catch(error => error), "token_refresh")).toContain("OAuth 설정");
    } finally { ENV.googlePhotosClientSecret = clientSecret; }
    expect(mocks.fetch).not.toHaveBeenCalled();
    noContentWrites();
  });

  it("only creates the requested Picker session on success, without listing or importing", async () => {
    refreshSuccess();
    const pickerUri = "https://photos.google.com/picker/synthetic-session";
    mocks.fetch.mockResolvedValueOnce(json({ id: "synthetic-session", pickerUri, pollingConfig: { pollInterval: "2s" } }));
    await expect(createGooglePhotosPickerSession(userId)).resolves.toEqual({ sessionId: "synthetic-session", pickerUri, pollingConfig: { pollInterval: "2s" } });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.getGalleryPhotoByGooglePhotosSourceItemId).not.toHaveBeenCalled();
    noContentWrites();
  });

  it.each([false, undefined, "true"])("blocks import unless mediaItemsSet is explicitly true (%s)", async mediaItemsSet => {
    refreshSuccess();
    mocks.fetch.mockResolvedValueOnce(json({ mediaItemsSet }));
    expect(safeFailure(await importGooglePhotosSelection(userId, 7, "synthetic-session").catch(error => error), "picker")).toContain("완료");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.getGalleryPhotoByGooglePhotosSourceItemId).not.toHaveBeenCalled();
    noContentWrites();
  });

  it("imports only explicitly selected photos as drafts after completed selection", async () => {
    refreshSuccess();
    mocks.fetch.mockResolvedValueOnce(json({ mediaItemsSet: true }));
    mocks.fetch.mockResolvedValueOnce(json({ mediaItems: [
      { id: "selected-photo", type: "PHOTO", mediaFile: { baseUrl: "https://media.example.test/selected", mimeType: "image/jpeg", filename: "selected.jpg" } },
      { id: "selected-video", type: "VIDEO", mediaFile: { baseUrl: "https://media.example.test/video" } },
      { id: "duplicate-photo", type: "PHOTO", mediaFile: { baseUrl: "https://media.example.test/duplicate" } },
    ] }));
    mocks.getGalleryPhotoByGooglePhotosSourceItemId.mockImplementation(async id => id === "duplicate-photo" ? { id: 9 } : null);
    mocks.fetch.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/jpeg" } }));
    // Creating/status-reading a session never reaches this path; only explicit import does.
    await expect(importGooglePhotosSelection(userId, 7, "synthetic-session")).resolves.toMatchObject({ imported: 1, skipped: 1, unsupported: 1, totalSelected: 3 });
    const selectionUrl = new URL(mocks.fetch.mock.calls[2][0]);
    expect(selectionUrl.pathname).toBe("/v1/mediaItems");
    expect(selectionUrl.searchParams.get("sessionId")).toBe("synthetic-session");
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    expect(mocks.fetch.mock.calls[3]).toEqual(["https://media.example.test/selected=w2048-h2048", { headers: { Authorization: `Bearer ${accessToken}` } }]);
    expect(mocks.storagePut).toHaveBeenCalledTimes(1);
    expect(mocks.createGalleryPhoto).toHaveBeenCalledTimes(1);
    expect(mocks.createGalleryPhoto).toHaveBeenCalledWith(expect.objectContaining({ albumId: 7, source: "google_photos", sourceItemId: "selected-photo", status: "draft", uploadedBy: userId }));
    expect(mocks.saveGooglePhotosConnection).not.toHaveBeenCalled();
  });

  it("preserves safe diagnostics in the ordinary tRPC error message and admin guard", async () => {
    const testRouter = router({ createPickerSession: adminProcedure.mutation(({ ctx }) => createGooglePhotosPickerSession(ctx.user.id)) });
    const caller = testRouter.createCaller({ user: syntheticUser, req: {}, res: {} } as never);
    mocks.fetch.mockResolvedValueOnce(json({ error: "invalid_grant", error_description: privateText }, 400));
    await expect(caller.createPickerSession()).rejects.toMatchObject({ message: expect.stringContaining("token_refresh / HTTP 400 / invalid_grant") });
    const nonAdmin = testRouter.createCaller({ user: { ...syntheticUser, role: "user" }, req: {}, res: {} } as never);
    await expect(nonAdmin.createPickerSession()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    noContentWrites();
  });
});

describe("Google Photos one-time authorization and safe callback", () => {
  async function begin(owner = userId) {
    const { authorizationUrl } = await beginGooglePhotosAuthorization(owner);
    const url = new URL(authorizationUrl);
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("scope")).toContain("photospicker.mediaitems.readonly");
    return url.searchParams.get("state")!;
  }
  async function callback(query: Record<string, string>, role: "admin" | "user" | null = "admin") {
    let handler!: (req: Request, res: Response) => Promise<void>;
    registerGooglePhotosRoutes({ get: (_path: string, callbackHandler: typeof handler) => { handler = callbackHandler; } } as unknown as Express);
    const authorization = role ? `Bearer ${await sdk.createSessionToken("synthetic-admin", { name: "Test Admin" })}` : undefined;
    mocks.getUserByOpenId.mockResolvedValue({ ...syntheticUser, role });
    const redirect = vi.fn();
    await handler({ query, headers: { authorization } } as unknown as Request, { redirect } as unknown as Response);
    expect(redirect).toHaveBeenCalledTimes(1);
    return new URL(redirect.mock.calls[0][0], "https://app.example.test");
  }

  it("saves encrypted per-owner refresh authorization once and rejects replay", async () => {
    const state = await begin();
    mocks.fetch.mockResolvedValueOnce(json({ access_token: accessToken, refresh_token: refreshToken }));
    await completeGooglePhotosAuthorization("synthetic-code", state, userId);
    expect(mocks.consumeGooglePhotosOAuthState).toHaveBeenCalledTimes(1);
    expect(mocks.consumeGooglePhotosOAuthState).toHaveBeenCalledWith(state);
    expect(states.has(state)).toBe(false);
    expect(mocks.saveGooglePhotosConnection).toHaveBeenCalledTimes(1);
    const saved = mocks.saveGooglePhotosConnection.mock.calls[0][0];
    expect(saved).toMatchObject({ userId, googleAccountEmail: null });
    expect(saved.encryptedRefreshToken).not.toContain(refreshToken);
    expect(decryptGooglePhotosRefreshToken(saved.encryptedRefreshToken)).toBe(refreshToken);
    expect(mocks.fetch.mock.calls[0][1].body.get("grant_type")).toBe("authorization_code");
    const ciphertext = encryptGooglePhotosRefreshToken(refreshToken);
    expect(ciphertext).not.toBe(saved.encryptedRefreshToken);
    safeFailure(await completeGooglePhotosAuthorization("synthetic-code", state, userId).catch(error => error), "token_exchange");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.saveGooglePhotosConnection).toHaveBeenCalledTimes(1);
    expect(mocks.storagePut).not.toHaveBeenCalled();
    expect(mocks.createGalleryPhoto).not.toHaveBeenCalled();
  });

  it.each(["wrong-owner", "expired"])("rejects %s state before token exchange and consumes it", async kind => {
    const state = await begin();
    if (kind === "expired") states.get(state)!.expiresAt = new Date(Date.now() - 1);
    safeFailure(await completeGooglePhotosAuthorization("synthetic-code", state, kind === "wrong-owner" ? userId + 1 : userId).catch(error => error), "token_exchange");
    expect(states.has(state)).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.saveGooglePhotosConnection).not.toHaveBeenCalled();
  });

  it("classifies token exchange rejection separately and never saves incomplete offline credentials", async () => {
    const state = await begin();
    mocks.fetch.mockResolvedValueOnce(json({ error: "invalid_grant", error_description: privateText }, 400));
    safeFailure(await completeGooglePhotosAuthorization("synthetic-code", state, userId).catch(error => error), "token_exchange", 400, "invalid_grant");
    const nextState = await begin();
    mocks.fetch.mockResolvedValueOnce(json({ access_token: accessToken }));
    safeFailure(await completeGooglePhotosAuthorization("synthetic-code", nextState, userId).catch(error => error), "token_exchange");
    expect(mocks.saveGooglePhotosConnection).not.toHaveBeenCalled();
  });

  it.each(["access_denied", privateText])("only reflects an allowlisted callback provider code (%s)", async providerCode => {
    const location = await callback({ error: providerCode, error_description: privateText });
    expect(location.searchParams.get("reason")).toBe(providerCode === "access_denied" ? "access_denied" : "authorization_failed");
    expect(location.toString()).not.toContain("PRIVATE_PROVIDER_DESCRIPTION");
    expect(mocks.consumeGooglePhotosOAuthState).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    noContentWrites();
  });

  it("redirects token-exchange errors using only their code and logs only safe metadata", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const state = await begin();
    mocks.fetch.mockResolvedValueOnce(json({ error: "invalid_grant", error_description: privateText }, 400));
    const location = await callback({ code: "synthetic-code", state });
    expect(location.searchParams.get("reason")).toBe("invalid_grant");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[Google Photos] OAuth callback failed", { phase: "token_exchange", httpStatus: 400, providerCode: "invalid_grant" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE_PROVIDER_DESCRIPTION");
    expect(mocks.saveGooglePhotosConnection).not.toHaveBeenCalled();
  });

  it("never redirects or logs a raw unexpected DB failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.consumeGooglePhotosOAuthState.mockRejectedValueOnce(new Error(privateText));
    const location = await callback({ code: "synthetic-code", state: "synthetic-state" });
    expect(location.searchParams.get("reason")).toBe("authorization_failed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE_PROVIDER_DESCRIPTION");
    expect(mocks.fetch).not.toHaveBeenCalled();
    noContentWrites();
  });

  it.each(["user", null] as const)("requires an authenticated administrator for callback (%s)", async role => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const location = await callback({ code: "synthetic-code", state: "synthetic-state" }, role);
    expect(location.searchParams.get("reason")).toBe("authorization_failed");
    expect(mocks.consumeGooglePhotosOAuthState).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    noContentWrites();
  });

  it("uses the real callback/context/auth and completes one explicit admin connection", async () => {
    const state = await begin();
    mocks.fetch.mockResolvedValueOnce(json({ access_token: accessToken, refresh_token: refreshToken }));
    const location = await callback({ code: "synthetic-code", state });
    expect(location.searchParams.get("googlePhotos")).toBe("connected");
    expect(location.searchParams.has("reason")).toBe(false);
    expect(mocks.saveGooglePhotosConnection).toHaveBeenCalledTimes(1);
    expect(mocks.storagePut).not.toHaveBeenCalled();
    expect(mocks.createGalleryPhoto).not.toHaveBeenCalled();
  });
});
