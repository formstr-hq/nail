// Copied from formstr-backend src/services/dkim.ts (main) so both write DKIM
// keys to mailcow's Redis identically. Reads MAILCOW_REDIS_HOST/PORT/PASSWORD
// from the environment at call time, as the backend does.
import net from "node:net";
import { generateKeyPairSync } from "node:crypto";

/**
 * DKIM key management for tenant domains.
 *
 * mailcow's rspamd reads signing keys from Redis, in three hashes:
 *   DKIM_SELECTORS   <domain>            -> selector
 *   DKIM_PUB_KEYS    <domain>            -> base64 RSA public key
 *   DKIM_PRIV_KEYS   <selector>.<domain> -> PKCS#8 PEM private key
 *
 * Writing there is how mailcow's own UI does it, so a tenant domain becomes
 * indistinguishable from a hosted one to the signing path. Doing it from here
 * (rather than via mailcow's API) is deliberate: `add/dkim` refuses domains
 * that are not in mailcow's `domain` table, and adding tenant domains there is
 * the control-plane coupling this design exists to avoid (verified on staging:
 * `access_denied` for a tenant domain).
 *
 * Speaks RESP over a socket rather than pulling in a redis client library:
 * this module needs HGET and HSET only, and a dependency is not worth its
 * supply-chain surface for that.
 *
 * The private key is written to Redis and never logged or returned; only the
 * public record leaves this module, for the caller to publish in DNS.
 */

export interface DkimKeyPair {
  selector: string;
  /** The full TXT value to publish: `v=DKIM1; k=rsa; p=...`. */
  dnsTxtValue: string;
  /** base64 of the public key, without the PEM wrapper. */
  publicKeyB64: string;
}

export type DkimResult =
  | { status: "created"; key: DkimKeyPair }
  | { status: "exists"; key: DkimKeyPair }
  | { status: "unavailable"; reason: string };

const DEFAULT_SELECTOR = "dkim";
const COMMAND_TIMEOUT_MS = 5000;

export function dkimTxtValue(publicKeyB64: string): string {
  return `v=DKIM1; k=rsa; p=${publicKeyB64}`;
}

/** Strip PEM armour and whitespace, leaving the base64 body mailcow stores. */
export function base64Body(pem: string): string {
  return pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
}

/**
 * Generate a 2048-bit RSA keypair and the DNS record for it.
 *
 * 2048 is mailcow's default and the widely-accepted minimum; larger keys
 * overflow DNS TXT records once base64-encoded.
 */
export function generateDkimKeyPair(
  selector = DEFAULT_SELECTOR,
): DkimKeyPair & { privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const publicKeyB64 = base64Body(publicKey);
  return {
    selector,
    publicKeyB64,
    dnsTxtValue: dkimTxtValue(publicKeyB64),
    privateKeyPem: privateKey,
  };
}

/** Encode one command as an inline RESP array. */
function encodeCommand(parts: string[]): string {
  const body = parts.map((p) => `$${Buffer.byteLength(p)}\r\n${p}\r\n`).join("");
  return `*${parts.length}\r\n${body}`;
}

/**
 * A minimal sequential RESP client: one connection, one outstanding command at
 * a time. Sequential is deliberate — the alternative (pipelining with a reply
 * queue) is more code and more ways to desynchronise, and this module issues
 * at most three commands per domain.
 */
class RedisConnection {
  private socket: net.Socket;
  private buffer = Buffer.alloc(0);
  private waiter: ((value: string | null) => void) | null = null;
  private error: Error | null = null;

