# OpenAI live Korean-to-English interpretation trial

## Scope and entry point

The administrator-only panel is inside `/admin/discord-tts`, above the existing Discord controls. It translates microphone/mixer speech into English audio and captions using `gpt-realtime-translate`. **Browser only** remains the default. The operator can explicitly select **Send English audio to Discord** to forward OpenAI's returned audio through the existing bot and configured voice channel.

DeepInfra Inworld, saved Dennis voice/rate/temperature, channel preferences, buffered Opus and the prepared-transcript workflow are separate and unchanged. Prepared paragraphs still require an explicit operator click for each next paragraph. The OpenAI model does not provide the existing Dennis voice picker or free-text translation prompts.

## Operator trial

1. Sign in with a church administrator account. Open the page in its own modern HTTPS browser tab if an embedded preview blocks microphone permission.
2. Connect headphones. Select the microphone or USB mixer input carrying Korean speech; **Refresh inputs** lists devices without opening the microphone.
3. Acknowledge that audio is sent to OpenAI and that API usage is paid. This is not covered merely by a ChatGPT subscription.
4. Click **Start translation trial**, allow microphone access, and speak a short Korean passage. **Live** requires actual WebRTC connection, not merely a successful credential request.
5. Listen to English audio and compare the caption’s meaning with the source. If playback is blocked, click **Play English audio**. Connection status alone does not prove audible playback or translation accuracy.
6. Click **Stop translation** when finished. Switching tabs or minimizing the browser does not intentionally stop the trial. Actual page exit/refresh, unmount, microphone loss, transport failure, provider closure and the120-second cap still stop it. Nothing automatically restarts or replays.

Avoid feeding the English output back into the Korean input. Before any congregation use, check theology, Scripture references, proper names, pauses and practical delay with a bilingual listener. The browser cap includes connection setup; it is **not** a provider-enforced spending limit. Configure account-level usage controls with OpenAI as appropriate.

## Optional English audio to Discord

1. Keep this administrator HTTPS page open, without navigating it to another URL or closing it. You may switch to Discord or another tab while the trial runs. In the existing Discord runtime controls below, start the existing bot if needed and wait for **Connected** with an empty queue. Do not start another bot or change channel IDs for this feature.
2. Select **Translation output → Send English audio to Discord**. Acknowledge the updated paid-processing and Discord-broadcast consent; changing output resets this acknowledgement.
3. Select the Korean microphone/mixer input and click **Start translation trial**. Discord reserves the existing player before microphone/provider startup. If disconnected or busy, no translation session starts; finish existing playback first.
4. Watch the separate **Discord** relay status. **Buffering** waits for a short jitter buffer; **streaming** indicates server playback, not proof that listeners hear it. The local audio control remains an English monitor. Use headphones; a separate listener/device should join the existing voice channel for comparison.
5. Click **Stop translation** to stop both paths and release the player. You can then use prepared paragraphs and normal Discord text again. The integration still stops at120seconds, on actual page exit/navigation/unmount, network/encoder/voice failure or bot Pause/Stop. It is not yet a full-service-duration unattended broadcaster.

**Background operation:** The application no longer treats visibilitychange as Stop, including during session startup. Returning to the tab does not create a second session. Keep the device awake: browser/OS freezing, discarded tabs, sleep or network loss can still suspend media/timers/uploads. Existing ingress/backlog/time limits stop the relay rather than accumulating or replaying audio. The browser cap is not a hard provider billing cutoff while a browser is frozen. For steadier operation, use the Discord desktop app or a separate listening device; the translation tab need not stay selected.

OpenAI's English voice is relayed directly: no caption re-synthesis and no extra DeepInfra TTS call. Dennis, saved speaking rate0.75 and temperature preferences still apply to the existing TTS paths, not OpenAI's live voice. While broadcasting, transcript/test/retry playback is rejected and incoming Discord text is ignored rather than saved or replayed later.

Relay audio uses fixed48kHz stereoPCM, ordered200ms administrator HTTP chunks and one persistent isolated20ms Opus encoder/resource. Each upload can carry up to three consecutive queued chunks, with one request in flight and no extra wait before the first send. This avoids imposing one complete HTTP round trip per200ms chunk. Six waiting chunks and the existing server buffer/rate/timeout limits still apply; the narrow HTTP envelope is160KiB and the whole group is validated before sequential admission. Brief buffer starvation fills with silence; excessive backlog, sequence failure or prolonged starvation ends the relay rather than playing delayed speech. Buffer and silence-fill counters are diagnostic only, not receiver packet-loss or quality measurements. No automatic reconnect/resend/replay occurs. Actual live channel/listener acceptance is separate from synthetic encoder/player/UI tests.

