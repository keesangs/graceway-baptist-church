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

The pilot is separate from existing DeepInfra TTS and buffered Discord playback. Streaming Discord distribution would be a subsequent explicitly tested feature, not a disguised change to the manual paragraph path. No automatic startup, reconnect, or broadcasting.
