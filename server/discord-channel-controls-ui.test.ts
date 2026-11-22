// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Channels = { guildId: string; voiceChannelId: string; textChannelId: string };
type Callbacks = {
  onSuccess: (next: Channels & { state: string; channelPreferencesError: string | null }) => void;
  onError: (error: Error) => void;
};
const mocks = vi.hoisted(() => ({
  save: vi.fn(), refreshed: vi.fn(), savingChanged: vi.fn(),
  callbacks: null as Callbacks | null, pending: false,
}));
vi.mock("@/lib/trpc", () => ({ trpc: { discordTts: {
  configureChannels: { useMutation: () => ({
    isPending: mocks.pending,
    mutate: (input: Pick<Channels, "voiceChannelId" | "textChannelId">, callbacks: Callbacks) => {
      mocks.save(input);
      mocks.callbacks = callbacks;
    },
  }) },
} } }));
import DiscordChannelControls, { type DiscordChannelControlsProps } from "../client/src/components/DiscordChannelControls";

const initial = (): NonNullable<DiscordChannelControlsProps["runtime"]> => ({
  state: "stopped", guildId: "123456789012345678", voiceChannelId: "234567890123456789", textChannelId: "345678901234567890", channelPreferencesError: null,
});
const voice = () => screen.getByRole("textbox", { name: "음성 채널 ID / Voice Channel ID" }) as HTMLInputElement;
const text = () => screen.getByRole("textbox", { name: "텍스트 채널 ID / Text Channel ID" }) as HTMLInputElement;
const guild = () => screen.getByRole("textbox", { name: "서버 ID (읽기 전용) / Guild ID (read-only)" }) as HTMLInputElement;
const saveButton = () => screen.getByRole("button", { name: "채널 ID 저장 / Save channel IDs" }) as HTMLButtonElement;
const resetButton = () => screen.getByRole("button", { name: "변경 취소 / Reset changes" }) as HTMLButtonElement;
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const mount = (runtime: DiscordChannelControlsProps["runtime"] = initial()) => {
  const props = { runtime, onSaved: mocks.refreshed, onSavingChange: mocks.savingChanged };
  const view = render(React.createElement(DiscordChannelControls, props));
  return { ...view, update: (next: DiscordChannelControlsProps["runtime"] = runtime) => view.rerender(React.createElement(DiscordChannelControls, { ...props, runtime: next })) };
};
const succeed = (next: Channels = initial()) => act(() => {
  mocks.callbacks!.onSuccess({ ...next, state: "stopped", channelPreferencesError: null });
});
beforeEach(() => {
  vi.stubGlobal("React", React);
  mocks.save.mockClear(); mocks.refreshed.mockClear(); mocks.savingChanged.mockClear();
  mocks.callbacks = null; mocks.pending = false;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("channel settings: explicit manual configuration only", () => {
  it("loads without invented defaults and hydrates exact server channel strings", () => {
    const view = render(React.createElement(DiscordChannelControls, { onSaved: mocks.refreshed }));
    expect(voice().value).toBe(""); expect(text().value).toBe(""); expect(guild().value).toBe("");
    expect(voice().disabled).toBe(true); expect(saveButton().disabled).toBe(true);
    expect(screen.getByText(/Loading channel settings/)).toBeTruthy();
    view.rerender(React.createElement(DiscordChannelControls, { runtime: initial(), onSaved: mocks.refreshed }));
    expect(voice().value).toBe(initial().voiceChannelId);
    expect(text().value).toBe(initial().textChannelId); expect(guild().value).toBe(initial().guildId);
    expect(voice().disabled).toBe(false); expect(saveButton().disabled).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.refreshed).not.toHaveBeenCalled();
  });

  it("has a read-only guild, text/numeric channel inputs, and responsive bilingual steps", () => {
    mount();
    expect(guild().readOnly).toBe(true); expect(guild().value).toBe(initial().guildId);
    expect(voice().type).toBe("text"); expect(text().type).toBe("text");
    expect(voice().inputMode).toBe("numeric"); expect(text().inputMode).toBe("numeric");
    expect(screen.getByText(/Stop bot → Save channel IDs → Start bot/)).toBeTruthy();
    expect(screen.getByText(/Saving does not connect the bot or send speech/)).toBeTruthy();
    expect(voice().parentElement!.parentElement!.className).toContain("grid-cols-1");
    expect(voice().parentElement!.parentElement!.className).toContain("md:grid-cols-2");
    change(voice(), "18446744073709551615");
    fireEvent.click(saveButton());
    expect(mocks.save.mock.calls[0][0]).not.toHaveProperty("guildId");
  });

  it("preserves all long ID digits, trims only edges, and saves both strings on an explicit click", async () => {
    mount();
    change(voice(), " 18446744073709551615 "); change(text(), " 9876543210987654321\n");
    expect(voice().value).toBe(" 18446744073709551615 ");
    expect(mocks.save).not.toHaveBeenCalled();
    await userEvent.click(saveButton());
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith({ voiceChannelId: "18446744073709551615", textChannelId: "9876543210987654321" });
    expect(mocks.refreshed).not.toHaveBeenCalled();
    expect(screen.getByText(/Saving channels/)).toBeTruthy();
    expect(voice().disabled).toBe(true); expect(text().disabled).toBe(true); expect(resetButton().disabled).toBe(true);
    expect(mocks.savingChanged).toHaveBeenLastCalledWith(true);
    fireEvent.click(saveButton()); expect(mocks.save).toHaveBeenCalledTimes(1);
    succeed({ guildId: initial().guildId, voiceChannelId: "18446744073709551615", textChannelId: "9876543210987654321" });
    expect(voice().value).toBe("18446744073709551615"); expect(text().value).toBe("9876543210987654321");
    expect(screen.getByText(/Channels saved/)).toBeTruthy(); expect(screen.getByText(/Next: press Start bot/)).toBeTruthy();
    expect(mocks.refreshed).toHaveBeenCalledTimes(1); expect(mocks.savingChanged).toHaveBeenLastCalledWith(false);
    expect(saveButton().disabled).toBe(true); expect(resetButton().disabled).toBe(true);
  });

  it.each(["", "1234567890123456", "123456789012345678901", "18446744073709551616", "12345678901234567x", "1.23456789012345678", "1e18", "-123456789012345678", "123456789 012345678"])("rejects invalid voice IDs without mutation: %j", async value => {
    mount(); change(voice(), value);
    await userEvent.click(saveButton());
    expect(voice().getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("17–20 digits");
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.refreshed).not.toHaveBeenCalled();
    expect(voice().value).toBe(value);
  });

  it("validates the text channel independently and accepts a 17-digit ID", () => {
    mount(); change(voice(), "12345678901234567"); change(text(), "bad");
    fireEvent.click(saveButton());
    expect(text().getAttribute("aria-invalid")).toBe("true"); expect(voice().getAttribute("aria-invalid")).toBe("false");
    expect(mocks.save).not.toHaveBeenCalled();
    change(text(), "12345678901234568"); fireEvent.click(saveButton());
    expect(mocks.save).toHaveBeenCalledWith({ voiceChannelId: "12345678901234567", textChannelId: "12345678901234568" });
  });

  it.each(["connected", "starting", "reconnecting", "paused", "error", "unknown"])("requires Stop and refuses edits/saves even in state %s", state => {
    const view = mount(); change(voice(), "456789012345678901");
    view.update({ ...initial(), state });
    expect(voice().disabled).toBe(true); expect(text().disabled).toBe(true);
    expect(saveButton().disabled).toBe(true); expect(resetButton().disabled).toBe(true);
    expect(screen.getByText(/Stop the bot before editing or saving, even in an error state/)).toBeTruthy();
    change(voice(), "567890123456789012"); fireEvent.click(saveButton()); fireEvent.click(resetButton());
    expect(voice().value).toBe("456789012345678901"); expect(mocks.save).not.toHaveBeenCalled();
  });

  it("permits explicit saving while disabled without any start or speech mutation", () => {
    mount({ ...initial(), state: "disabled" }); change(text(), "456789012345678901");
    expect(text().disabled).toBe(false); fireEvent.click(saveButton());
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith({ voiceChannelId: initial().voiceChannelId, textChannelId: "456789012345678901" });
  });

  it.each(["stopped", "disabled"])("honors an explicit false channel safety flag even while %s", state => {
    const view = mount({ ...initial(), state }); change(voice(), "456789012345678901");
    view.update({ ...initial(), state, channelSettingsEditable: false });
    expect(voice().disabled).toBe(true); expect(text().disabled).toBe(true);
    expect(saveButton().disabled).toBe(true); expect(resetButton().disabled).toBe(true);
    fireEvent.click(saveButton()); expect(mocks.save).not.toHaveBeenCalled();
    view.update({ ...initial(), state, channelSettingsEditable: true });
    expect(voice().value).toBe("456789012345678901"); expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton()); expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("polls clean fields but preserves both drafts through polling, runtime transitions, and reset", async () => {
    const view = mount();
    const polled = { ...initial(), voiceChannelId: "456789012345678901", textChannelId: "567890123456789012" };
    view.update(polled); expect(voice().value).toBe(polled.voiceChannelId); expect(text().value).toBe(polled.textChannelId);
    change(voice(), "678901234567890123"); change(text(), "789012345678901234");
    const latest = { ...initial(), voiceChannelId: "890123456789012345", textChannelId: "901234567890123456" };
    view.update(latest); view.update({ ...latest, state: "reconnecting" }); view.update(latest);
    expect(voice().value).toBe("678901234567890123"); expect(text().value).toBe("789012345678901234");
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.refreshed).not.toHaveBeenCalled();
    await userEvent.click(resetButton());
    expect(voice().value).toBe(latest.voiceChannelId); expect(text().value).toBe(latest.textChannelId);
    expect(resetButton().disabled).toBe(true); expect(saveButton().disabled).toBe(true);
    expect(mocks.save).not.toHaveBeenCalled();
    view.unmount(); mount(latest); expect(voice().value).toBe(latest.voiceChannelId); expect(mocks.save).not.toHaveBeenCalled();
  });

  it("keeps drafts after failure and polling, then retries explicitly and shows returned fields", async () => {
    const view = mount(); change(voice(), " 18446744073709551615 "); change(text(), "9876543210987654321");
    fireEvent.click(saveButton());
    act(() => mocks.callbacks!.onError(new Error("database unavailable")));
    expect(screen.getByRole("alert").textContent).toContain("database unavailable");
    expect(voice().value).toBe(" 18446744073709551615 "); expect(text().value).toBe("9876543210987654321");
    expect(screen.queryByText(/Channels saved/)).toBeNull(); expect(mocks.refreshed).not.toHaveBeenCalled();
    expect(mocks.savingChanged).toHaveBeenLastCalledWith(false);
    view.update({ ...initial(), voiceChannelId: "456789012345678901" });
    expect(voice().value).toBe(" 18446744073709551615 "); expect(mocks.save).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "다시 저장 / Retry save" }));
    expect(mocks.save).toHaveBeenCalledTimes(2); expect(mocks.save.mock.calls[1][0]).toEqual(mocks.save.mock.calls[0][0]);
    const returned = { guildId: initial().guildId, voiceChannelId: "18446744073709551615", textChannelId: "8765432109876543210" };
    succeed(returned);
    expect(voice().value).toBe(returned.voiceChannelId); expect(text().value).toBe(returned.textChannelId);
    expect(mocks.refreshed).toHaveBeenCalledTimes(1); expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a failed draft with Reset, with no retry, save, or refresh side effect", () => {
    mount(); change(text(), "9876543210987654321"); fireEvent.click(saveButton());
    act(() => mocks.callbacks!.onError(new Error("save rejected")));
    fireEvent.click(resetButton());
    expect(text().value).toBe(initial().textChannelId); expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.save).toHaveBeenCalledTimes(1); expect(mocks.refreshed).not.toHaveBeenCalled();
  });

  it("reflects hook pending changes to the parent and disables editing while externally pending", () => {
    const view = mount(); expect(mocks.savingChanged).toHaveBeenLastCalledWith(false);
    change(voice(), "456789012345678901"); mocks.pending = true; view.update();
    expect(mocks.savingChanged).toHaveBeenLastCalledWith(true);
    expect(saveButton().disabled).toBe(true); expect(voice().disabled).toBe(true); expect(resetButton().disabled).toBe(true);
    fireEvent.click(saveButton()); expect(mocks.save).not.toHaveBeenCalled();
    mocks.pending = false; view.update();
    expect(mocks.savingChanged).toHaveBeenLastCalledWith(false); expect(saveButton().disabled).toBe(false);
    expect(voice().value).toBe("456789012345678901"); expect(mocks.save).not.toHaveBeenCalled();
  });

  it("shows preference load errors without treating them as permission to save or connecting automatically", () => {
    mount({ ...initial(), state: "error", channelPreferencesError: "Preferences could not be loaded" });
    expect(screen.getByRole("alert").textContent).toContain("Preferences could not be loaded");
    expect(saveButton().disabled).toBe(true); expect(mocks.save).not.toHaveBeenCalled();
  });

  it("supports an omitted pending callback", () => {
    render(React.createElement(DiscordChannelControls, { runtime: initial(), onSaved: mocks.refreshed }));
    change(voice(), "456789012345678901"); fireEvent.click(saveButton()); succeed();
    expect(mocks.refreshed).toHaveBeenCalledTimes(1);
  });
});