**“The Discord audio connection fell behind”** means the browser's pending-upload queue exceeded its limit. The displayed **Server audio buffer** is the last server snapshot, not that browser queue;200ms there can coexist with substantial pending audio still in the browser. Check the separate **Browser pending upload**, **Last upload round trip** and request chunk count. A slow request round trip or brief capture/main-thread burst can cause client overflow even while Discord runs short of packets. Do not infer a Discord codec, CPU, billing or receiver-quality diagnosis from these counters alone. After a failure, start a new trial explicitly; no failed chunks are retried or replayed. If it recurs on the updated version, provide the full relay panel including the browser timing values.

## Credentials and data boundaries

`GRACEWAY_OPENAI_API_KEY` is configured through protected project secret settings. The adapter never falls back to an unrelated sandbox `OPENAI_API_KEY`, and the permanent key is never returned to the browser. Both status and session creation require `adminProcedure`; responses use `Cache-Control: private, no-store`.

The server sends a fixed request to OpenAI’s translation client-secret endpoint: model `gpt-realtime-translate`, English output and a 60-second credential-creation TTL. The credential is held in browser memory and used only for the official translation WebRTC SDP exchange. A credential’s creation TTL does not terminate an already established session. Request throttling is in memory, per administrator, with three attempts per five minutes and no overlapping request; restarting or overlapping instances can reset/bypass that process-local throttle.

Input audio travels directly from browser to OpenAI over WebRTC. Optional Discord mode sends only the returned English media track through the website server's bounded in-memory encoder/buffer to Discord; it does not capture Discord conversations or forward the Korean microphone track to Discord. The website does not write audio, captions, microphone IDs, client credentials or provider bodies to its database or file storage. Recent captions are bounded to6,000characters in memory. The panel uses `manus-no-record`, and development recording excludes token, SDP and relay API payloads. OpenAI's and Discord's own processing/retention policies still apply; this is not a provider zero-retention promise.

## Error handling

Missing project key disables Start with configuration guidance. Rejected keys, unavailable model access, quota/rate limits and timed-out token requests have safe, actionable messages. Unknown provider errors are never reflected verbatim. Permission refusal closes the trial without requesting a token. Stop while permission/token/SDP is pending invalidates late results and closes any late microphone stream.

**“The trial allows three session requests per five minutes”** is the website's per-administrator admission limit, not an OpenAI billing or Discord connection error. All admitted credential requests count, including failed/cancelled attempts; a fixed five-minute window begins with the first request. Wait for that window to expire rather than repeatedly clicking Start. Refreshing the page does not clear the server counter. This limit and the120-second trial cap are unchanged by the tab-switch correction.

**December 19, 2026 diagnosis:** a single bounded synthetic/silent browser probe received HTTP200 when creating the credential, then HTTP429 at the OpenAI speech handshake with `credit_balance_exhausted` / `insufficient_quota`. The organization owning the API key had no available prepaid credits for this request. No real microphone, user speech, token, SDP or raw provider message was saved. This is a billing rejection before connection, not a proven microphone or endpoint failure.

The panel now reports the failed setup step, HTTP status and only allowlisted provider codes. It distinguishes exhausted credits, quota/spending limits, temporary rate limits, rejected credentials, invalid audio handshakes and browser/network failures. Failure JSON is capped at16KiB; arbitrary provider text never appears in diagnostics. Stop and failure still close input/peer/channel and never retry automatically.