  constructor(host: string, port: number, private password?: string) {
    this.socket = net.connect({ host, port });
    this.socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pump();
    });
    this.socket.on("error", (err) => {
      this.error = err;
      const w = this.waiter;
      this.waiter = null;
      w?.(null);
    });
  }

  /** Resolve once connected. */
  async ready(): Promise<void> {
    if (this.socket.readyState === "open") return;
    await new Promise<void>((resolve, reject) => {
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
      setTimeout(() => reject(new Error("redis connect timeout")), COMMAND_TIMEOUT_MS);
    });
  }

  /** Parse one complete RESP reply, or null if more bytes are needed. */
  private parse(): { value: string | null } | null {
    if (this.buffer.length === 0) return null;
    const type = this.buffer[0];
    const lineEnd = this.buffer.indexOf("\r\n", 1);
    if (lineEnd === -1) return null;
    const line = this.buffer.subarray(1, lineEnd).toString("utf8");

    if (type === 0x2b || type === 0x3a) {
      // +simple string, :integer
      this.buffer = this.buffer.subarray(lineEnd + 2);
      return { value: line };
    }
    if (type === 0x24) {
      // $bulk string
      const len = Number(line);
      if (len === -1) {
        this.buffer = this.buffer.subarray(lineEnd + 2);
        return { value: null };
      }
      const start = lineEnd + 2;
      if (this.buffer.length < start + len + 2) return null;
      const value = this.buffer.subarray(start, start + len).toString("utf8");
      this.buffer = this.buffer.subarray(start + len + 2);
      return { value };
    }
    if (type === 0x2d) {
      // -error: consume and report as absent
      this.buffer = this.buffer.subarray(lineEnd + 2);
      return { value: null };
    }
    // Unknown type: drain the line to stay in sync.
    this.buffer = this.buffer.subarray(lineEnd + 2);
    return { value: null };
  }

  private pump(): void {
    if (!this.waiter) return;
    const parsed = this.parse();
    if (!parsed) return;
    const w = this.waiter;
    this.waiter = null;
    w(parsed.value);
  }

  /** Send one command and await its reply. */
  async command(parts: string[]): Promise<string | null> {
    if (this.error) throw this.error;
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
      this.socket.write(encodeCommand(parts));
      setTimeout(() => {
        if (this.waiter === resolve) {
          this.waiter = null;
          resolve(null);
        }
      }, COMMAND_TIMEOUT_MS);
    });
  }

  async connect(): Promise<void> {
    await this.ready();
    if (this.password) {
      await this.command(["AUTH", this.password]);
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Open, authenticate, run `fn`, close. One connection per call. */
async function withRedis<T>(fn: (c: RedisConnection) => Promise<T>): Promise<T> {
  const host = process.env.MAILCOW_REDIS_HOST;
  if (!host) throw new Error("MAILCOW_REDIS_HOST is not configured");
  const port = Number(process.env.MAILCOW_REDIS_PORT ?? 6379);

  const conn = new RedisConnection(host, port, process.env.MAILCOW_REDIS_PASSWORD);
  try {
    await conn.connect();
    return await fn(conn);
  } finally {
    conn.close();
  }
}

/**
 * Ensure a domain has DKIM keys, generating them if absent.
 *
 * Idempotent by design: a domain that already has a key keeps it, because
 * rotating a live domain's DKIM key would break signatures until DNS catches
 * up. Returns `exists` with the public record so the DNS panel can always show
 * what is actually live rather than a placeholder.
 */
export async function ensureDkimKey(
  domain: string,
  selector = DEFAULT_SELECTOR,
): Promise<DkimResult> {
  const normalised = domain.trim().toLowerCase();

  try {
    return await withRedis(async (redis) => {
      const existingPub = await redis.command(["HGET", "DKIM_PUB_KEYS", normalised]);
      const existingSelector =
        (await redis.command(["HGET", "DKIM_SELECTORS", normalised])) || selector;

      if (existingPub) {
        return {
          status: "exists" as const,
          key: {
            selector: existingSelector,
            publicKeyB64: existingPub,
            dnsTxtValue: dkimTxtValue(existingPub),
          },
        };
      }

      const { privateKeyPem, ...key } = generateDkimKeyPair(selector);

      await redis.command(["HSET", "DKIM_SELECTORS", normalised, key.selector]);
      await redis.command(["HSET", "DKIM_PUB_KEYS", normalised, key.publicKeyB64]);
      await redis.command([
        "HSET",
        "DKIM_PRIV_KEYS",
        `${key.selector}.${normalised}`,
        privateKeyPem,
      ]);

      return { status: "created" as const, key };
    });
  } catch (err) {
    return { status: "unavailable", reason: (err as Error).message };
  }
}

/** Read the public record if one exists, without generating anything. */
export async function getDkimDnsValue(domain: string): Promise<string | null> {
  try {
    const pub = await withRedis((redis) =>
      redis.command(["HGET", "DKIM_PUB_KEYS", domain.trim().toLowerCase()]),
    );
    return pub ? dkimTxtValue(pub) : null;
  } catch {
    // Best-effort: the caller falls back to a placeholder.
    return null;
  }
}
