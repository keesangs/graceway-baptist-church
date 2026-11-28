// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
type Controls = { speaker: string; speed: number; temperature: number };
type SaveCallbacks = { onSuccess: (next: { settings: Controls }) => void; onError: (error: Error) => void };
type SaveRequest = { patch: Partial<Controls>; callbacks: SaveCallbacks };
const mocks = vi.hoisted(() => ({
  save: vi.fn(), refetch: vi.fn(), fail: false, deferred: false,
  requests: [] as SaveRequest[],
  controls: { speaker: "Dennis", speed: 1.1, temperature: 1.1 },
}));
vi.mock("@/lib/trpc", () => ({ trpc: { discordTts: {
  voices: { useQuery: () => ({ data: { voices: [
    { id: "Dennis", name: "Dennis", kind: "preset" }, { id: "Ashley", name: "Ashley", kind: "preset" }, { id: "custom-1", name: "Church custom", kind: "custom" },
  ], presetCount: 127, customCount: 1, source: "live", warning: null }, refetch: mocks.refetch, isFetching: false }) },
  configure: { useMutation: () => ({ mutate: (patch: Partial<Controls>, callbacks: SaveCallbacks) => {
    mocks.save(patch);
    if (mocks.deferred) { mocks.requests.push({ patch, callbacks }); return; }
    if (mocks.fail) { callbacks.onError(new Error("database unavailable")); return; }
    mocks.controls = { ...mocks.controls, ...patch };
    callbacks.onSuccess({ settings: mocks.controls });
  } }) },
} } }));
import DiscordVoiceControls from "../client/src/components/DiscordVoiceControls";
beforeEach(() => { vi.stubGlobal("React", React); mocks.save.mockClear(); mocks.refetch.mockClear(); mocks.fail = false; mocks.deferred = false; mocks.requests = []; mocks.controls = { speaker: "Dennis", speed: 1.1, temperature: 1.1 }; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const mount = () => render(React.createElement(DiscordVoiceControls, { settings: mocks.controls, onSaved: mocks.refetch }));
const advance = (milliseconds: number) => act(() => { vi.advanceTimersByTime(milliseconds); });
const resolveSave = () => act(() => {
  const request = mocks.requests.shift();
  if (!request) throw new Error("No pending save to resolve");
  mocks.controls = { ...mocks.controls, ...request.patch };
  request.callbacks.onSuccess({ settings: mocks.controls });
});
const rejectSave = () => act(() => {
  const request = mocks.requests.shift();
  if (!request) throw new Error("No pending save to reject");
  request.callbacks.onError(new Error("database unavailable"));
});

describe("voice picker and fine sliders", () => {
  it("initializes from saved server controls and shows custom voices and real control meanings", () => {
    mocks.controls = { speaker: "Ashley", speed: 1.23, temperature: 0.88 };
    mount();
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("Ashley");
    const rate = screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }) as HTMLInputElement;
    expect(rate.value).toBe("1.23"); expect(rate.step).toBe("0.01");
    expect((screen.getByRole("slider", { name: "표현·억양 변화 / Expressiveness" }) as HTMLInputElement).value).toBe("0.88");
    expect(screen.getByRole("option", { name: "Church custom" })).toBeTruthy();
    expect(screen.getByText(/감정·음높이의 정확한 지정은 아니며/)).toBeTruthy();
    expect(screen.getByText("음높이를 유지하는 오디오 배속 보정. 다음 합성 문장·문단부터 적용되며 이미 재생 중인 오디오는 바뀌지 않습니다.")).toBeTruthy();
    expect(screen.getByText(/저장 완료 후 다음 합성 문장·문단부터 반영됩니다/)).toBeTruthy();
    expect(screen.queryByText(/실제 Inworld speaking_rate/)).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });
  it("applies a selected voice immediately as a partial patch", async () => {
    mount();
    await userEvent.selectOptions(screen.getByRole("combobox"), "Ashley");
    expect(mocks.save).toHaveBeenCalledWith({ speaker: "Ashley" });
    expect(screen.getByText("적용·저장 완료")).toBeTruthy();
    expect((screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }) as HTMLInputElement).value).toBe("1.1");
  });
  it("debounces multiple slider movements and saves the last precise value", async () => {
    mount();
    const rate = screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" });
    fireEvent.change(rate, { target: { value: "1.12" } });
    fireEvent.change(rate, { target: { value: "1.17" } });
    expect(mocks.save).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
    expect(mocks.save).toHaveBeenCalledWith({ speed: 1.17 });
  });
  it("offers 0.01 keyboard-accessible adjustments and restores Dennis / 1.10", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "표현·억양 변화 / Expressiveness increase 0.01" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith({ temperature: 1.11 }));
    await userEvent.click(screen.getByRole("button", { name: /기본값 복원/ }));
    expect(mocks.save).toHaveBeenLastCalledWith({ speaker: "Dennis", speed: 1.1, temperature: 1.1 });
  });
  it("reports a failed save and lets the administrator retry without falsely claiming success", async () => {
    mocks.fail = true; mount();
    await userEvent.selectOptions(screen.getByRole("combobox"), "Ashley");
    expect(screen.getByRole("alert").textContent).toContain("database unavailable");
    expect(screen.queryByText("적용·저장 완료")).toBeNull();
    mocks.fail = false;
    await userEvent.click(screen.getByRole("button", { name: "다시 적용 / Retry" }));
    expect(screen.getByText("적용·저장 완료")).toBeTruthy();
  });

  describe("single-flight asynchronous saves", () => {
    beforeEach(() => { vi.useFakeTimers(); mocks.deferred = true; });

    it("includes a failed speed delta in the next immediate speaker save", () => {
      mount();
      const rate = screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }) as HTMLInputElement;
      fireEvent.change(rate, { target: { value: "1.23" } });
      advance(399);
      expect(mocks.save).not.toHaveBeenCalled();
      advance(1);
      expect(mocks.save).toHaveBeenLastCalledWith({ speed: 1.23 });
      rejectSave();
      expect(screen.getByRole("alert").textContent).toContain("database unavailable");
      expect(rate.value).toBe("1.23");
      advance(2000);
      expect(mocks.save).toHaveBeenCalledTimes(1);

      fireEvent.change(screen.getByRole("combobox"), { target: { value: "Ashley" } });
      expect(mocks.save).toHaveBeenCalledTimes(2);
      expect(mocks.save).toHaveBeenLastCalledWith({ speed: 1.23, speaker: "Ashley" });
      expect(screen.queryByText("적용·저장 완료")).toBeNull();
      expect(mocks.refetch).not.toHaveBeenCalled();
      resolveSave();
      expect(mocks.controls).toEqual({ speaker: "Ashley", speed: 1.23, temperature: 1.1 });
      expect(rate.value).toBe("1.23");
      expect(screen.getByText("적용·저장 완료")).toBeTruthy();
      expect(mocks.refetch).toHaveBeenCalledTimes(1);
    });

    it("coalesces edits behind an unresolved request without success or draft rollback", () => {
      mount();
      const rate = screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }) as HTMLInputElement;
      const expression = screen.getByRole("slider", { name: "표현·억양 변화 / Expressiveness" }) as HTMLInputElement;
      fireEvent.change(rate, { target: { value: "1.12" } });
      advance(400);
      fireEvent.change(rate, { target: { value: "1.17" } });
      fireEvent.change(expression, { target: { value: "0.88" } });
      advance(400);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "Ashley" } });
      expect(mocks.save).toHaveBeenCalledTimes(1);
      expect(mocks.requests).toHaveLength(1);
      expect(rate.value).toBe("1.17");
      resolveSave();
      expect(mocks.save).toHaveBeenCalledTimes(2);
      expect(mocks.requests).toHaveLength(1);
      expect(mocks.save).toHaveBeenLastCalledWith({ speed: 1.17, temperature: 0.88, speaker: "Ashley" });
      expect(rate.value).toBe("1.17");
      expect(expression.value).toBe("0.88");
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("Ashley");
      expect(screen.queryByText("적용·저장 완료")).toBeNull();
      expect(mocks.refetch).not.toHaveBeenCalled();
      resolveSave();
      expect(screen.getByText("적용·저장 완료")).toBeTruthy();
      expect(mocks.refetch).toHaveBeenCalledTimes(1);
      expect(mocks.requests).toHaveLength(0);
    });

    it("honors the remaining 400ms debounce when the first request resolves", () => {
      mount();
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "Ashley" } });
      fireEvent.change(screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }), { target: { value: "1.25" } });
      advance(100);
      resolveSave();
      expect(mocks.save).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("적용·저장 완료")).toBeNull();
      expect(mocks.refetch).not.toHaveBeenCalled();
      advance(299);
      expect(mocks.save).toHaveBeenCalledTimes(1);
      advance(1);
      expect(mocks.save).toHaveBeenLastCalledWith({ speed: 1.25 });
      resolveSave();
      expect(screen.getByText("적용·저장 완료")).toBeTruthy();
    });

    it("restores failed fields with newer intent winning and pauses until explicit retry", () => {
      mount();
      const rate = screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }) as HTMLInputElement;
      const expression = screen.getByRole("slider", { name: "표현·억양 변화 / Expressiveness" }) as HTMLInputElement;
      fireEvent.change(rate, { target: { value: "1.2" } });
      fireEvent.change(expression, { target: { value: "0.9" } });
      advance(400);
      expect(mocks.save).toHaveBeenLastCalledWith({ speed: 1.2, temperature: 0.9 });
      fireEvent.change(rate, { target: { value: "1.3" } });
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "Ashley" } });
      fireEvent.change(expression, { target: { value: "0.8" } });
      expect(mocks.save).toHaveBeenCalledTimes(1);
      rejectSave();
      expect(rate.value).toBe("1.3");
      expect(expression.value).toBe("0.8");
      expect(screen.getByRole("alert").textContent).toContain("database unavailable");
      advance(5000);
      expect(mocks.save).toHaveBeenCalledTimes(1);
      expect(mocks.requests).toHaveLength(0);
      expect(screen.queryByText("적용·저장 완료")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "다시 적용 / Retry" }));
      expect(mocks.save).toHaveBeenLastCalledWith({ speaker: "Ashley", speed: 1.3, temperature: 0.8 });
      expect(mocks.requests).toHaveLength(1);
      rejectSave();
      advance(5000);
      expect(mocks.save).toHaveBeenCalledTimes(2);
      expect(mocks.refetch).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "다시 적용 / Retry" }));
      resolveSave();
      expect(mocks.controls).toEqual({ speaker: "Ashley", speed: 1.3, temperature: 0.8 });
      expect(screen.getByText("적용·저장 완료")).toBeTruthy();
    });

    it("retains failed speed and queued temperature on a subsequent speaker edit", () => {
      mount();
      fireEvent.change(screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }), { target: { value: "1.28" } });
      advance(400);
      fireEvent.change(screen.getByRole("slider", { name: "표현·억양 변화 / Expressiveness" }), { target: { value: "0.72" } });
      rejectSave();
      advance(400);
      expect(mocks.save).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "Ashley" } });
      expect(mocks.save).toHaveBeenLastCalledWith({ speed: 1.28, temperature: 0.72, speaker: "Ashley" });
      resolveSave();
      expect(mocks.controls).toEqual({ speaker: "Ashley", speed: 1.28, temperature: 0.72 });
    });

    it("does not let polling overwrite waiting, in-flight, failed, or queued drafts", () => {
      const view = mount();
      const rate = screen.getByRole("slider", { name: "말하기 속도 / Speaking rate" }) as HTMLInputElement;
      const poll = (settings: Controls) => view.rerender(React.createElement(DiscordVoiceControls, { settings, onSaved: mocks.refetch }));
      fireEvent.change(rate, { target: { value: "1.29" } });
      poll({ speaker: "Ashley", speed: 0.8, temperature: 0.5 });
      expect(rate.value).toBe("1.29");
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("Dennis");
      advance(400);
      poll({ speaker: "Ashley", speed: 0.9, temperature: 0.6 });
      expect(rate.value).toBe("1.29");
      rejectSave();
      poll({ speaker: "Ashley", speed: 1, temperature: 0.7 });
      expect(rate.value).toBe("1.29");
      fireEvent.change(screen.getByRole("combobox"), { target: { value: "Ashley" } });
      fireEvent.change(rate, { target: { value: "1.35" } });
      advance(400);
      resolveSave();
      poll({ ...mocks.controls });
      expect(rate.value).toBe("1.35");
      expect(screen.queryByText("적용·저장 완료")).toBeNull();
      resolveSave();
      expect(rate.value).toBe("1.35");
      expect(screen.getByText("적용·저장 완료")).toBeTruthy();
      poll({ speaker: "Dennis", speed: 1.15, temperature: 1.2 });
      expect(rate.value).toBe("1.15");
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("Dennis");
    });
  });
});
