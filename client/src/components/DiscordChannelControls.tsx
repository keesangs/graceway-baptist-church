import { useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isDiscordSnowflake, type DiscordChannelSettings } from "@shared/discordChannelControls";
import { Check, Loader2 } from "lucide-react";

type ChannelDraft = Pick<DiscordChannelSettings, "voiceChannelId" | "textChannelId">;
export type DiscordChannelControlsProps = {
  runtime?: DiscordChannelSettings & { state: string; channelPreferencesError?: string | null; channelSettingsEditable?: boolean };
  onSaved: () => void;
  onSavingChange?: (saving: boolean) => void;
};

const validationMessage = "17–20자리 숫자이며 64비트 ID 범위 이내여야 합니다. / Use 17–20 digits within the unsigned 64-bit ID range.";

export default function DiscordChannelControls({ runtime, onSaved, onSavingChange }: DiscordChannelControlsProps) {
  const [savedSettings, setSavedSettings] = useState<DiscordChannelSettings>(() => ({
    guildId: runtime?.guildId ?? "",
    voiceChannelId: runtime?.voiceChannelId ?? "",
    textChannelId: runtime?.textChannelId ?? "",
  }));
  const [draft, setDraft] = useState<ChannelDraft>(() => ({
    voiceChannelId: runtime?.voiceChannelId ?? "",
    textChannelId: runtime?.textChannelId ?? "",
  }));
  const [isDirty, setIsDirty] = useState(false);
  const dirty = useRef(false);
  const inFlight = useRef(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [validation, setValidation] = useState<Partial<Record<keyof ChannelDraft, string>>>({});
  const save = trpc.discordTts.configureChannels.useMutation();
  const saving = save.isPending || saveState === "saving";
  // An error state may still have a live Discord connection. Only Stop makes editing safe.
  const editable = (runtime?.state === "stopped" || runtime?.state === "disabled") && runtime?.channelSettingsEditable !== false;

  useEffect(() => {
    if (!runtime) return;
    const next = { guildId: runtime.guildId, voiceChannelId: runtime.voiceChannelId, textChannelId: runtime.textChannelId };
    setSavedSettings(next);
    if (!dirty.current && !inFlight.current) {
      setDraft({ voiceChannelId: next.voiceChannelId, textChannelId: next.textChannelId });
    }
  }, [runtime?.guildId, runtime?.voiceChannelId, runtime?.textChannelId]);

  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);

  function change(key: keyof ChannelDraft, value: string) {
    if (!editable || saving || inFlight.current) return;
    dirty.current = true;
    setIsDirty(true);
    setDraft(current => ({ ...current, [key]: value }));
    setValidation({});
    setError(null);
    setSaveState("idle");
  }

  function reset() {
    if (!editable || saving || inFlight.current) return;
    dirty.current = false;
    setIsDirty(false);
    setDraft({ voiceChannelId: savedSettings.voiceChannelId, textChannelId: savedSettings.textChannelId });
    setValidation({});
    setError(null);
    setSaveState("idle");
  }

  function persist() {
    if (!editable || saving || inFlight.current || !dirty.current) return;
    const next = { voiceChannelId: draft.voiceChannelId.trim(), textChannelId: draft.textChannelId.trim() };
    const invalid: Partial<Record<keyof ChannelDraft, string>> = {};
    if (!isDiscordSnowflake(next.voiceChannelId)) invalid.voiceChannelId = validationMessage;
    if (!isDiscordSnowflake(next.textChannelId)) invalid.textChannelId = validationMessage;
    setValidation(invalid);
    if (Object.keys(invalid).length) return;
    inFlight.current = true;
    setSaveState("saving");
    setError(null);
    save.mutate(next, {
      onSuccess: result => {
        inFlight.current = false;
        dirty.current = false;
        setIsDirty(false);
        setSavedSettings({ guildId: result.guildId, voiceChannelId: result.voiceChannelId, textChannelId: result.textChannelId });
        setDraft({ voiceChannelId: result.voiceChannelId, textChannelId: result.textChannelId });
        setSaveState("saved");
        setError(result.channelPreferencesError ?? null);
        onSaved();
      },
      onError: failure => {
        inFlight.current = false;
        setSaveState("error");
        setError(failure.message);
      },
    });
  }

  return <section className="space-y-4 rounded-xl border border-[#DCE4E7] bg-[#F4F6F7] p-4 sm:p-6" aria-label="채널 설정 / Channel settings" aria-busy={saving}>
    <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
      <div>
        <h3 className="text-lg font-semibold text-[#17324D]">디스코드 채널 설정 / Discord channel settings</h3>
        <p className="mt-1 text-sm text-[#607A91]">봇 중지 → 채널 ID 저장 → 봇 시작 / Stop bot → Save channel IDs → Start bot</p>
      </div>
      <p className="flex shrink-0 items-center gap-1 text-sm text-[#17324D]" role="status" aria-live="polite">
        {saving ? <Loader2 size={14} className="animate-spin" /> : saveState === "saved" ? <Check size={14} className="text-emerald-600" /> : null}
        {saving ? "채널 저장 중… / Saving channels…" : saveState === "saved" ? "채널 저장 완료 / Channels saved" : saveState === "error" ? "저장 실패 / Save failed" : isDirty ? "저장하지 않은 변경 / Unsaved changes" : "저장된 채널 / Saved channels"}
      </p>
    </div>
    {!runtime ? <p className="text-sm text-[#607A91]">채널 설정 불러오는 중… / Loading channel settings…</p> : !editable ? <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">먼저 봇을 중지하세요. 오류 상태에서도 중지가 필요합니다. / Stop the bot before editing or saving, even in an error state.</p> : null}
    <label htmlFor="discord-guild-id" className="block text-sm font-semibold text-[#17324D]">서버 ID (읽기 전용) / Guild ID (read-only)
      <Input id="discord-guild-id" type="text" value={savedSettings.guildId} readOnly disabled={!runtime} className="mt-2 bg-white font-mono" aria-describedby="discord-guild-help" />
    </label>
    <p id="discord-guild-help" className="text-xs text-[#607A91]">서버 ID는 여기서 변경할 수 없습니다. / The guild ID cannot be changed here.</p>
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {(["voiceChannelId", "textChannelId"] as const).map(key => {
        const id = key === "voiceChannelId" ? "discord-voice-channel-id" : "discord-text-channel-id";
        const label = key === "voiceChannelId" ? "음성 채널 ID / Voice Channel ID" : "텍스트 채널 ID / Text Channel ID";
        return <div key={key} className="min-w-0">
          <label htmlFor={id} className="text-sm font-semibold text-[#17324D]">{label}</label>
          <Input id={id} type="text" inputMode="numeric" autoComplete="off" spellCheck={false} value={draft[key]} onChange={event => change(key, event.target.value)} disabled={!editable || saving} aria-invalid={Boolean(validation[key])} aria-describedby={validation[key] ? `${id}-error` : "discord-channel-help"} className="mt-2 bg-white font-mono" />
          {validation[key] && <p id={`${id}-error`} className="mt-2 text-xs text-red-800" role="alert">{validation[key]}</p>}
        </div>;
      })}
    </div>
    <p id="discord-channel-help" className="text-xs leading-relaxed text-[#607A91]">Discord 개발자 모드에서 채널 ID를 복사하세요. 저장해도 자동 연결이나 음성 송출을 하지 않습니다. / Copy channel IDs in Discord Developer Mode. Saving does not connect the bot or send speech.</p>
    <div className="flex flex-wrap gap-2">
      <Button type="button" onClick={persist} disabled={!editable || saving || !isDirty}>채널 ID 저장 / Save channel IDs</Button>
      <Button type="button" variant="outline" onClick={reset} disabled={!editable || saving || !isDirty}>변경 취소 / Reset changes</Button>
    </div>
    {(error || runtime?.channelPreferencesError) && <div className="break-words rounded-md bg-red-50 p-3 text-sm text-red-800" role="alert">
      <p>채널 설정 확인 필요 / Channel settings need attention: {error ?? runtime?.channelPreferencesError}</p>
      {saveState === "error" && <Button type="button" variant="outline" className="mt-2" onClick={persist} disabled={!editable || saving}>다시 저장 / Retry save</Button>}
    </div>}
    {saveState === "saved" && <p className="text-sm text-[#607A91]">다음 단계: 봇 시작 버튼을 누르세요. / Next: press Start bot when ready.</p>}
  </section>;
}