To resolve exhausted credits, open [OpenAI API billing](https://platform.openai.com/account/billing) for the organization that owns this key and select **Buy credits** or **Add to credit balance**. Review the amount and auto-reload choice yourself; this website does not purchase credits or enable auto-recharge. The [official prepaid billing guide](https://help.openai.com/en/articles/8264778-what-is-prepaid-billing) states that balance updates can take a few minutes. Once the balance is available, start a new trial explicitly. Do not replace a working key merely because credits are exhausted.

If a network or provider session ends, there is no automatic retry. Correct the input, permissions, billing or network, then start explicitly when ready. Discord Start/Stop/Retry does not fix OpenAI billing or microphone errors; use it only for the existing bot's connection state. A Discord relay failure stops the translation trial, without affecting saved voice/channel preferences.

## Implementation and validation

- `server/openaiTranslation.ts` and `server/openaiTranslationRouter.ts`: fixed provider contract, validation, safe errors, throttling and staff authorization.
- `client/src/lib/openaiTranslationSession.ts`: media acquisition, WebRTC/data channel, captions, timers and generation-guarded cleanup.
- `client/src/components/OpenAiTranslationTrial.tsx`: consent, device selection, Start/Stop, status, captions and blocked-play recovery.
- `server/openai-translation-{api,client,ui,privacy}.test.ts`: synthetic provider/media/UI/privacy regression coverage. No unit test sends worship audio or starts a Discord bot.

- `client/src/lib/openaiDiscordRelay.ts` and `client/public/openai-discord-capture.js`: remote-track-only capture, fixed PCM batches, ordered bounded upload and generation-guarded cleanup.
- `server/openaiDiscordAudio.ts`, `server/openaiDiscordIngress.ts`, existing `server/discordBot.ts` and relay router procedures: continuous isolated Opus encoder/player reservation, narrow HTTP envelope, owned sessions and bounded teardown.
- `server/openai-discord-{api,audio,client,ingress,runtime,ui}.test.ts`: persistent relay authorization, sequence/rate bounds, continuous playback, conflicts, cancellation, capture and rendered UI tests.

December19 validation passed TypeScript and production build. The full run covered95files/606tests:605passed and one pre-existing external Google Drive newsletter test timed out; all3tests in that file passed on a focused retry without source or timeout changes. All new relay tests passed. Synthetic desktop/mobile browser checks used the real AudioWorklet, four ordered200ms batches per viewport, Stop and no horizontal overflow. An independently bundled production-ESM worker produced20individual20ms Opus packets through one resource. These checks used no real provider or bot and do not confirm live Discord audibility, delay or listener quality. Complete the short operator/listener comparison after deployment before congregation use.

The later browser-backlog correction passed TypeScript,15targeted test files/274tests and production build, including grouped-request debug-recorder privacy, alternate API path limits and terminal callbacks that cannot affect a reentrant new session. Synthetic before/after latency tests reproduced the old27-acknowledgement failure with the reported server counters; grouped delivery acknowledged all64chunks without drops/duplicates at500ms RTT, while genuinely unserviceable900ms RTT still stopped at the queue bound. Real desktop/mobile Chromium AudioWorklet runs each delivered61ordered chunks at a controlled500ms callback round trip, kept one upload in flight with groups no larger than3, showed separate timing diagnostics, stopped cleanly and had no horizontal overflow. This is a synthetic transport check, not a measurement of the operator's network or a live Discord listening test. The full95-file suite was not rerun for this focused correction.

The subsequent tab-switch correction passed TypeScript,12targeted files/245tests and production build. The22rendered UI tests include both output modes, startup/live hidden/visible continuation, one session only, remote-English attachment, explicit Stop/page exit/unmount, hidden120-second expiry and20-second setup timeout. Real Chromium/AudioWorklet desktop1280/mobile390 checks used controlled synthetic visibility events:8→18batches while hidden,41ordered chunks total, max3/request and one in flight, no uploads after Stop or horizontal overflow. The virtual-display browser did not expose native tab-hidden transitions, so these checks do not verify actual OS background scheduling, real provider/bot transport or listener quality. Confirm normal tab/app switching with the operator after publication. No provider/bot/DB actions or full-suite rerun were performed for this correction.

Actual project credential creation was checked on December 16, 2026: HTTP 200 with the requested model/English target and a short-lived credential. No audio was sent. This verifies token access **only**, not WebRTC interoperability, Korean interpretation quality or listener audio. Desktop/mobile visual QA uses a separately labeled synthetic fixture, not a forged administrator login or production data. Final operator microphone and bilingual listening remain acceptance steps.

## Container continuity

The migrated/restored project lacked a root Dockerfile and deployment declaration. The current container uses pinned Node 22.13.0/pnpm 10.4.1, the existing lockfile/workspace policy, production `dist/index.js`, ffmpeg and espeak-ng. It retains dependencies imported by the existing production server helper. `/_app/health` is an unauthenticated readiness endpoint.

`/api/public-runtime.js` exposes only a browser-safe allowlist for login, map browser credentials and analytics, allowing a clean container build without relying on private or unavailable build-time environment values. It never serializes server credentials or all of `process.env`. Deployment continues to use the existing domains and Reserved hosting. A rollout may replace the current Discord process; it is not an instantaneous cutover guarantee. Do not manually start a duplicate development bot.

## Official references

- [OpenAI realtime translation guide](https://developers.openai.com/api/docs/guides/realtime-translation)
- [Translation client-secret API](https://developers.openai.com/api/reference/resources/realtime/subresources/translations/subresources/client_secrets/methods/create/)
- [Realtime translation cookbook](https://developers.openai.com/cookbook/examples/voice_solutions/realtime_translation_guide)
- [gpt-realtime-translate model](https://developers.openai.com/api/docs/models/gpt-realtime-translate)

The published audio rate reviewed for this pilot was $0.034/minute. Treat future provider pricing/access changes separately from transport and listener acceptance.
