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
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (!env.DATABASE_URL) throw new Error("Missing required env var: DATABASE_URL");
  return {
    port: Number(env.PORT ?? 5070),
    databaseUrl: env.DATABASE_URL,
    platformDomains: list(env.PLATFORM_DOMAINS ?? "mailstr.app"),
    adminPubkey: env.ADMIN_PUBKEY ?? "",
    directoryKey: env.DOMAIN_DIRECTORY_KEY ?? "",
  };
}
