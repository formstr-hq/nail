import net from "node:net";
import { randomBytes } from "node:crypto";

/**
 * The DNS records a workspace owner publishes, exactly as the backend builds
 * them (services/domainDns.ts `buildDnsRecords`), and the DKIM value read
 * from mailcow's Redis (services/dkim.ts `getDkimDnsValue`).
 */

export interface DnsRecord {
  name: string;
  type: string;
  value: string;
  priority?: number;
}

export function newDnsToken(): string {
  return `mailstr-verify-${randomBytes(16).toString("hex")}`;
}

export function buildDnsRecords(params: {
  domain: string;
  dnsToken: string;
  dkimTxtValue?: string | null;
  mailHost: string;
}): Record<"verify" | "mx" | "spf" | "dkim" | "dmarc", DnsRecord> {
  const { domain, dnsToken } = params;
  return {
    verify: { name: `_mailstr-verify.${domain}`, type: "TXT", value: dnsToken },
    mx: { name: domain, type: "MX", value: params.mailHost, priority: 10 },
    spf: { name: domain, type: "TXT", value: "v=spf1 mx ~all" },
    // Only claim a DKIM record when there is a key rspamd will sign with.
    dkim: {
      name: `dkim._domainkey.${domain}`,
      type: "TXT",
      value: params.dkimTxtValue ?? "v=DKIM1; k=rsa; p=<generated when the domain is verified>",
    },
    dmarc: { name: `_dmarc.${domain}`, type: "TXT", value: `v=DMARC1; p=reject; rua=mailto:postmaster@${domain}` },
  };
}

export interface RedisConfig {
  host: string;
  port: number;
  password?: string;
}

/** Encode one RESP command. */
function resp(args: string[]): string {
  return `*${args.length}\r\n` + args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("");
}

/**
 * Read-only: HGET DKIM_PUB_KEYS <domain> from mailcow's Redis. Best-effort,
 * as in the backend — any failure (not configured, unreachable, auth) answers
 * null and the DNS view shows the placeholder.
 */
export async function readDkimDnsValue(redis: RedisConfig | null, domain: string): Promise<string | null> {
  if (!redis) return null;
  try {
    const pub = await new Promise<string | null>((resolve, reject) => {
      const socket = net.connect(redis.port, redis.host);
      const timer = setTimeout(() => (socket.destroy(), reject(new Error("redis timeout"))), 3000);
      let buf = "";
      const expected = redis.password ? 2 : 1;
      socket.on("connect", () => {
        if (redis.password) socket.write(resp(["AUTH", redis.password]));
        socket.write(resp(["HGET", "DKIM_PUB_KEYS", domain.trim().toLowerCase()]));
      });
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        // Collect one reply per command; the HGET reply is the last one.
        const replies: Array<string | null> = [];
        let rest = buf;
        while (rest.length) {
          if (rest.startsWith("+") || rest.startsWith("-") || rest.startsWith(":")) {
            const end = rest.indexOf("\r\n");
            if (end === -1) break;
            if (rest.startsWith("-")) return finish(new Error(rest.slice(1, end)));
            replies.push(rest.slice(1, end));
            rest = rest.slice(end + 2);
          } else if (rest.startsWith("$")) {
            const end = rest.indexOf("\r\n");
            if (end === -1) break;
            const len = Number(rest.slice(1, end));
            if (len === -1) {
              replies.push(null);
              rest = rest.slice(end + 2);
              continue;
            }
            if (rest.length < end + 2 + len + 2) break;
            replies.push(rest.slice(end + 2, end + 2 + len));
            rest = rest.slice(end + 2 + len + 2);
          } else {
            return finish(new Error("unexpected redis reply"));
          }
        }
        if (replies.length >= expected) finish(null, replies[expected - 1]);
      });
      socket.on("error", (e) => finish(e));
      function finish(error: Error | null, value: string | null = null) {
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve(value);
      }
    });
    return pub ? `v=DKIM1; k=rsa; p=${pub}` : null;
  } catch {
    return null;
  }
}
