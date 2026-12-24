// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MutationCallbacks = {
  retry?: boolean;
  onSuccess?: (result: any) => unknown;
  onError?: (error: Error) => unknown;
  onSettled?: () => unknown;
};
type MutationControl = {
  calls: ReturnType<typeof vi.fn>;
  retry?: boolean;
  succeed?: (result?: any) => Promise<void>;
  fail?: (error: Error) => Promise<void>;
};
const mocks = vi.hoisted(() => ({
  mutations: {} as Record<string, MutationControl>,
  connected: true,
  connectionError: null as Error | null,
  connectionRefetch: vi.fn(),
  pickerRefetch: vi.fn(),
  pickerQueryOptions: vi.fn(),
  connectionQueryOptions: vi.fn(),
  galleryInvalidate: vi.fn(),
  albumRefetch: vi.fn(),
}));

vi.mock("@/lib/trpc", async () => {
  const { useState } = await import("react");
  const mutation = (name: string) => ({
    useMutation: (callbacks: MutationCallbacks = {}) => {
      const [isPending, setPending] = useState(false);
      const [error, setError] = useState<Error | null>(null);
      const control = mocks.mutations[name] ??= { calls: vi.fn() };
      control.retry = callbacks.retry;
      // Keep a failed hook's error when a different operation succeeds, like
      // React Query. The UI must not prioritize unrelated old hook errors.
      control.succeed = async (result) => {
        setPending(false);
        setError(null);
        await callbacks.onSuccess?.(result);
        await callbacks.onSettled?.();
      };
      control.fail = async (nextError) => {
        setPending(false);
        setError(nextError);
        await callbacks.onError?.(nextError);
        await callbacks.onSettled?.();
      };
      return {
        isPending,
        error,
        mutate: (input: unknown) => {
          control.calls(input);
          setPending(true);
          setError(null);
        },
      };
    },
  });
  const album = {
    id: 7, titleKo: "복구 테스트 앨범", titleEn: null,
    descriptionKo: null, descriptionEn: null, albumDate: null,
    category: "other", status: "draft", coverPhotoId: null, photos: [],
  };
  return {
    trpc: {
      useUtils: () => ({ gallery: {
        listAdmin: { invalidate: mocks.galleryInvalidate },
        listAlbums: { invalidate: mocks.galleryInvalidate },
      } }),
      gallery: {
        listAdmin: { useQuery: () => ({ data: [album], isLoading: false }) },
        getAdminAlbum: { useQuery: (_input: unknown, options: { enabled: boolean }) => ({
          data: options.enabled ? album : undefined, isLoading: false,
          refetch: mocks.albumRefetch,
        }) },
        ...Object.fromEntries([
          "createAlbum", "updateAlbum", "deleteAlbum", "uploadPhoto",
          "updatePhoto", "publishDraftPhotos", "hidePhotos", "deletePhotos", "deletePhoto",
        ].map((name) => [name, mutation(`gallery.${name}`)])),
      },
      googlePhotos: {
        connectionStatus: { useQuery: (_input: unknown, options: unknown) => {
          mocks.connectionQueryOptions(options);
          return {
            data: { connected: mocks.connected }, error: mocks.connectionError,
            refetch: mocks.connectionRefetch,
          };
        } },
        getPickerSession: { useQuery: (_input: unknown, options: unknown) => {
          mocks.pickerQueryOptions(options);
          return { refetch: mocks.pickerRefetch, isFetching: false };
        } },
        ...Object.fromEntries([
          "beginAuthorization", "createPickerSession", "importSelection", "disconnect",
        ].map((name) => [name, mutation(name)])),
      },
    },
  };
});
import AdminGalleryPanel from "../client/src/components/AdminGalleryPanel";

