import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  consumeGooglePhotosOAuthState,
  createGalleryPhoto,
  createGooglePhotosOAuthState,
  getGalleryPhotoByGooglePhotosSourceItemId,
  getGooglePhotosConnectionForUser,
  saveGooglePhotosConnection,
} from "./db";
import { ENV } from "./_core/env";
import { storagePut } from "./storage";

const GOOGLE_PHOTOS_PICKER_SCOPE = "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";
const GOOGLE_OAUTH_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_PICKER_BASE_URL = "https://photospicker.googleapis.com/v1";
const OAUTH_STATE_TTL_MILLISECONDS = 10 * 60 * 1000;
const MAX_IMPORTED_PHOTOS = 100;
const MAX_IMPORTED_FILE_SIZE = 20 * 1024 * 1024;
const GOOGLE_PHOTOS_REQUEST_TIMEOUT_MILLISECONDS = 20_000;
const supportedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);
type SupportedGooglePhotosMimeType = "image/jpeg" | "image/png" | "image/webp" | "image/avif" | "image/gif";

const filenameMimeTypes: Record<string, SupportedGooglePhotosMimeType> = {
  avif: "image/avif", gif: "image/gif", jpeg: "image/jpeg", jpe: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp",
};

function normalizedMimeType(value?: string | null) {
  const normalized = value?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized === "image/jpg" || normalized === "image/pjpeg") return "image/jpeg";
  if (normalized === "image/x-png") return "image/png";
  if (normalized === "image/x-webp") return "image/webp";
  return normalized;
}

export function resolveGooglePhotosImageMimeType(values: { responseMimeType?: string | null; declaredMimeType?: string | null; filename?: string | null }): SupportedGooglePhotosMimeType | null {
  for (const candidate of [normalizedMimeType(values.responseMimeType), normalizedMimeType(values.declaredMimeType)]) {
    if (supportedMimeTypes.has(candidate)) return candidate as SupportedGooglePhotosMimeType;
  }
  const extension = values.filename?.split(".").pop()?.toLowerCase() ?? "";
  return filenameMimeTypes[extension] ?? null;
}

export function getGooglePhotosFilename(itemId: string, filename?: string | null, mimeType?: string | null) {
  const supplied = filename?.trim();
  if (supplied) return supplied;
  const extension = resolveGooglePhotosImageMimeType({ declaredMimeType: mimeType })?.split("/")[1] ?? "jpg";
  return `google-photo-${itemId}.${extension === "jpeg" ? "jpg" : extension}`;
}

type GoogleTokenResponse = { access_token?: string; refresh_token?: string; scope?: string };
type PickedMediaItem = { id: string; type: "PHOTO" | "VIDEO" | string; mediaFile?: { baseUrl?: string; mimeType?: string; filename?: string } };

type GooglePhotosPhase = "token_refresh" | "token_exchange" | "picker";
const safeProviderCodes = new Set([
  "invalid_grant", "invalid_client", "unauthorized_client", "invalid_request", "invalid_scope", "unsupported_grant_type",
  "access_denied", "temporarily_unavailable", "server_error",
  "INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "NOT_FOUND", "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION", "UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED",
]);
const reconnectMessage = "Google Photos 연결이 만료되었거나 취소되었습니다. 다시 연결해 주세요.";
const configurationMessage = "Google Photos OAuth 설정을 확인해 주세요. 관리자에게 문의해 주세요.";

export function getGooglePhotosSafeProviderCode(value: unknown): string | undefined {
  return typeof value === "string" && safeProviderCodes.has(value) ? value : undefined;
}

/** Only static guidance and allowlisted metadata may reach tRPC messages or callback logs. */
export class GooglePhotosError extends Error {
  readonly providerCode?: string;

  constructor(message: string, readonly phase: GooglePhotosPhase, readonly httpStatus?: number, providerCode?: string) {
    const safeCode = getGooglePhotosSafeProviderCode(providerCode);
    const details = [phase, httpStatus ? `HTTP ${httpStatus}` : null, safeCode].filter(Boolean).join(" / ");
    super(`${message} (${details})`);
    this.name = "GooglePhotosError";
    this.providerCode = safeCode;
  }
}

