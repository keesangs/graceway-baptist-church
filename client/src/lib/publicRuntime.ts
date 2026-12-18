export type PublicRuntimeConfig = {
  oauthPortalUrl?: string;
  appId?: string;
  mapsBaseUrl?: string;
  mapsBrowserKey?: string;
  analyticsEndpoint?: string;
  analyticsWebsiteId?: string;
};
declare global {
  interface Window {
    __GRACEWAY_PUBLIC_CONFIG__?: PublicRuntimeConfig;
  }
}
export function publicRuntimeConfig(): PublicRuntimeConfig {
  return typeof window === "undefined"
    ? {}
    : (window.__GRACEWAY_PUBLIC_CONFIG__ ?? {});
}
