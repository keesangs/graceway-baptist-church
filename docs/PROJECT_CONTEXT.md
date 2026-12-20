# 프로젝트 컨텍스트 / Current project context

**정리 기준: 2026-11-21.** 이 문서는 현재 저장소와 사용자 확인을 요약합니다. 실제 운영 상태는 시간이 지나면 바뀔 수 있으므로, 아래 검증 날짜를 현재 상태 보장으로 오해하지 마세요. 실행 진입점은 [CLAUDE.md](../CLAUDE.md), 세부 타임라인은 [todo.md](../todo.md) 및 Git history입니다.

## 프로젝트와 연속성

기존 저장소는 `keesangs/graceway-baptist-church`, 정규 공개 사이트는 `https://graceway-baptist.org`입니다. `www` 및 Manus 도메인 연결은 기존 설정을 유지합니다. 새로운 저장소나 호스팅을 만드는 것이 이번 인수인계의 목적이 아닙니다.

2026-11-21 GitHub 점검 시 로컬과 원격 `main`은 모두 **b10db9c7** 코드 체크포인트까지 같았습니다. 따라서 최근 코드가 사라진 것이 아니라 컨텍스트 진입점·운영 설명·외부 제작 자료 색인이 부족했던 상태입니다. 이번 문서 커밋은 그 공백을 보완하며, 운영 웹사이트를 재배포하지 않습니다. 이후 변경은 Git history와 이 문서/작업 기록을 함께 갱신하세요.

## OpenAI live interpretation pilot — December 18, 2026

`/admin/discord-tts` includes a separate administrator-only Korean-to-English browser trial using `gpt-realtime-translate`. It requires explicit consent and Start, with microphone/mixer selection, English audio/captions, Stop, a120-second browser cap and no automatic reconnect. Browser-only remains the default; the optional Discord relay below is a later extension. Preserve existing saved Dennis/rate/temperature, channel preferences and manual next-paragraph clicks; the operator's saved rate was0.75 in the last confirmed speaking-rate work, and this feature does not reset it.

`GRACEWAY_OPENAI_API_KEY` stays in protected server configuration. The browser receives a validated 60-second creation credential, never the permanent key. No audio/caption/credential website persistence or DB migration is introduced. Actual token creation was HTTP 200 on December 16 without audio; that is not a translation-quality or WebRTC verification. Final December 18 checks passed TypeScript, 89 Vitest files/514 tests and production build; desktop/mobile panel QA used a clearly labeled isolated synthetic fixture. Actual operator microphone and bilingual listening are still required. Check the checkpoint/publication receipt rather than inferring a live release from these local checks.

The restored workspace lacked Dockerfile/deploy configuration; the update restores the existing production entrypoint with pinned Node/pnpm, audio tools and an unauthenticated readiness path. Runtime public configuration is explicitly allowlisted for login/maps/analytics, never server keys. Existing domains and Reserved hosting are preserved. Details and operation: [OpenAI trial runbook](operations/openai-live-translation.md), root `requirements.md` and `architecture.md`.

### Connection diagnosis — December 19, 2026

The reported generic connection failure was reproduced once with a synthetic/silent browser probe: credential creation HTTP200, followed by speech handshake HTTP429 with `credit_balance_exhausted` / `insufficient_quota`. Available API credits in the organization owning this key are exhausted; a microphone, CORS or official endpoint mismatch is not established. No actual microphone/user speech, token, SDP or raw provider error was saved.

