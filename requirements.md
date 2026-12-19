# Graceway website requirements

## Existing website and operations

Preserve the existing React/Express/tRPC/Drizzle application, website branding, bilingual public content, administrator authorization, Git history, domain routing and Reserved hosting. Existing source, CLAUDE.md, docs/PROJECT_CONTEXT.md and todo.md remain the detailed historical record.

Keep private meditation notes private and Today's Prayer between Scripture and Meditation Sharing. Preserve YouTube archives/metadata and newsletter scheduling, confirmation/unsubscribe/bounce and delivery idempotency. Feature testing must not mutate shared production content or send subscriber email.

## Existing Discord speech workflow

Keep DeepInfra Inworld, saved Dennis/rate/temperature preferences and routing unchanged. The saved operator settings override application defaults. Preserve buffered 20ms Opus, 6/12ms fades, 60ms encoder tail and single-bot lifecycle. Prepared transcript playback remains one complete paragraph per explicit operator click, with no automatic next paragraph. Live Discord text sentence splitting is a separate path.

## OpenAI live interpretation trial

The requested goal is live Korean worship audio translated into English audio, using OpenAI gpt-realtime-translate. First release is an administrator-only browser trial within /admin/discord-tts, not a congregation-facing service and not Discord broadcast.

- Capture only the input microphone/mixer device explicitly chosen by the operator after Start; require a clear acknowledgement that audio is transmitted to OpenAI and incurs API usage.
- Provide a separate live-translation panel with input selection/refresh, Start, Stop, elapsed time, connection/error states, English captions and English browser audio playback. Korean source language is auto-detected by the model. Do not promise instant or perfect translation.
- No automatic session creation on mount, polling, remount, reconnect or completion. Duplicate starts are guarded. Stop/navigation/unmount and failure close the peer connection, stop microphone tracks, detach playback and cancel pending work. A late async result must not restore a stopped session.
- Limit each browser trial to 120 seconds and connection establishment to a bounded timeout. The browser cap is not a provider-enforced spending limit; use provider account budgets as well. Never automatically reconnect or replay.
- Use only the server-managed GRACEWAY_OPENAI_API_KEY against the official OpenAI translation API. The permanent key is never returned to the browser or logged. An admin-only mutation may return a narrowly scoped short-lived client credential with a 60-second creation TTL, held only in memory.
- Fix the model and English target on the server; do not accept arbitrary upstream endpoints, models, prompts or target languages. Add bounded request throttling, safe provider errors, no-store headers and a status query that returns presence metadata only.
- Do not persist source audio, generated audio, captions, client credentials or provider responses in website DB, file storage, localStorage or Git. OpenAI's own processing/retention policies apply; do not claim end-to-end zero retention.
- Trial does not change DeepInfra, Discord controls, preferences, transcript data, bot state, hosting or production data. Actual microphone permission and bilingual listener verification must be performed by the operator.
- Connection failures must identify the failed setup step and, when available, HTTP status and an allowlisted provider code. Distinguish exhausted API credits/quota from temporary rate limiting and browser/microphone/network failures. Never display raw provider error text, token, SDP or audio. Billing purchase/auto-reload choices remain with the user; do not automatically retry or silently change providers.

## Acceptance

Verify admin/non-admin access, fixed provider request, token/error redaction, throttling, no-auto-start, captions, explicit lifecycle, timeout/120-second cap, playback-blocked recovery and stale completion cleanup with mocked integration tests. Run TypeScript, full regression tests, build and desktop/mobile visual checks. Record actual provider access separately from translation/listener verification. Preserve a secure-key failure as an actionable error rather than silently falling back to a different model.
