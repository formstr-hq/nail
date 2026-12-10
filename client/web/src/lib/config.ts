// Configuration is resolved once, in this order:
//   1. window.__MAILSTR_CONFIG__ — written at container start (/config.js)
//   2. Vite env vars (VITE_*) — local builds and dev
//   3. defaults below
//
// Deployment values are never baked into the image: the Docker runtime stage
// generates /output/config.js from the environment of the container.

/** Shape of the runtime config emitted by the web image's entrypoint. */
export interface MailstrRuntimeConfig {
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  apiCanonicalBaseUrl?: string;
  mailDomain?: string;
  mailsUrl?: string;
  bridgeDomain?: string;
  pgpKeyserver?: string;
}

interface ViteEnv {
  DEV?: boolean;
  readonly [key: string]: string | boolean | undefined;
}

const env: ViteEnv =
  // `import.meta.env` only exists inside Vite. prerender.js also imports this
  // module under plain Node (type-stripped), where it must be emulated —
  // with DEV forced false so the production defaults apply.
  typeof import.meta.env === "object"
    ? (import.meta.env as ViteEnv)
    : { DEV: false };
const dev = env.DEV === true;

// prerender.js also evaluates this module in Node, where `window` is absent.
const runtime: MailstrRuntimeConfig =
  typeof window === "object"
    ? (window as Window & { __MAILSTR_CONFIG__?: MailstrRuntimeConfig })
        .__MAILSTR_CONFIG__ ?? {}
    : {};

/** Empty strings count as unset so a blank build arg cannot shadow a default. */
const value = (candidate: unknown): string | undefined =>
  typeof candidate === "string" && candidate.trim() !== ""
    ? candidate
    : undefined;

/** Runtime config wins over the Vite env for the same key. */
const resolve = (
  runtimeValue: unknown,
  envValue: unknown,
): string | undefined => value(runtimeValue) ?? value(envValue);

export const config = {
  // Empty in dev on purpose: requests go to a same-origin path and Vite's
  // `/api` proxy forwards them (see vite.config.ts). api.formstr.app only
  // allows a fixed set of origins and answers anything else with a 500 rather
  // than a CORS rejection, so a direct call from localhost cannot work. Point
  // the proxy at a local backend with VITE_API_PROXY_TARGET=http://localhost:5000.
  apiBaseUrl:
    resolve(runtime.apiBaseUrl, env.VITE_API_BASE_URL) ??
    (dev ? "" : "https://api.formstr.app"),
  // Same for the payment WebSocket: derive the dev origin from the page so it
  // rides Vite's `/ws` proxy instead of skipping it.
  wsBaseUrl:
    resolve(runtime.wsBaseUrl, env.VITE_WS_BASE_URL) ??
    (dev
      ? typeof window === "undefined"
        ? "ws://localhost:5173"
        : `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}`
      : "wss://api.formstr.app"),
  /** Origin the mail app signs into NIP-98 `u` tags. */
  apiCanonicalBaseUrl:
    resolve(runtime.apiCanonicalBaseUrl, env.VITE_API_CANONICAL_BASE_URL) ??
    "https://api.formstr.app",
  /** Domain of the addresses users claim (name@mailDomain). */
  mailDomain:
    resolve(runtime.mailDomain, env.VITE_MAIL_DOMAIN) ?? "mailstr.app",
  /** Where the actual mail UI lives (proxy-passed by the external nginx). */
  mailsUrl: resolve(runtime.mailsUrl, env.VITE_MAILS_URL) ?? "/mails",
  /** Outbound bridge domain used for NIP-05 `_smtp` lookups. */
  bridgeDomain:
    resolve(runtime.bridgeDomain, env.VITE_BRIDGE_DOMAIN) ?? "mailstr.app",
  /** VKS keyserver used as a PGP lookup fallback. */
  pgpKeyserver:
    resolve(runtime.pgpKeyserver, env.VITE_PGP_KEYSERVER) ??
    "https://keys.openpgp.org",
};
