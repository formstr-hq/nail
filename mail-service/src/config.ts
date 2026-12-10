/**
 * Mail-service settings, read once from the environment.
 *
 * Nothing here is a secret the service could run without: DATABASE_URL is
 * required, everything else has a safe default.
 */

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

export interface Config {
  port: number;
  databaseUrl: string;
  /** Domains served by deployment config rather than a workspace row. */
  platformDomains: string[];
  /** Answers the well-known for an unclaimed reserved name (backend behaviour). */
  adminPubkey: string;
  /** Bearer key for the bridge's domain directory; empty = open (local dev). */
  directoryKey: string;
  /** Public hostnames a NIP-98 `u` tag may name (the backend's, when it forwards). */
  authHosts: string[];
  /** The mailcow host workspace MX records point at (backend: MAIL_HOST, else MAIL_DOMAIN). */
  mailHost: string;
  /** Resolvers for domain verification (public by default). */
  verifyDnsServers: string[];
  /** The bridge's send API (internal), for send-wrap. */
  bridgeSendUrl: string;
  bridgeSendKey: string;
  /** This API's public base URL, advertised in mail discovery. */
  mailApiBaseUrl: string;
  /** Relays advertised in mail discovery. */
  discoveryRelays: string[];
  /** Bearer key the backend uses for /internal/*; empty = those routes refuse everything. */
  internalKey: string;
  /** Storage-plans proxy + this service's own NIP-98 key; null = grant moves skipped. */
  storage: { url: string; serviceKey: string } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (!env.DATABASE_URL) throw new Error("Missing required env var: DATABASE_URL");
  return {
    port: Number(env.PORT ?? 5070),
    databaseUrl: env.DATABASE_URL,
    platformDomains: list(env.PLATFORM_DOMAINS ?? "mailstr.app"),
    adminPubkey: env.ADMIN_PUBKEY ?? "",
    directoryKey: env.DOMAIN_DIRECTORY_KEY ?? "",
    authHosts: list(env.AUTH_HOSTS),
    mailHost: env.MAIL_HOST || list(env.PLATFORM_DOMAINS ?? "mailstr.app")[0] || "mail.example.com",
    verifyDnsServers: list(env.VERIFY_DNS_SERVERS ?? "1.1.1.1,8.8.8.8,9.9.9.9"),
    bridgeSendUrl: env.BRIDGE_SEND_URL ?? "",
    bridgeSendKey: env.BRIDGE_SEND_API_KEY ?? "",
    mailApiBaseUrl: env.MAIL_API_BASE_URL ?? "",
    discoveryRelays: (env.MAIL_DISCOVERY_RELAYS ?? "wss://relay.primal.net,wss://nos.lol")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean),
    storage:
      env.STORAGE_PLANS_URL && env.STORAGE_SERVICE_KEY
        ? { url: env.STORAGE_PLANS_URL, serviceKey: env.STORAGE_SERVICE_KEY }
        : null,
    internalKey: env.INTERNAL_KEY ?? "",
  };
}