function providerFailure(phase: GooglePhotosPhase, httpStatus: number, payload: Record<string, unknown> | null) {
  const providerError = payload?.error;
  const code = getGooglePhotosSafeProviderCode(typeof providerError === "string" ? providerError :
    providerError && typeof providerError === "object" ? (providerError as { status?: unknown }).status : undefined);
  let message = phase === "picker" ? "Google Photos 사진 선택 요청에 실패했습니다. 잠시 후 다시 시도해 주세요." :
    "Google Photos 인증 요청에 실패했습니다. 다시 연결해 주세요.";
  if (code === "invalid_client" || code === "unauthorized_client") message = configurationMessage;
  else if (phase === "token_refresh" && code === "invalid_grant") message = reconnectMessage;
  else if (httpStatus === 429 || httpStatus >= 500 || code === "temporarily_unavailable" || code === "server_error") {
    message = "Google Photos 서비스가 일시적으로 응답하지 않습니다. 잠시 후 다시 시도해 주세요.";
  } else if (phase === "picker") {
    if (httpStatus === 400) message = "Google Photos 사진 선택 요청을 처리할 수 없습니다. 새 사진 선택을 시작해 주세요.";
    else if (httpStatus === 401) message = "Google Photos 사진 선택 권한이 거부되었습니다. 다시 연결해 주세요.";
    else if (httpStatus === 403) message = "Google Photos 사진 선택 권한 또는 API 설정을 확인해 주세요. 관리자에게 문의해 주세요.";
    else if (httpStatus === 404) message = "Google Photos 사진 선택 세션을 찾을 수 없습니다. 새 사진 선택을 시작해 주세요.";
  }
  return new GooglePhotosError(message, phase, httpStatus, code);
}

function requiredGooglePhotosConfig(phase: GooglePhotosPhase = "token_exchange") {
  if (!ENV.googlePhotosClientId || !ENV.googlePhotosClientSecret) throw new GooglePhotosError(configurationMessage, phase);
  return { clientId: ENV.googlePhotosClientId, clientSecret: ENV.googlePhotosClientSecret };
}

export function getGooglePhotosRedirectUri() {
  return process.env.GOOGLE_PHOTOS_REDIRECT_URI ?? "https://graceway-baptist.org/api/google-photos/callback";
}

function encryptionKey() {
  if (!ENV.cookieSecret) throw new Error("Server encryption key is not configured");
  return createHash("sha256").update(`graceway-google-photos:${ENV.cookieSecret}`).digest();
}

export function encryptGooglePhotosRefreshToken(refreshToken: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${authTag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptGooglePhotosRefreshToken(value: string) {
  const [ivPart, authTagPart, ciphertextPart] = value.split(".");
  if (!ivPart || !authTagPart || !ciphertextPart) throw new Error("Stored Google Photos authorization is invalid");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivPart, "base64url"));
  decipher.setAuthTag(Buffer.from(authTagPart, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextPart, "base64url")), decipher.final()]).toString("utf8");
}

export async function beginGooglePhotosAuthorization(userId: number) {
  const { clientId } = requiredGooglePhotosConfig();
  const state = randomUUID();
  await createGooglePhotosOAuthState(state, userId, new Date(Date.now() + OAUTH_STATE_TTL_MILLISECONDS));
  const url = new URL(GOOGLE_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", getGooglePhotosRedirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", `${GOOGLE_PHOTOS_PICKER_SCOPE} openid email`);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  return { authorizationUrl: url.toString(), expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MILLISECONDS) };
}

