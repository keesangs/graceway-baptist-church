import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  OpenaiMicrophoneCheck,
  type MicrophoneCheckState,
} from "@/lib/openaiMicrophoneCheck";
import type { TranslationAudioDiagnostics } from "@/lib/openaiTranslationSession";

const INITIAL_CHECK: MicrophoneCheckState = {
  phase: "idle",
  level: 0,
  peak: 0,
  signalDetected: false,
  message:
    "Check the selected microphone locally before starting paid translation.",
};

export const EMPTY_AUDIO_DIAGNOSTICS: TranslationAudioDiagnostics = {
  microphoneEnabled: null,
  microphoneMuted: null,
  microphoneLevel: null,
  sentPackets: null,
  receivedPackets: null,
  englishLevel: null,
  statsAvailable: false,
};

function levelText(value: number | null) {
  return value === null ? "Unavailable" : `${(value * 100).toFixed(1)}%`;
}

function SignalMeter({
  label,
  value,
}: {
  label: string;
  value: number | null;
}) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap justify-between gap-x-3 text-xs">
        <span>{label}</span>
        <span className="tabular-nums">{levelText(value)}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value === null ? undefined : value * 100}
        aria-valuetext={levelText(value)}
        className="h-2 overflow-hidden rounded-full bg-slate-200"
      >
        <div
          className="h-full rounded-full bg-[#2F6F9F]"
          style={{
            width: `${value === null ? 0 : Math.min(100, value * 100)}%`,
          }}
        />
      </div>
    </div>
  );
}