const picker = { sessionId: "synthetic-picker-session", pickerUri: "https://photos.google.com/picker/synthetic/" };
const expired = "Google Photos 연결이 만료되었거나 취소되었습니다. Google Photos를 다시 연결해 주세요. (토큰 갱신 / HTTP 400 / invalid_grant)";
const imported = { imported: 2, diagnostics: { duplicate: 0, nonPhoto: 0, unsupportedFormat: 0, tooLarge: 0, downloadFailed: 0 } };
const calls = (name: string) => mocks.mutations[name].calls;
const succeed = (name: string, result?: any) => act(async () => { await mocks.mutations[name].succeed!(result); });
const fail = (name: string, message: string) => act(async () => { await mocks.mutations[name].fail!(new Error(message)); });
const mountAlbum = async () => {
  const view = render(React.createElement(AdminGalleryPanel));
  await userEvent.click(screen.getByRole("button", { name: /복구 테스트 앨범/ }));
  return view;
};
const selectPhotos = async () => {
  await userEvent.click(screen.getByRole("button", { name: "사진 선택" }));
  await succeed("createPickerSession", picker);
};
const importButton = () => screen.getByRole("button", { name: "선택한 사진 가져오기" });

beforeEach(() => {
  vi.stubGlobal("React", React);
  mocks.mutations = {};
  mocks.connected = true;
  mocks.connectionError = null;
  mocks.connectionRefetch.mockReset().mockResolvedValue({ data: { connected: false }, error: null });
  mocks.pickerRefetch.mockReset().mockResolvedValue({ data: { mediaItemsSet: true }, error: null });
  mocks.pickerQueryOptions.mockClear();
  mocks.connectionQueryOptions.mockClear();
  mocks.galleryInvalidate.mockReset().mockResolvedValue(undefined);
  mocks.albumRefetch.mockReset().mockResolvedValue({ data: undefined });
  window.history.replaceState(null, "", "/admin/gallery");
  vi.spyOn(window, "open").mockImplementation(() => null);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Admin Gallery Google Photos explicit recovery", () => {
  it("labels saved metadata honestly and reconnects without disconnecting, even with no selected album", async () => {
    const view = render(React.createElement(AdminGalleryPanel));
    expect(screen.getByText("Google Photos 연결 저장됨")).toBeTruthy();
    expect(screen.queryByText("Google Photos 연결됨")).toBeNull();
    expect(screen.getByText(/유효성은 사진 선택·가져오기 시 확인/)).toBeTruthy();
    for (const name of ["beginAuthorization", "createPickerSession", "importSelection", "disconnect"]) {
      expect(calls(name)).not.toHaveBeenCalled();
    }
    await userEvent.click(screen.getByRole("button", { name: "Google Photos 다시 연결" }));
    expect(calls("beginAuthorization")).toHaveBeenCalledTimes(1);
    expect(calls("disconnect")).not.toHaveBeenCalled();
    await fail("beginAuthorization", "Google Photos 연결 설정을 확인해 주세요.");
    expect(screen.getByRole("alert").textContent).toContain("연결 설정을 확인");
    expect((screen.getByRole("button", { name: "Google Photos 다시 연결" }) as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Google Photos 다시 연결" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls("beginAuthorization")).toHaveBeenCalledTimes(2);
    expect(calls("disconnect")).not.toHaveBeenCalled();
    view.unmount();
  });

  it("ends a failed create's waiting state and shows its error instead of stale success/instructions", async () => {
    window.history.replaceState(null, "", "/admin/gallery?googlePhotos=connected");
    await mountAlbum();
    expect(screen.getByText(/연결이 저장되었습니다/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "사진 선택" }));
    expect(screen.queryByText(/연결이 저장되었습니다/)).toBeNull();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    await fail("createPickerSession", expired);
    expect(screen.getByRole("alert").textContent).toBe(expired);
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/사진 선택을 기다리고/)).toBeNull();
    expect(screen.queryByText(/Google Photos 창에서 사진을 선택한 뒤/)).toBeNull();
    expect(screen.queryByRole("button", { name: "선택한 사진 가져오기" })).toBeNull();
    expect((screen.getByRole("button", { name: "사진 선택" }) as HTMLButtonElement).disabled).toBe(false);
    expect(window.open).not.toHaveBeenCalled();
    expect(calls("importSelection")).not.toHaveBeenCalled();
  });

  it("clears an older failed mutation when a new Picker succeeds and keeps the official autoclose URI", async () => {
    await mountAlbum();
    await userEvent.click(screen.getByRole("button", { name: "Google Photos 다시 연결" }));
    await fail("beginAuthorization", "이전 연결 오류");
    await selectPhotos();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/사진을 선택한 뒤 ‘완료’/)).toBeTruthy();
    expect(window.open).toHaveBeenCalledWith("https://photos.google.com/picker/synthetic/autoclose", "_blank", "noopener,noreferrer");
    expect(calls("importSelection")).not.toHaveBeenCalled();
    expect(mocks.pickerRefetch).not.toHaveBeenCalled();
  });

  it("checks explicit refetch errors BEFORE stale mediaItemsSet data and never imports on a status failure", async () => {
    await mountAlbum();
    await selectPhotos();
    mocks.pickerRefetch.mockResolvedValue({ error: new Error(expired), data: { mediaItemsSet: true } });
    await userEvent.click(importButton());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(expired));
    expect(mocks.pickerRefetch).toHaveBeenCalledTimes(1);
    expect(calls("importSelection")).not.toHaveBeenCalled();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/Google Photos 창에서 사진을 선택한 뒤/)).toBeNull();
    expect((importButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it("ends the checking state on a rejected status refetch without importing or leaking the thrown text", async () => {
    await mountAlbum();
    await selectPhotos();
    mocks.pickerRefetch.mockRejectedValue(new Error("private upstream transport text"));
    await userEvent.click(importButton());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("선택 완료 여부를 확인하지 못했습니다"));
    expect(screen.getByRole("alert").textContent).not.toContain("private upstream");
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(calls("importSelection")).not.toHaveBeenCalled();
  });

  it("warns when Done is not set, then imports only after another explicit click and clears an older error", async () => {
    await mountAlbum();
    await selectPhotos();
    mocks.pickerRefetch.mockResolvedValueOnce({ error: new Error(expired), data: { mediaItemsSet: true } });
    await userEvent.click(importButton());
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    mocks.pickerRefetch.mockResolvedValueOnce({ data: { mediaItemsSet: false }, error: null });
    await userEvent.click(importButton());
    await waitFor(() => expect(screen.getByText(/‘완료’를 누른 뒤 다시 가져오기를/)).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls("importSelection")).not.toHaveBeenCalled();
    expect(mocks.pickerRefetch).toHaveBeenCalledTimes(2);
    await userEvent.click(importButton());
    await waitFor(() => expect(calls("importSelection")).toHaveBeenCalledTimes(1));
    expect(calls("importSelection")).toHaveBeenCalledWith({ albumId: 7, sessionId: picker.sessionId });
    await fail("importSelection", "선택한 사진을 가져오지 못했습니다.");
    expect(screen.getByRole("alert").textContent).toContain("가져오지 못했습니다");
    expect(screen.queryByRole("progressbar")).toBeNull();
    await userEvent.click(importButton());
    await waitFor(() => expect(calls("importSelection")).toHaveBeenCalledTimes(2));
    await succeed("importSelection", imported);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("2장을 초안으로 가져왔습니다.")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("button", { name: "선택한 사진 가져오기" })).toBeNull();
    expect(mocks.galleryInvalidate).toHaveBeenCalledTimes(2);
    expect(calls("gallery.publishDraftPhotos")).not.toHaveBeenCalled();
    expect(calls("gallery.updateAlbum")).not.toHaveBeenCalled();
  });

  it("shows connection query failures before information, without requiring an album or auto consent", () => {
    window.history.replaceState(null, "", "/admin/gallery?googlePhotos=connected");
    mocks.connectionError = new Error("Google Photos 연결 정보를 읽지 못했습니다.");
    render(React.createElement(AdminGalleryPanel));
    const alert = screen.getByRole("alert");
    const information = screen.getByText(/연결이 저장되었습니다/);
    expect(alert.textContent).toContain("연결 정보를 읽지 못했습니다");
    expect(alert.compareDocumentPosition(information) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(calls("beginAuthorization")).not.toHaveBeenCalled();
    expect(calls("disconnect")).not.toHaveBeenCalled();
    expect(mocks.connectionQueryOptions).toHaveBeenLastCalledWith({ retry: false });
  });

  it("shows disconnect failures without an album, and uses the latest operation error rather than an old mutation priority", async () => {
    render(React.createElement(AdminGalleryPanel));
    await userEvent.click(screen.getByRole("button", { name: "Google Photos 다시 연결" }));
    await fail("beginAuthorization", "이전 인증 오류");
    await userEvent.click(screen.getByRole("button", { name: "연결 해제" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await fail("disconnect", "사이트의 연결을 해제하지 못했습니다.");
    expect(screen.getByRole("alert").textContent).toBe("사이트의 연결을 해제하지 못했습니다.");
    expect(mocks.connectionRefetch).not.toHaveBeenCalled();
  });

  it("disconnects only on click and clears Picker/waiting/message/error without implying provider revocation", async () => {
    await mountAlbum();
    await selectPhotos();
    expect(calls("disconnect")).not.toHaveBeenCalled();
    await userEvent.click(screen.getAllByRole("button", { name: "연결 해제" })[0]);
    await fail("disconnect", "임시 연결 해제 오류");
    expect(screen.getByRole("alert").textContent).toBe("임시 연결 해제 오류");
    expect(screen.queryByRole("progressbar")).toBeNull();
    await userEvent.click(screen.getAllByRole("button", { name: "연결 해제" })[0]);
    await succeed("disconnect", { success: true });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("button", { name: "선택한 사진 가져오기" })).toBeNull();
    expect(screen.queryByText(/사진을 선택한 뒤 ‘완료’/)).toBeNull();
    expect(screen.getByText(/Google 계정 권한은 취소되지 않습니다/)).toBeTruthy();
    expect(mocks.connectionRefetch).toHaveBeenCalledTimes(1);
    expect(calls("disconnect")).toHaveBeenCalledTimes(2);
    expect(calls("importSelection")).not.toHaveBeenCalled();
    expect(calls("gallery.deleteAlbum")).not.toHaveBeenCalled();
    expect(calls("gallery.deletePhotos")).not.toHaveBeenCalled();
  });

  it("cleans up an actively waiting Picker on successful explicit disconnect", async () => {
    await mountAlbum();
    await selectPhotos();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    await userEvent.click(screen.getAllByRole("button", { name: "연결 해제" })[0]);
    await succeed("disconnect", { success: true });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("button", { name: "선택한 사진 가져오기" })).toBeNull();
    expect(screen.queryByText(/사진을 선택한 뒤 ‘완료’/)).toBeNull();
    expect(calls("disconnect")).toHaveBeenCalledTimes(1);
    expect(calls("importSelection")).not.toHaveBeenCalled();
  });

  it("does not automatically create/verify/import/reconnect on mount, album selection, remount or Picker success", async () => {
    const view = await mountAlbum();
    for (const name of ["beginAuthorization", "createPickerSession", "importSelection", "disconnect"]) {
      expect(calls(name)).not.toHaveBeenCalled();
      expect(mocks.mutations[name].retry).toBe(false);
    }
    expect(mocks.pickerRefetch).not.toHaveBeenCalled();
    expect(mocks.pickerQueryOptions).toHaveBeenLastCalledWith({ enabled: false, retry: false });
    await selectPhotos();
    expect(calls("createPickerSession")).toHaveBeenCalledTimes(1);
    expect(mocks.pickerRefetch).not.toHaveBeenCalled();
    expect(calls("importSelection")).not.toHaveBeenCalled();
    view.unmount();
    await mountAlbum();
    expect(calls("createPickerSession")).toHaveBeenCalledTimes(1);
    expect(calls("beginAuthorization")).not.toHaveBeenCalled();
    expect(calls("importSelection")).not.toHaveBeenCalled();
    expect(calls("disconnect")).not.toHaveBeenCalled();
    expect(mocks.pickerRefetch).not.toHaveBeenCalled();
  });
});
