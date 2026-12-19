# Graceway application architecture

## Existing application

React 19, TypeScript, Vite, Tailwind 4 and Wouter frontend; Express and tRPC backend; Drizzle/MySQL managed database. The existing application/server build is preserved. A missing container declaration/Dockerfile in the restored workspace is re-established with pinned Node/pnpm, the existing production entrypoint and audio dependencies; Reserved hosting and domains are unchanged. Public and admin pages share existing Grace Navy #17324D, Warm Gold #C9973E and light #F4F6F7 tokens, components and bilingual conventions. Detailed source maps and operational context are in CLAUDE.md and docs/PROJECT_CONTEXT.md.

Cookie authentication and server adminProcedure enforce staff authorization. The managed DB is shared with production. Discord operates as one Reserved-hosting instance; developer autostart is disabled.

## OpenAI browser interpretation pilot

- server/openaiTranslation.ts owns fixed model/English target, credential-presence status, OpenAI short-lived client-secret creation, bounded per-admin in-memory throttle and safe response validation/errors.
- server/openaiTranslationRouter.ts exposes only administrator status/createSession procedures through the existing tRPC router. No schema migration or transcript storage is required.
- client/src/lib/openaiTranslationSession.ts owns browser getUserMedia, WebRTC/data-channel negotiation, direct official OpenAI SDP exchange using the ephemeral credential, event handling, timers and cleanup. It never imports Discord runtime or invokes Discord APIs.
- client/src/components/OpenAiTranslationTrial.tsx presents microphone selection, consent/usage acknowledgement, state, Start/Stop, English captions, English audio and a 120-second browser trial cap. It is mounted only inside the existing authenticated administrator page.

The browser captures audio only after a click. Audio goes directly to OpenAI over WebRTC; English audio returns as a media track. The website server only creates the short-lived client credential. Captions, device IDs and session credentials remain in browser memory and are never saved. The 60-second credential TTL limits session creation, not the length of an established provider session; the 120-second trial stop is client-side.

The pilot remains separate from DeepInfra TTS. Optional explicitly selected Discord broadcast forwards only the returned English media track through a fixed AudioWorklet into48kHz stereo PCM16LE. Ordered200ms batches use the existing same-origin administrator tRPC authentication with strict session owner, UUID, sequence, length and120-second bounds. This avoids a new WebSocket deployment/proxy contract and does not re-synthesize captions.

The existing singleton Discord runtime grants an exclusive player lease only when Connected/Ready and idle. A persistent isolated opusscript encoder creates continuous20ms packets and one jitter-buffered resource. Transcript/test/retry admission is rejected and incoming Discord text ignored during the lease, never queued for later playback. No DB migration, routing change, bot replacement or saved voice/rate changes. Memory/latency/idle bounds and connection/pause/Stop/expiry failure terminate the stream; late callbacks cannot stop an unrelated player or revive an old relay. Both browser and server retain audio only briefly in memory, with relay API requests excluded from the development recorder. No automatic startup, reconnect, resend, replay or broadcasting.
