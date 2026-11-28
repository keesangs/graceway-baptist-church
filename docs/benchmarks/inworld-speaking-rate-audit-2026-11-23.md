# Discord Speaking rate 점검·수정

2026-11-23 측정, 2026-11-28 최종 코드 검증.

## 저장은 정상이나 provider 속도 변화가 약했던 사례

운영 관리자 slider와 status API는 Dennis/rate0.75/temperature1.1 및 preferencesError null로 일치했습니다. 당시 서버는 `speaking_rate`를 정확하게 전달했고 기존48kHz stereo 변환은 오디오 길이를 유지했습니다. 저장 누락이 해당 사례의 원인은 아니었습니다.

DeepInfra 공식 모델 metadata는 top-level `speaking_rate`의 범위를0.5–1.5, 기본값을1로 정의합니다.[1] [2] Inworld 직접 API의 `audioConfig.speakingRate`는 다른 요청 계약이므로 DeepInfra payload에 임의로 대체하지 않았습니다.[3]

Dennis/temperature0와 동일한159자 synthetic announcement로 네 번만 off-channel 합성했습니다. 요청rate0.75는8461ms,1.00은7921ms,1.50은7641ms, 반복0.75는8461ms였습니다. 설정상 속도 차이에 비해 실제 duration 변화가 약했습니다. 이것은 이 fixture에서 관찰한 결과이며 모든 음성/요청에서 provider parameter가 무시된다는 주장은 아닙니다. Discord bot login/재생 및 DB preferences 쓰기는 하지 않았습니다. 사용자 원고나 원시 history를 문서에 보존하지 않았습니다.

별도 UI 점검에서는 실패한 speed patch가 소실되어 이후 speaker만 성공 저장하면 speed가 서버 이전 값으로 되돌아가는 오류를 확인했습니다. 동시에 여러 저장을 dispatch하면 이전 실패가 가려질 수도 있었습니다. 이 오류는 수정했지만 이미 성공 저장된 운영0.75 값의 provider duration 문제와는 별개입니다.

## 수정된 배속 경로

Inworld는 `speaking_rate:1`로 native tempo 음성을 생성하고 사용자 rate는 변환48kHz stereo PCM에 pitch-preserving WSOLA로 한 번만 적용합니다. provider의 불확실한 속도 조절과 이중 적용되지 않습니다. 현재 사용자의0.75 preference 및 Dennis/temperature 설정은 수정하거나 reset하지 않습니다. local fallback은 espeak에서 이미 rate를 적용하므로 추가 multiplier는1입니다.

`server/discordTempo.ts`는 고정 `@soundtouchjs/core@2.1.1`의 unmodified `Stretch`를 isolated eval worker에서 동적 import합니다. 공식 core는 offline/non-browser integration을 지원하고 Stretch는 pitch를 바꾸지 않는 tempo processor입니다.[4] [5] pure JavaScript여서 새 ffmpeg/native binary/browser AudioContext가 필요하지 않습니다. 라이브러리의 MPL-2.0 원본 저작권·license를 설치 패키지에 유지하며 source는 수정하지 않았습니다.

worker는4096-frame float chunk를 사용하고30초 timeout/192MiB heap 제한을 둡니다. 배속1은 bit-identical/no worker입니다. 출력sample 수는 `round(nativeFrames/rate)`이며 lookahead를 무음으로 flush합니다. 원본을 mutate하지 않습니다. 입력 및 배속 후 출력 모두 기존120초 한도를 적용합니다. 느린 배속으로 한도를 넘으면 문단을 자동 절단하지 않고 shorter paragraph/faster rate 오류를 표시합니다.

합성 시작 시 snapshot의 multiplier를 응답 `playbackRate`에 담고 실제 Discord pipeline 및 브라우저 preview 양쪽에서 동일하게 사용합니다. 이미 생성/재생 중인 문단은 변하지 않으며 저장 완료 후 다음 합성 문장·문단부터 적용됩니다. 원본 preview는 native1×이고 변환/경계 보정 preview는 생성 당시 배속을 표시합니다. 설정을 바꾼 뒤 새 preview를 생성해야 합니다.

UI는 single-flight 저장 중 다음 field별 변경을 합쳐 보관합니다. 실패한 patch는 새 의도가 우선하도록 복원하고 다음 편집/명시적 Retry를 기다립니다. 영구 오류에 무한 자동 재시도를 하지 않습니다. 미완료 변경이 있으면 이전 응답으로 draft를 덮거나 저장 완료로 표시하지 않습니다.400ms debounce와0.01 step, 서버 write-before-apply/persistence는 유지합니다.

## 실제 합성본의 수정 후 길이

동일한 저장된 native Inworld WAV7921ms를 재사용해 provider 비용 없이 변환했습니다.0.75×는10561ms,1.00×는7921ms,1.10×는7201ms,1.50×는5281ms입니다. 모든 출력의 실제frame 수가 기대 `round(nativeFrames/rate)`와 일치했고 원본hash는 유지되었습니다.2026-11-28 측정에서 rate worker를 포함한 변환 시간은0.75×77ms,1.10×72ms,1.50×78ms였습니다. Sandbox의 이 clip에 대한 수치이며 production latency나 모든 음성의 청취 품질을 보장하지 않습니다.

전체84 Vitest files/473tests, TypeScript, production build가2026-11-28 통과했습니다. 배속0.5–1.5의 길이·440Hz pitch·stereo balance·source preservation·짧은 clip·terminal energy·120초 제한·불변 snapshot·local fallback 중복 적용 방지, admin preview의 실제 길이 및 UI asynchronous 실패/경합을 검증했습니다. 단일 ESM bundle의 worker smoke도 production과 동일한 node_modules 구조에서 통과했습니다. 데스크톱1280px/모바일390px 관리자 preview는2026-11-23 검토했습니다.

Reserved hosting, 수동 한 문단=한 합성=한 Opus resource, 운영자 클릭 전 다음 문단 대기, live-message 문장 분할,20ms buffered Opus,6/12ms edge fades,60ms same-encoder tail 및 channel routing을 유지합니다. 테스트 음성을 Discord로 보내거나 두 번째 bot을 시작하지 않았습니다. 최종 production rollout 확인은 todo의 최신 항목을 따르며 실제 청취자 확인은 서버 측 길이 검증과 별개입니다.

다시 실행할 때 `scripts/verify-inworld-speaking-rate.ts`는 기본적으로 짧은 유료 원격 요청1회만 만듭니다. `GRACEWAY_RATE_AUDIT_INPUT_WAV`를 지정하면 기존 WAV를 재사용하여 외부 요청0회입니다. 오디오 출력은 프로젝트 밖이어야 하며 `.env`/keys/원고/원시 로그는 Git에 추가하지 않습니다.

## References

[1]: https://deepinfra.com/inworld-ai/realtime-tts-1.5-mini/api "DeepInfra Inworld Realtime TTS Mini API"
[2]: https://api.deepinfra.com/models/inworld-ai/realtime-tts-1.5-mini "DeepInfra public model input schema"
[3]: https://docs.inworld.ai/api-reference/ttsAPI/texttospeech/synthesize-speech "Inworld direct synthesize speech API"
[4]: https://github.com/cutterbl/SoundTouchJS "SoundTouchJS core and library licensing"
[5]: https://github.com/cutterbl/SoundTouchJS/blob/master/packages/core/README.md "SoundTouchJS offline processing and WSOLA API"