The follow-up retains only safe setup-stage/HTTP/allowlisted-code diagnostics, caps failure-body parsing at16KiB, adds actionable credit/quota/rate-limit/credential/network messages and a user-controlled API billing link. TypeScript,89 files/527 tests and production build passed; synthetic desktop/mobile diagnostics reviewed. The user must fund [that organization's API balance](https://platform.openai.com/account/billing), review auto-reload, allow a few minutes for update and explicitly retry. No purchase, key replacement, bot operation or DB setting write was performed. Actual microphone/WebRTC success and Korean-to-English listening remain unverified until credits are available; checkpoint/auto-publish submission is separate from live deployment and acceptance.

### Optional direct English audio to Discord — December19,2026

The operator subsequently confirmed “Now it works fine” after funding and requested Discord integration. Optional **Send English audio to Discord** forwards the returned English media track, not Korean microphone audio or caption re-synthesis. Existing bot Connected/Ready/idle is required; no bot autostart, routing change, new provider or saved Dennis/rate adjustment is introduced.

Fixed48kHz stereoPCM200ms chunks use admin/owner/UUID/sequence-validated tRPC. The timing correction below uses up to three consecutive chunks per request and a narrow160KiB HTTP envelope before the general upload parser (initial version used one chunk/80KiB). A persistent isolated Opus encoder and one jitter-buffered resource exclusively reserve the existing player; manual paragraph/test/retry conflict and Discord live text is ignored until release. Explicit Stop/actual page exit/unmount/overflow/idle/connection failure end both paths with no reconnect/resend/replay. The later tab-switch correction below removes the initial hidden-page stop. The integration retains the120-second cap and no audio/session payload storage or debug recording. Actual Discord listener acceptance remains separate from local synthetic tests. See the [operator runbook](operations/openai-live-translation.md).

December19 final validation: TypeScript and production build passed. The full regression run contained95files/606tests:94files/605tests passed, while one pre-existing external public Google Drive newsletter test timed out at15seconds. Its isolated retry passed all3tests in7.44seconds without changing source or timeouts. All new relay tests passed; do not describe the full run as an unqualified clean pass. Actual Chromium desktop1280/mobile390 fixtures each sent four correctly ordered38400-byte PCM batches using the real AudioWorklet, verified Stop ends uploads and no horizontal overflow; final wording screenshots were reviewed. A production-format ESM smoke encoded20individual20ms Opus packets through one continuous resource. Fixtures used synthetic remote audio/fake transport, not a real microphone/provider/bot. No live Discord Start/Stop/speech, new bot, DB settings/content write, key/hosting change or subscriber email was performed. Save/mirror and automatic-publication outcomes must be read from their receipts; listener acceptance remains pending.

### Browser upload backlog correction — December19,2026

The operator reported the exact client “connection fell behind” error with the last server snapshot200ms buffered,43silence-fill frames and27received batches. Source tracing places this error in the browser's six-chunk queue, not the server packet backlog. The initial single-inflight200ms-per-HTTP-ack design inherently falls behind when sustained round trips exceed200ms; the operator's actual RTT/network cause was not measured. The correction groups up to three waiting chunks per request, validates the entire group before ordered sequential runtime calls, keeps one request in flight and retains all existing queue/rate/timeout/Stop/no-replay bounds. Separate browser pending-upload/last-RTT/group-size diagnostics distinguish this queue from server audio counters. Actual follow-up listening remains an operator acceptance step, not a local-test claim.

Final timing-fix validation: TypeScript,15targeted files/274tests and production build passed, including grouped endpoint recorder privacy. The read-only review found and closed a prefixed/double-slash API path envelope bypass by matching the installed adapter's final-segment resolution, and old terminal callbacks overwriting/stopping a reentrant new generation; six new regression cases cover these fixes. Deterministic legacy latency tests reproduced27received/200ms buffer/43silence with1400ms browser pending, while the same profile's grouped transport acknowledged64/64chunks. The500ms RTT grouped case used27requests for64chunks, max3waiting/group and one active request;900ms sustained overload still failed closed. Real Chromium desktop1280/mobile390 fixtures each sent61ordered38400-byte chunks with max3perrequest/one in flight, displayed500–501ms last RTT, verified Stop prevents later sends and no horizontal overflow; screenshots reviewed. No full95-file suite rerun, actual provider request, bot control/speech, shared DB change, key/hosting update or subscriber email. Save/mirror/automatic-publication outcomes remain distinct receipt facts.

### Tab-switch interruption correction — December19,2026

The operator reported that the first trial played audio, then encountered the website's three-requests/five-minute admission limit, and subsequently the exact message “Trial stopped because this page is no longer active.” The last message came from the component's visibilitychange handler, not an OpenAI or Discord error. The prior foreground-only prototype rule is superseded: hiding/minimizing/switching tabs no longer invokes Stop in either output mode, including during startup. Actual pagehide/refresh/navigation/unmount and explicit Stop still terminate both paths; returning from hidden or a stopped page never creates a second session. Operator copy and the runbook explain continued microphone/paid processing until a stop condition and browser/OS freeze, sleep, network or discard limitations.

The120-second cap,20-second setup deadline, per-administrator admission throttle, server lease watchdog and all bounded upload/encoder/owner/no-replay safeguards remain unchanged. No bot, channel, Dennis/rate/temperature, provider key, hosting or DB configuration changes are introduced. Tests separately cover hidden/visible continuation, pending credential/Discord reservation, remote-English attachment, explicit Stop, actual page exit/unmount, hidden expiry and hidden connection timeout. Independent read-only review confirmed there is no additional hidden-page Stop in either media library; actual background audibility remains an operator acceptance step. New validation and checkpoint/mirror/publication evidence belong in todo.md and their receipts rather than being inferred from this source description.

### Configuration-query batch collision correction — December19,2026

The operator then reported the generic “Could not read OpenAI configuration” banner during a previously working trial. Read-only production checks showed bot Connected/Ready and OpenAI configured:true/HTTP200. A synthetic five-operation status GET containing relayStatus received HTTP413/“Too many live audio operations in one request.” Independent actual localhost tRPC-client/Express reproduction confirmed an unbounded mixed six-query GET rejects every caller; the configuration query displays a banner while the relayStatus error effect ends media. The original operator HTTP request was not captured; this is a concrete verified failure path, not an attribution of every prior error or an OpenAI billing failure.

client/src/lib/appHttpLinks.ts isolates only beginRelay/appendRelay/appendRelayBatches/stopRelay/relayStatus through httpLink; other operations remain httpBatchLink with unchanged authentication/credentials/SuperJSON. The narrow server160KiB/four-operation guard and deliberate1–3PCM-chunk group remain intact. Transient configuration reads alone do not stop an existing trial; explicit Refresh configuration never creates a session, and new Start is blocked until reads recover. Explicit authorization loss, any relay-status read error and matching terminal snapshots remain fail-closed/no-auto-restart. No real provider/bot control/speech, DB/settings/key/hosting write or subscriber mail is part of this correction. Saved operator preferences remain authoritative, not historical rate values in older documentation. Validation and publication receipts are recorded separately in todo/Git results; real listener acceptance remains open.

### Worship-length session policy — December 20, 2026

The operator explicitly requested increasing both the two-minute stop and start-request limit for Sunday worship. The assistant selected defaults of 60 minutes/session and 20 admitted credential requests/admin/fixed 5 minutes; the user did not specify these exact numbers. These supersede the earlier pilot limits, including historical “unchanged120seconds/three starts” notes above. shared/openaiTranslationPolicy.ts is the source of application policy; pilotMaxSeconds and existing pilot-named exports remain compatible but now return 3600. Browser session, Discord browser relay, API sequence validation and server lease use the same duration. RELAY_MAX_BATCHES derives 18,000 ordered 200ms chunks; the cache-versioned worklet receives and validates this bound through processorOptions rather than retaining its old 600-chunk stop. UI shows 60:00 and the new start-limit rule, ongoing billing and possible earlier provider/network closure.

This is a website cap, not proof that the provider guarantees 60 minutes or that a listener has heard an uninterrupted hour. Keep the 20-second setup deadline, one pending credential creation, failure/cancellation counting, short ingress/network/encoder watchdogs, bounded queues, transport-batch isolation, owner/auth guards and no automatic restart/replay. Existing TTS/manual-next-paragraph, saved Dennis/rate/temperature, channels, keys, DB and Reserved hosting remain untouched. Test long boundaries with accelerated clocks/counters; identify separate actual >2-minute synthetic worklet checks and any future live provider/listener acceptance honestly. Do not start a duplicate bot or paid provider session just to validate these constants.

Independent review also found that the previous audio useMutation hooks retained completed base64 uploads in React Query's default five-minute MutationCache, outside the controller's short queues. Relay callbacks now call the same authenticated tRPC client directly through trpc.useUtils().client; no audio mutation cache entries are created, and normal website caching/transport isolation is unchanged. Do not reintroduce audio useMutation hooks without an equivalent proven non-retention strategy. Validate with the actual QueryClient/client/component boundary as well as controller-only queue tests.

### Silent browser and Discord audio diagnosis — December 20, 2026

After the worship-length rollout, the initial production bot connection failed with “Cannot perform IP discovery - socket closed.” One guarded connection-only Start on the existing idle runtime recovered to Ready and completed UDP discovery/protocol selection; no speech was sent by that action. Subsequent read-only status and direct Discord voice-state GET confirmed the configured channel and serverMute/selfMute/suppress false. The original socket closure cause remains unknown; do not repeat the old generic fixed-IP-worker hint as a proven hosting diagnosis or redeploy only for that message.

The operator then reported silence in BOTH browser and Discord, empty English captions, and direct microphone speech. The latest owned stopped relay had416 acknowledged/encoded batches and19 generated underrun frames. Acknowledgement does not establish nonzero speech; generated underrun frames show resource-read activity, not incoming PCM silence or receiver quality. Stopped buffer0 is cleanup, not proof that every batch played. The parent cloud browser's idle/default output mode is unrelated to the operator PC. No root cause or listener-audio fix is confirmed from these observations.

New diagnostic instrumentation adds an explicit10-second local-only microphone energy check before any provider session, plus allowlisted one-second live WebRTC microphone level/track flags, sent/received audio packets and returned-English level. Unknown stats remain unavailable rather than0. Local check and paid Start cannot overlap; Stop/page exit/unmount release owned resources and late results cannot revive old media or counters. No recording, audio upload during the local check, provider retry, secret/key/channel/preference/DB/hosting change or speech replay is added. Local RMS above a small noise threshold is not proof of intelligible speech. The next operator check must establish selected-input energy, then distinguish outgoing audio from returned English media; instrumentation is not itself a fix for the production silence.

Independent review corrections keep paid Start blocked while an old uncancellable local permission request is pending, prevent synchronous diagnostic/state/caption callbacks from continuing stale session setup, and cap RTC reports at128 entries with two numeric-only energy/duration baselines and no retained report keys/IDs. Final TypeScript, all100test files/856tests and production build passed; synthetic Chromium desktop/mobile zero/tone/auto-cleanup/counter/Stop checks and screenshots passed. These tests do not use an actual operator microphone, provider audio or Discord broadcast. Dedicated secret scan and protected-value comparison found0, and handoff/whitespace checks passed. Check Git/publication receipts for release; actual selected-input and listening acceptance remain open.

## 최근 변경과 확정 기준

| 변경 | 마지막 코드 기준 | 유지할 동작 |
| --- | --- | --- |
| 오늘의 기도 | b10db9c7, 2026-11-20 검증 | 기존 administrator `content`/`contentEn`을 성경 본문 다음·묵상 나눔 바로 앞에 표시. plain React text, 줄바꿈, 빈 섹션 숨김, 선행 중복 제목 제거, 기존 양언어 fallback. 관리자가 추가/수정하면 공개 목록 cache invalidation. DB migration 없음. |
| 수동 transcript 한 문단 송출 | 2d0abaf6 | line wrap은 공백으로 이어 붙이고 blank line은 문단 경계. 한 문단을 Inworld 한 요청/오디오 한 리소스로 전송. 2,000자 초과는 거부하고 자동 쪼개기/잘라내기 금지. 다음 문단은 자동 송출하지 않음. |
| transcript 파일/붙여넣기 | d78736b3 | `.txt/.md/.docx/text-PDF`, private 파싱 결과·진행도 저장, UUID 중복 방지·재송출 확인·중단·실패 후 나머지 문단 정지. 스캔 PDF OCR은 별도. |
| voice picker·세밀 조정 | c31179e5 | 검증 당시 127 preset, account custom voices 병합 가능. Dennis/rate1.1/temperature1.1. 선택·슬라이더 저장, DB 재시작 복원. temperature는 감정 명령이 아니라 변동성. |
| 잡음과 연결 안정화 | 6e42f16b 이후 유지 | buffered worker Opus20ms, fade6/12ms, encoder tail60ms, gateway Ready 대기 및 실패 client 교체. 2026-11-18 사용자가 '잡음이 없어졌어요' 확인. |
| Reserved 전환 | 2026-11-18 사용자 승인 | 지속 운영 인스턴스 사용. Autoscale 당시 packet read gap이 크게 관측됐고 Reserved에서 개선. 영구 무손실/모든 네트워크 문제 해결을 보장하지 않음. |

2026-11-20 최종 검증은 **80 test files / 414 tests**, TypeScript와 production build 통과입니다. 운영의 실제 Nov20 기도 표시·순서·영어 heading/fallback·가로 넘침을 확인했고, 비교한 **93개** 공개 묵상 `content`/`contentEn` 기록이 변경되지 않았습니다. 이 숫자는 당시 검증 자료이지 현재 DB 크기를 고정하는 요구사항이 아닙니다.

## 주요 코드와 테스트 지도

| 영역 | 주요 코드 | 기존 근거·문서 |
| --- | --- | --- |
| 라우팅·언어·인증 | `client/src/App.tsx`, `contexts/LanguageContext.tsx`, `_core/hooks/useAuth.ts`, `client/src/const.ts`, `server/_core/context.ts` | auth/logout 및 navbar/auth 테스트. 관리자 gate와 OAuth recovery 유지. |
| 묵상·기도·private 노트 | `pages/Meditation.tsx`, `pages/AdminDailyBible.tsx`, `lib/meditationPrayer.ts`, `lib/meditationNotes.ts`, `server/routers.ts`, `server/db.ts` | `server/meditation-prayer.test.ts`, meditation-notes 및 likes/comments 테스트. |
| Discord TTS | `server/discordBot.ts`, `discordTts.ts`, `discordAudio.ts`, `discordTranscript.ts`, `discordTranscriptParser.ts`, `discordTtsPreferences.ts`, `shared/discordTranscriptFeed.ts` | [Discord 운영](operations/discord-tts.md), [voice controls](inworld-voice-controls.md), `discord-*.test.ts`. |
| YouTube | `server/youtube.ts`, `client/src/lib/serviceDate.ts`, `client/src/lib/sermonDisplay.ts`, 설교/찬양 페이지, 관리자 sync·cleanup | 기존 YouTube speaker/scripture 문서, `youtube-*.test.ts`. |
| 뉴스레터·문의 | `newsletterSubscription.ts`, `newsletterSubscriptionEmail.ts`, `weeklyNewsletterDelivery.ts`, `weeklyNewsletterDeliveryWebhook.ts`, `weeklyNewsletterSync.ts`, `weeklyNewsletterScheduledHandler.ts`, `contactEmail.ts` | delivery/subscription/webhook 테스트, 기존 뉴스레터 운영 문서. |
| 행사·갤러리 | `eventOccurrences.ts`, `googlePhotos.ts`, `googlePhotosRoutes.ts`, 관리자 및 공개 페이지 | iPad responsive 검증, gallery/Photos Picker 문서·테스트. |
| 미디어·정규 도메인 | `server/storage.ts`, `server/_core/storageProxy.ts`, `canonicalDomain.ts` | 기존 domain audit/verification 및 brand manifests. |

> 표의 지도는 검색 출발점입니다. 오래된 파일 경로·디자인 계획이 현재 구현과 다르면 현재 소스와 테스트를 우선하세요.

## 유지해야 할 교회 콘텐츠 결정

설교자 description에 `설교자:` 별도 줄을 사용합니다. 줄이 없으면 이헌석 목사로 처리하는 정책이며 영문 표기는 **Pastor Hunsuk Lee**, **Staff Pastor MyeongJe Cho**입니다. 새 교회 YouTube 채널 `@Graceway-Baptist`의 동기화는 2026-09-20 이후 업데이트에 적용하고 기존 설교·찬양 기록은 보존합니다. 삭제된 playlist 항목은 숨김 처리하며 날짜 정렬·대표 카드 로직을 유지합니다.

공식 공개 채널은 Facebook `https://www.facebook.com/people/Graceway-Baptist-Church/61594452553986/`, Instagram `https://www.instagram.com/gracewaybaptistchurchfremont`, YouTube `https://www.youtube.com/@Graceway-Baptist`입니다. 홈페이지 아이콘 hover/모바일 링크와 이메일용 raster 아이콘은 별도 표현입니다. 주보 상단 제목은 **그레이스웨이 Weekly Newsletter**이며, 이메일 footer의 주소는 영문 주소, 예배 시간은 양언어 표현입니다. 이메일에서 inline SVG/data URI가 깨졌던 이력이 있어 공개 HTTPS raster 이미지와 배경 대비를 유지하세요.

교회는 St. Anne Episcopal Church 건물을 빌려 사용합니다. 인쇄 배너는 **63.5 × 38.7 inches**, 150 DPI raster **9525 × 5805 px**이며 원본 이미지를 보존한 SVG container입니다. 과거 배너 문구의 12:30PM/1:30PM은 해당 artwork 기록이며 현재 예배 일정을 임의로 변경하는 근거가 아닙니다. 브랜드는 navy `#17324D`, way blue `#2F6F9F`, warm gold `#C9973E`, light `#F4F6F7`, charcoal `#242A30`; 승인된 dark/light 로고는 `docs/branding/logos/` 및 manifests에 있습니다.

## 현재 알려진 경계와 과거 판단의 교정

전체 웹사이트를 Git만으로 **코드 유지보수**할 수 있도록 구성하지만, 운영 DB 데이터·외부 객체 저장소·DNS/MX·Google Workspace/Photos OAuth·Resend domain/webhook·예약 서비스·Discord 권한/토큰은 별도입니다. 비밀정보나 회원 기록을 public Git에 넣어 이를 해결하지 마세요.

과거 로그에서 Discord Idle 상태가 원인이라는 단정은 교정됐습니다. 설치된 voice library의 실제 상태 전이와 measured diagnostics를 보세요. 초기 UDP failure가 있었다고 플랫폼 전체 UDP 차단으로 단정하지 마세요. Python urllib의 HTTP403이 발생했으나 curl/브라우저는 성공한 사례도 있습니다. 서버 packet gap/underflow 측정은 수신자의 packet loss나 주관적 음질과 동일하지 않습니다.

원시 대화·브라우저 캡처·도구 출력에는 credentials 또는 개인자료가 섞일 수 있어 public archive로 복사하지 않았습니다. 프로젝트 결정과 검증 증거는 이 문서, `todo.md`, 기존 docs 및 commit messages로 인수인계합니다. 사용자 제공 이전 설계 파일은 provenance를 붙여 archive에 보존하되 현행 운영 지침으로 사용하지 않습니다.
