# OpenAI live Korean-to-English interpretation trial

## Scope and entry point

The administrator-only panel is inside `/admin/discord-tts`, above the existing Discord controls. It translates microphone/mixer speech into English audio and captions using `gpt-realtime-translate`. This release plays English audio **in the operator’s browser only**. It does not send that audio to Discord or distribute it to congregation members.

DeepInfra Inworld, saved Dennis voice/rate/temperature, channel preferences, buffered Opus and the prepared-transcript workflow are separate and unchanged. Prepared paragraphs still require an explicit operator click for each next paragraph. The OpenAI model does not provide the existing Dennis voice picker or free-text translation prompts.

## Operator trial

1. Sign in with a church administrator account. Open the page in its own modern HTTPS browser tab if an embedded preview blocks microphone permission.
2. Connect headphones. Select the microphone or USB mixer input carrying Korean speech; **Refresh inputs** lists devices without opening the microphone.
3. Acknowledge that audio is sent to OpenAI and that API usage is paid. This is not covered merely by a ChatGPT subscription.
4. Click **Start translation trial**, allow microphone access, and speak a short Korean passage. **Live** requires actual WebRTC connection, not merely a successful credential request.
5. Listen to English audio and compare the caption’s meaning with the source. If playback is blocked, click **Play English audio**. Connection status alone does not prove audible playback or translation accuracy.
6. Click **Stop translation**. The browser also stops after 120 seconds, on a hidden tab/page exit, unmount, microphone loss, transport failure or provider closure. Nothing automatically restarts or replays.

Avoid feeding the English output back into the Korean input. Before any congregation use, check theology, Scripture references, proper names, pauses and practical delay with a bilingual listener. The browser cap includes connection setup; it is **not** a provider-enforced spending limit. Configure account-level usage controls with OpenAI as appropriate.

## Credentials and data boundaries

`GRACEWAY_OPENAI_API_KEY` is configured through protected project secret settings. The adapter never falls back to an unrelated sandbox `OPENAI_API_KEY`, and the permanent key is never returned to the browser. Both status and session creation require `adminProcedure`; responses use `Cache-Control: private, no-store`.

The server sends a fixed request to OpenAI’s translation client-secret endpoint: model `gpt-realtime-translate`, English output and a 60-second credential-creation TTL. The credential is held in browser memory and used only for the official translation WebRTC SDP exchange. A credential’s creation TTL does not terminate an already established session. Request throttling is in memory, per administrator, with three attempts per five minutes and no overlapping request; restarting or overlapping instances can reset/bypass that process-local throttle.

Input audio travels directly from browser to OpenAI over WebRTC. The website does not write audio, captions, microphone IDs, client credentials or provider bodies to its database or file storage. Recent captions are bounded to 6,000 characters in memory. The panel uses the existing `manus-no-record` UI-recording opt-out, and the development fetch recorder excludes the translation token and SDP requests. OpenAI’s own processing/retention policies still apply; this is not a zero-retention promise for the provider.

## Error handling

Missing project key disables Start with configuration guidance. Rejected keys, unavailable model access, quota/rate limits and timed-out token requests have safe, actionable messages. Unknown provider errors are never reflected verbatim. Permission refusal closes the trial without requesting a token. Stop while permission/token/SDP is pending invalidates late results and closes any late microphone stream.

**December 19, 2026 diagnosis:** a single bounded synthetic/silent browser probe received HTTP200 when creating the credential, then HTTP429 at the OpenAI speech handshake with `credit_balance_exhausted` / `insufficient_quota`. The organization owning the API key had no available prepaid credits for this request. No real microphone, user speech, token, SDP or raw provider message was saved. This is a billing rejection before connection, not a proven microphone or endpoint failure.

The panel now reports the failed setup step, HTTP status and only allowlisted provider codes. It distinguishes exhausted credits, quota/spending limits, temporary rate limits, rejected credentials, invalid audio handshakes and browser/network failures. Failure JSON is capped at16KiB; arbitrary provider text never appears in diagnostics. Stop and failure still close input/peer/channel and never retry automatically.

To resolve exhausted credits, open [OpenAI API billing](https://platform.openai.com/account/billing) for the organization that owns this key and select **Buy credits** or **Add to credit balance**. Review the amount and auto-reload choice yourself; this website does not purchase credits or enable auto-recharge. The [official prepaid billing guide](https://help.openai.com/en/articles/8264778-what-is-prepaid-billing) states that balance updates can take a few minutes. Once the balance is available, start a new trial explicitly. Do not replace a working key merely because credits are exhausted.

If a network or provider session ends, there is no automatic retry. Correct the input, permissions, billing or network, then start explicitly when ready. Do not use Discord Start/Stop/Retry to troubleshoot this browser-only trial.

## Implementation and validation

- `server/openaiTranslation.ts` and `server/openaiTranslationRouter.ts`: fixed provider contract, validation, safe errors, throttling and staff authorization.
- `client/src/lib/openaiTranslationSession.ts`: media acquisition, WebRTC/data channel, captions, timers and generation-guarded cleanup.
- `client/src/components/OpenAiTranslationTrial.tsx`: consent, device selection, Start/Stop, status, captions and blocked-play recovery.
- `server/openai-translation-{api,client,ui,privacy}.test.ts`: synthetic provider/media/UI/privacy regression coverage. No unit test sends worship audio or starts a Discord bot.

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
