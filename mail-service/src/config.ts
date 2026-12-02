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
  /** The mailcow host workspace MX records point at. */
  mailHost: string;
  /** Storage-plans proxy + this service's own NIP-98 key; null = grant moves skipped. */
  storage: { url: string; serviceKey: string } | null;
  /** mailcow's Redis, read-only, for the DKIM value in the DNS view; null = placeholder. */
  redis: { host: string; port: number; password?: string } | null;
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
    mailHost: env.MAIL_HOST || "mail.example.com",
    storage:
      env.STORAGE_PLANS_URL && env.STORAGE_SERVICE_KEY
        ? { url: env.STORAGE_PLANS_URL, serviceKey: env.STORAGE_SERVICE_KEY }
        : null,
    redis: env.MAILCOW_REDIS_HOST
      ? {
          host: env.MAILCOW_REDIS_HOST,
          port: Number(env.MAILCOW_REDIS_PORT ?? 6379),
          password: env.MAILCOW_REDIS_PASSWORD || undefined,
        }
      : null,
  };
}