export default function OpenaiAudioDiagnostics({
  inputDeviceId,
  translationBusy,
  translationElapsed,
  captionPresent,
  diagnostics,
  onCheckingChange,
}: {
  inputDeviceId: string;
  translationBusy: boolean;
  translationElapsed: number;
  captionPresent: boolean;
  diagnostics: TranslationAudioDiagnostics;
  onCheckingChange: (checking: boolean) => void;
}) {
  const [check, setCheck] = useState(INITIAL_CHECK);
  const [permissionPending, setPermissionPending] = useState(false);
  const checker = useRef<OpenaiMicrophoneCheck | null>(null);
  const notify = useRef(onCheckingChange);
  notify.current = onCheckingChange;
  const checking =
    permissionPending ||
    check.phase === "checking" ||
    check.phase === "listening";

  useEffect(() => {
    let disposed = false;
    checker.current = new OpenaiMicrophoneCheck(next => {
      if (disposed) return;
      const pending = checker.current?.hasPendingPermission() ?? false;
      setPermissionPending(pending);
      notify.current(
        pending || next.phase === "checking" || next.phase === "listening"
      );
      setCheck(next);
    });
    const stopOnLeave = () => checker.current?.stop();
    window.addEventListener("pagehide", stopOnLeave);
    return () => {
      disposed = true;
      window.removeEventListener("pagehide", stopOnLeave);
      checker.current?.dispose();
      checker.current = null;
    };
  }, []);

  useEffect(() => {
    checker.current?.stop();
    const pending = checker.current?.hasPendingPermission() ?? false;
    setPermissionPending(pending);
    notify.current(pending);
    setCheck(INITIAL_CHECK);
  }, [inputDeviceId]);

  useEffect(() => {
    if (translationBusy) checker.current?.stop();
  }, [translationBusy]);

  let guidance = "";
  if (translationBusy && translationElapsed >= 10 && !captionPresent) {
    if (
      diagnostics.microphoneMuted === true ||
      diagnostics.microphoneEnabled === false
    ) {
      guidance =
        "마이크 트랙이 음소거되었거나 비활성 상태입니다. 장치의 음소거와 브라우저 입력 권한을 확인하세요.";
    } else if (
      diagnostics.microphoneLevel !== null &&
      diagnostics.microphoneLevel < 0.005
    ) {
      guidance =
        "현재 마이크 신호가 매우 작습니다. 말하는 동안에도 계속 0에 가까우면 입력 장치·장치 음소거·OS 입력 음량을 확인하세요.";
    } else if (diagnostics.sentPackets === 0) {
      guidance =
        "아직 OpenAI로 보낸 음성 패킷이 관측되지 않습니다. 브라우저 연결과 입력 트랙을 확인하세요.";
    } else if (
      diagnostics.sentPackets !== null &&
      diagnostics.sentPackets > 0 &&
      diagnostics.receivedPackets === 0
    ) {
      guidance =
        "마이크 송신 패킷은 있으나 영어 수신 패킷은 아직 없습니다. 패킷 수는 실제 말소리나 OpenAI의 인식 성공을 증명하지 않습니다.";
    } else if (
      diagnostics.receivedPackets !== null &&
      diagnostics.receivedPackets > 0 &&
      diagnostics.englishLevel === 0
    ) {
      guidance =
        "수신 패킷은 있으나 현재 영어 음성 신호는 0입니다. 연결·패킷 수만으로 번역 음성 생성을 판단하지 마세요.";
    }
  }

  return (
    <section
      aria-label="Microphone and translation audio diagnostics"
      className="min-w-0 space-y-4 rounded-lg border border-[#DCE4E7] bg-[#F4F6F7] p-4 text-sm text-[#17324D]"
    >
      <div className="space-y-2">
        <h3 className="font-semibold">마이크 신호 검사 / Check microphone</h3>
        <p className="text-xs leading-5 text-[#607A91]">
          선택한 마이크를 약 10초 동안 이 브라우저에서만 검사합니다.
          녹음·저장·OpenAI 전송·Discord 송출·API 요금이 없습니다. 말소리 신호
          확인이지 번역 테스트는 아닙니다.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={translationBusy || checking}
            onClick={() => void checker.current?.start(inputDeviceId)}
          >
            Check microphone (no API charge)
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!checking}
            onClick={() => checker.current?.stop()}
          >
            Stop microphone check
          </Button>
        </div>
        <SignalMeter label="Local microphone signal" value={check.level} />
        <p
          className="break-words text-xs"
          aria-label="Local microphone check result"
        >
          {check.message}
          {check.phase !== "idle" && (
            <>
              {" "}
              · Peak: {levelText(check.peak)} ·{" "}
              {check.signalDetected
                ? "Signal detected"
                : "No signal detected yet"}
            </>
          )}
        </p>
        {permissionPending &&
          (check.phase === "stopped" || check.phase === "error") && (
            <p className="text-xs leading-5 text-amber-900">
              브라우저의 마이크 허용창이 아직 대기 중입니다. 허용 또는 취소로
              창을 닫아 주세요. 검사 자원은 정리되었으며, 이전 요청 결과가
              정리될 때까지 새 통역 시작을 차단합니다.
            </p>
          )}
        {check.phase === "stopped" &&
          !check.signalDetected &&
          check.message.startsWith("Check complete:") && (
            <p className="text-xs leading-5 text-amber-900">
              검사 중 신호가 감지되지 않았습니다. 선택한 입력을 바꾸거나
              마이크의 음소거·OS 입력 음량을 확인한 뒤 다시 검사하세요.
              이것만으로 마이크 고장을 확정할 수는 없습니다.
            </p>
          )}
      </div>
      <div className="space-y-3 border-t border-[#DCE4E7] pt-3">
        <h3 className="font-semibold">통역 송수신 / Translation audio path</h3>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <SignalMeter
            label="Translation microphone signal"
            value={diagnostics.microphoneLevel}
          />
          <SignalMeter
            label="Returned English signal"
            value={diagnostics.englishLevel}
          />
        </div>
        <p
          className="break-words text-xs tabular-nums"
          aria-label="Translation packet diagnostics"
        >
          Sent audio packets: {diagnostics.sentPackets ?? "Unavailable"} ·
          Received English packets:{" "}
          {diagnostics.receivedPackets ?? "Unavailable"}
        </p>
        <p className="text-xs" aria-label="Translation microphone track state">
          Microphone enabled:{" "}
          {diagnostics.microphoneEnabled === null
            ? "Unavailable"
            : diagnostics.microphoneEnabled
              ? "Yes"
              : "No"}{" "}
          · Track muted:{" "}
          {diagnostics.microphoneMuted === null
            ? "Unavailable"
            : diagnostics.microphoneMuted
              ? "Yes"
              : "No"}
        </p>
        {guidance && (
          <p className="rounded-md bg-amber-50 p-2 text-xs leading-5 text-amber-900">
            {guidance}
          </p>
        )}
        <p className="text-xs leading-5 text-[#607A91]">
          통역을 시작한 뒤 갱신됩니다. 일부 브라우저는 신호 통계를 제공하지
          않습니다. Unavailable은 0이 아닙니다. 중지 후에는 마지막 수치이며,
          신호·패킷 수는 번역 내용이나 실제 청취를 보장하지 않습니다. 수치는
          브라우저 메모리에만 유지됩니다.
        </p>
      </div>
    </section>
  );
}