async function googlePhotosFetchJson(url: string, phase: GooglePhotosPhase, init?: RequestInit) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let httpStatus: number | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new GooglePhotosError("Google Photos 요청 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.", phase, httpStatus));
    }, GOOGLE_PHOTOS_REQUEST_TIMEOUT_MILLISECONDS);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const response = await fetch(url, { ...init, signal: controller.signal });
      httpStatus = response.status;
      const parsed: unknown = await response.json().catch(() => null);
      const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
      if (!response.ok) throw providerFailure(phase, response.status, payload);
      if (!payload) throw new GooglePhotosError("Google Photos 응답을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.", phase, response.status);
      return { payload, httpStatus: response.status };
    })()]);
  } catch (error) {
    if (error instanceof GooglePhotosError) throw error;
    throw new GooglePhotosError("Google Photos에 연결할 수 없습니다. 네트워크를 확인한 후 다시 시도해 주세요.", phase);
  } finally {
    clearTimeout(timer);
  }
}

async function requestToken(body: URLSearchParams, phase: "token_refresh" | "token_exchange") {
  const { payload, httpStatus } = await googlePhotosFetchJson(GOOGLE_OAUTH_TOKEN_URL, phase,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  if (typeof payload.access_token !== "string" || !payload.access_token) {
    throw new GooglePhotosError("Google Photos 인증 응답을 확인할 수 없습니다. 다시 연결해 주세요.", phase, httpStatus);
  }
  return payload as GoogleTokenResponse;
}

export async function completeGooglePhotosAuthorization(code: string, state: string, userId: number) {
  const csrfState = await consumeGooglePhotosOAuthState(state);
  if (!csrfState || csrfState.userId !== userId) throw new GooglePhotosError("Google Photos 연결 요청이 만료되었거나 유효하지 않습니다. 다시 연결해 주세요.", "token_exchange");
  const { clientId, clientSecret } = requiredGooglePhotosConfig();
  const token = await requestToken(new URLSearchParams({
    code, client_id: clientId, client_secret: clientSecret, redirect_uri: getGooglePhotosRedirectUri(), grant_type: "authorization_code",
  }), "token_exchange");
  if (typeof token.refresh_token !== "string" || !token.refresh_token) throw new GooglePhotosError("Google Photos 오프라인 연결 권한을 받지 못했습니다. 다시 연결해 주세요.", "token_exchange");
  return saveGooglePhotosConnection({
    userId,
    googleAccountEmail: null,
    encryptedRefreshToken: encryptGooglePhotosRefreshToken(token.refresh_token),
    scope: typeof token.scope === "string" ? token.scope : GOOGLE_PHOTOS_PICKER_SCOPE,
  });
}

async function getGooglePhotosAccessToken(userId: number) {
  const connection = await getGooglePhotosConnectionForUser(userId);
  if (!connection) throw new GooglePhotosError("먼저 Google Photos를 연결해 주세요.", "token_refresh");
  const { clientId, clientSecret } = requiredGooglePhotosConfig("token_refresh");
  let refreshToken: string;
  try {
    refreshToken = decryptGooglePhotosRefreshToken(connection.encryptedRefreshToken);
  } catch {
    throw new GooglePhotosError(reconnectMessage, "token_refresh");
  }
  const token = await requestToken(new URLSearchParams({
    client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token",
  }), "token_refresh");
  return token.access_token!;
}

async function pickerFetch<T>(url: string, accessToken: string, init?: RequestInit) {
  const { payload } = await googlePhotosFetchJson(url, "picker",
    { ...init, headers: { Authorization: `Bearer ${accessToken}`, ...(init?.headers ?? {}) } });
  return payload as T;
}

export async function createGooglePhotosPickerSession(userId: number) {
  const accessToken = await getGooglePhotosAccessToken(userId);
  const session = await pickerFetch<{ id?: string; pickerUri?: string; pollingConfig?: { pollInterval?: string; timeoutIn?: string } }>(
    `${GOOGLE_PICKER_BASE_URL}/sessions?requestId=${randomUUID()}`,
    accessToken,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  );
  if (!session.id || !session.pickerUri) throw new GooglePhotosError("Google Photos 사진 선택 세션을 만들 수 없습니다. 새 사진 선택을 시작해 주세요.", "picker");
  return { sessionId: session.id, pickerUri: session.pickerUri, pollingConfig: session.pollingConfig ?? null };
}

export async function getGooglePhotosPickerSession(userId: number, sessionId: string) {
  const accessToken = await getGooglePhotosAccessToken(userId);
  return pickerFetch<{ id?: string; mediaItemsSet?: boolean; pollingConfig?: { pollInterval?: string; timeoutIn?: string } }>(
    `${GOOGLE_PICKER_BASE_URL}/sessions/${encodeURIComponent(sessionId)}`,
    accessToken,
  );
}

export async function importGooglePhotosSelection(userId: number, albumId: number, sessionId: string) {
  const accessToken = await getGooglePhotosAccessToken(userId);
  const session = await pickerFetch<{ mediaItemsSet?: boolean }>(`${GOOGLE_PICKER_BASE_URL}/sessions/${encodeURIComponent(sessionId)}`, accessToken);
  if (session.mediaItemsSet !== true) throw new GooglePhotosError("Google Photos에서 사진을 선택하고 완료를 누른 후 가져와 주세요.", "picker");

  const pickedItems: PickedMediaItem[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL(`${GOOGLE_PICKER_BASE_URL}/mediaItems`);
    url.searchParams.set("sessionId", sessionId);
    url.searchParams.set("pageSize", String(Math.min(100, MAX_IMPORTED_PHOTOS - pickedItems.length)));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const page = await pickerFetch<{ mediaItems?: PickedMediaItem[]; nextPageToken?: string }>(url.toString(), accessToken);
    pickedItems.push(...(page.mediaItems ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken && pickedItems.length < MAX_IMPORTED_PHOTOS);

  let imported = 0;
  let skipped = 0;
  let unsupported = 0;
  const diagnostics = { nonPhoto: 0, duplicate: 0, downloadFailed: 0, unsupportedFormat: 0, tooLarge: 0 };
  for (const item of pickedItems) {
    const mediaFile = item.mediaFile;
    if (item.type !== "PHOTO" || !mediaFile?.baseUrl) { unsupported += 1; diagnostics.nonPhoto += 1; continue; }
    if (await getGalleryPhotoByGooglePhotosSourceItemId(item.id)) { skipped += 1; diagnostics.duplicate += 1; continue; }
    // Picker media URLs are temporary resources associated with the selected
    // session. Include the same OAuth token used for the Picker API so Google
    // returns image bytes instead of an unauthenticated HTML/error response.
    const source = await fetch(`${mediaFile.baseUrl}=w2048-h2048`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const filename = getGooglePhotosFilename(item.id, mediaFile.filename, mediaFile.mimeType);
    const mimeType = resolveGooglePhotosImageMimeType({
      responseMimeType: source.headers.get("content-type"), declaredMimeType: mediaFile.mimeType, filename,
    });
    const expectedSize = Number(source.headers.get("content-length") ?? 0);
    if (!source.ok) { unsupported += 1; diagnostics.downloadFailed += 1; continue; }
    if (!mimeType) { unsupported += 1; diagnostics.unsupportedFormat += 1; continue; }
    if (expectedSize && expectedSize > MAX_IMPORTED_FILE_SIZE) { unsupported += 1; diagnostics.tooLarge += 1; continue; }
    const buffer = Buffer.from(await source.arrayBuffer());
    if (!buffer.byteLength) { unsupported += 1; diagnostics.downloadFailed += 1; continue; }
    if (buffer.byteLength > MAX_IMPORTED_FILE_SIZE) { unsupported += 1; diagnostics.tooLarge += 1; continue; }
    const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const { key, url } = await storagePut(`church-gallery/${albumId}/google-${item.id}-${safeFilename}`, buffer, mimeType);
    await createGalleryPhoto({
      albumId, filename, storageKey: key, storageUrl: url, mimeType, fileSize: buffer.byteLength,
      captionKo: null, captionEn: null, altTextKo: null, altTextEn: null, source: "google_photos", sourceItemId: item.id,
      sortOrder: imported, status: "draft", uploadedBy: userId,
    });
    imported += 1;
  }
  return { imported, skipped, unsupported, totalSelected: pickedItems.length, diagnostics };
}
