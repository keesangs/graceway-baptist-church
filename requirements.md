# Graceway website requirements

## Existing website and operations

Preserve the existing React/Express/tRPC/Drizzle application, website branding, bilingual public content, administrator authorization, Git history, domain routing and Reserved hosting. Existing source, CLAUDE.md, docs/PROJECT_CONTEXT.md and todo.md remain the detailed historical record.

Keep private meditation notes private and Today's Prayer between Scripture and Meditation Sharing. Preserve YouTube archives/metadata and newsletter scheduling, confirmation/unsubscribe/bounce and delivery idempotency. Feature testing must not mutate shared production content or send subscriber email.

## Existing Discord speech workflow

Keep DeepInfra Inworld, saved Dennis/rate/temperature preferences and routing unchanged. The saved operator settings override application defaults. Preserve buffered 20ms Opus, 6/12ms fades, 60ms encoder tail and single-bot lifecycle. Prepared transcript playback remains one complete paragraph per explicit operator click, with no automatic next paragraph. Live Discord text sentence splitting is a separate path.

## OpenAI live interpretation trial

The requested goal is live Korean worship audio translated into English audio, using OpenAI gpt-realtime-translate. The administrator-only trial within /admin/discord-tts now supports an explicit optional broadcast to the existing configured Discord voice channel. Browser-only remains the default. December18: the operator confirmed the funded browser translation works.

- Capture only the input microphone/mixer device explicitly chosen by the operator after Start; require a clear acknowledgement that audio is transmitted to OpenAI and incurs API usage.
- Provide a separate live-translation panel with input selection/refresh, Start, Stop, elapsed time, connection/error states, English captions and English browser audio playback. Korean source language is auto-detected by the model. Do not promise instant or perfect translation.
- No automatic session creation on mount, polling, remount, reconnect or completion. Duplicate starts are guarded. Stop/navigation/unmount and failure close the peer connection, stop microphone tracks, detach playback and cancel pending work. A late async result must not restore a stopped session.
- Changing tabs, hiding or minimizing the browser must not itself invoke Stop, in either browser-only or Discord mode. The explicitly started trial may continue until an existing stop condition; returning to the tab must not create another session. Explain that browser/OS suspension, device sleep and network failure can still interrupt background media. This is not an unattended persistent service.
- Limit each browser trial to 120 seconds and connection establishment to a bounded timeout. The browser cap is not a provider-enforced spending limit; use provider account budgets as well. Never automatically reconnect or replay.
- Use only the server-managed GRACEWAY_OPENAI_API_KEY against the official OpenAI translation API. The permanent key is never returned to the browser or logged. An admin-only mutation may return a narrowly scoped short-lived client credential with a 60-second creation TTL, held only in memory.
- Fix the model and English target on the server; do not accept arbitrary upstream endpoints, models, prompts or target languages. Add bounded request throttling, safe provider errors, no-store headers and a status query that returns presence metadata only.
- Do not persist source audio, generated audio, captions, client credentials or provider responses in website DB, file storage, localStorage or Git. OpenAI's own processing/retention policies apply; do not claim end-to-end zero retention.
- Trial does not change DeepInfra, saved preferences, transcript data, channel configuration, hosting or production data. Optional broadcast uses the existing connected/Ready Discord bot; it never starts a second bot or changes routing. Actual microphone and bilingual/Discord listener verification must be performed by the operator.
- Connection failures must identify the failed setup step and, when available, HTTP status and an allowlisted provider code. Distinguish exhausted API credits/quota from temporary rate limiting and browser/microphone/network failures. Never display raw provider error text, token, SDP or audio. Billing purchase/auto-reload choices remain with the user; do not automatically retry or silently change providers.

## Optional OpenAI audio to Discord

- The operator explicitly selects broadcast before Start. Relay only OpenAI's returned English audio, never the Korean microphone track; do not re-synthesize captions, apply Dennis/rate settings, mix sources or charge for a second TTS provider. Saved Dennis/rate0.75 and manual next-paragraph behavior remain unchanged.
- Require administrator authorization and a Connected/Ready, idle existing bot. Reserve its single player exclusively; reject transcript/test/retry admission and ignore live Discord text while broadcasting, without retaining those messages for later playback.
- Send small ordered PCM batches through same-origin authenticated HTTP, bounded by strict payload/sequence/owner validation. Permit up to three consecutive200ms chunks in one ordered request so a response round trip longer than200ms does not inherently limit sustained throughput. Keep one upload request in flight, at most six waiting chunks and a narrow160KiB request envelope; validate the entire group before applying any chunk. Do not remove backlog, timeout or rate safeguards to hide slow delivery. Use a persistent isolated Opus encoder and one continuous buffered resource, not a new sentence/resource per batch. Keep memory/latency bounded; fail closed on overflow, sequence gaps, idle/network failure, bot pause/stop/disconnect and the120-second limit. Never reconnect, resend or replay automatically.
- Explicit Stop, actual page exit/pagehide, unmount and any translation/relay failure release audio nodes, requests, encoder and the reserved player. A visibilitychange alone does not stop the relay. Late start/append results cannot revive a stopped relay. Audio/session payloads must be excluded from development recording and never stored in DB/files/localStorage/logs.
- Show independent relay status and safe buffer/underflow counters; distinguish local monitoring from Discord delivery. Show browser pending-upload duration and last request round-trip/group size separately from the server audio buffer, including the last failure snapshot. Numeric transport diagnostics must not expose audio, credentials or session IDs. Synthetic tests may exercise encoding/player behavior without a real bot. Actual channel playback/listener quality remains explicit acceptance, not inferred from unit tests or HTTP status.

## Acceptance

Verify admin/non-admin access, fixed provider request, token/error redaction, throttling, no-auto-start, captions, explicit lifecycle, timeout/120-second cap, playback-blocked recovery and stale completion cleanup with mocked integration tests. Run TypeScript, full regression tests, build and desktop/mobile visual checks. Record actual provider access separately from translation/listener verification. Preserve a secure-key failure as an actionable error rather than silently falling back to a different model.
