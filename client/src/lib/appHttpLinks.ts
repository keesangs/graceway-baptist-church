import { httpBatchLink, httpLink, splitLink } from "@trpc/client";
import type { AnyRouter } from "@trpc/server";

const LIVE_RELAY_PATHS = new Set([
  "openaiTranslation.beginRelay",
  "openaiTranslation.appendRelay",
  "openaiTranslation.appendRelayBatches",
  "openaiTranslation.stopRelay",
  "openaiTranslation.relayStatus",
]);

type AppHttpOptions<TRouter extends AnyRouter> = Parameters<
  typeof httpLink<TRouter>
>[0] &
  Parameters<typeof httpBatchLink<TRouter>>[0];

export function createAppHttpLinks<TRouter extends AnyRouter>(
  options: AppHttpOptions<TRouter>
) {
  // Live audio uses a narrow byte/operation envelope. Unrelated admin reads or
  // document uploads must not join it. PCM chunks still travel together inside
  // one appendRelayBatches operation; normal website traffic stays batched.
  return [
    splitLink<TRouter>({
      condition: operation => LIVE_RELAY_PATHS.has(operation.path),
      true: httpLink<TRouter>(options),
      false: httpBatchLink<TRouter>(options),
    }),
  ];
}
