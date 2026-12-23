import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import net from "node:net";
import type { Knex } from "knex";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { Config } from "../config.js";
import { createDb } from "../db.js";
import { applyImport } from "../import/apply.js";
import { planImport } from "../import/plan.js";
import { migrationSource } from "../migrate.js";
import type { TxtResolver } from "./verify.js";

/**
 * Domain verification and onboarding against a real Postgres and a real Redis
 * (the DKIM keys are what makes outbound mail signed, so they are tested for
 * real). TEST_DATABASE_URL as elsewhere; TEST_REDIS_HOST / TEST_REDIS_PORT /
 * TEST_REDIS_PASSWORD for a throwaway Redis — without them the Redis cases run
 * with DKIM "unavailable", as on a host without Redis.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;
const redis = process.env.TEST_REDIS_HOST
  ? { host: process.env.TEST_REDIS_HOST, port: Number(process.env.TEST_REDIS_PORT ?? 6379), password: process.env.TEST_REDIS_PASSWORD }
  : null;

const owner = (() => {
  const sk = generateSecretKey();
  return { sk, pk: getPublicKey(sk) };
})();
const BRIDGE = "b".repeat(64);
const TOKEN = "mailstr-verify-0123";

let db: Knex;
let server: Server;
let base: string;
let txt: TxtResolver;

const config: Config = {
  port: 0,
  databaseUrl: url ?? "",
  platformDomains: ["mailstr.app"],
  adminPubkey: "",
  directoryKey: "",
  authHosts: [],
  mailHost: "mails.test",
  storage: null,
  verifyDnsServers: [],
  bridgeSendUrl: "",
  bridgeSendKey: "",
  mailApiBaseUrl: "",
  discoveryRelays: [],
  internalKey: "",
};

/** One raw Redis command, for checking what onboarding wrote. */
function redisCmd(args: string[]): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const s = net.connect(redis!.port, redis!.host);
    const enc = (a: string[]) => `*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join("");
    let buf = "";
    s.on("connect", () => s.write((redis!.password ? enc(["AUTH", redis!.password]) : "") + enc(args)));
    s.on("data", (d) => {
      buf += d.toString();
      const replies = buf.split("\r\n");
      const last = redis!.password ? buf.replace(/^\+OK\r\n/, "") : buf;
      if (last.startsWith("$-1")) return s.destroy(), resolve(null);
      const m = /^\$(\d+)\r\n/.exec(last);
      if (m && last.length >= m[0].length + Number(m[1])) return s.destroy(), resolve(last.slice(m[0].length, m[0].length + Number(m[1])));
      if (last.startsWith(":") || last.startsWith("+")) return s.destroy(), resolve(replies[redis!.password ? 1 : 0]);
    });
    s.on("error", reject);
  });
}

function auth(method: string, path: string) {
  const event = finalizeEvent(
    { kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [["u", `${base}${path}`], ["method", method]], content: "" },
    owner.sk,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
}

async function verify(domain = "acme.test", who = owner) {
  const path = `/api/domains/${domain}/verify`;
  const res = await fetch(base + path, { method: "POST", headers: { authorization: who === owner ? auth("POST", path) : "x" } });
  return { status: res.status, body: (await res.json()) as any };
}

suite("domain verification and onboarding (real Postgres + Redis)", () => {
  beforeAll(async () => {
    if (redis) {
      process.env.MAILCOW_REDIS_HOST = redis.host;
      process.env.MAILCOW_REDIS_PORT = String(redis.port);
      process.env.MAILCOW_REDIS_PASSWORD = redis.password ?? "";
    } else {
      delete process.env.MAILCOW_REDIS_HOST;
    }
    db = createDb(url!);
    server = createApp(db, config, { storage: null, resolveTxt: (name) => txt(name) }).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await db?.destroy();
  });

  beforeEach(async () => {
    await db.migrate.rollback({ migrationSource }, true);
    await db.migrate.latest({ migrationSource });
    await applyImport(
      db,
      planImport({
        domains: [{ id: 5, domain: "acme.test", owner_pubkey: owner.pk, status: "pending", dns_token: TOKEN, verified_at: null, created_at: null }],
        nip05: [{ id: 1, pubkey: BRIDGE, nip05: "_smtp", domain: "mailstr.app" }],
        links: [],
        members: [{ id: 70, domain_id: 5, pubkey: owner.pk, role: "owner", status: "active", nip05_id: null, invited_by: null, claimed_at: null, revoked_at: null, created_at: null }],
      }),
    );
    if (redis) {
      for (const h of ["DKIM_SELECTORS", "DKIM_PUB_KEYS"]) await redisCmd(["HDEL", h, "acme.test"]);
      await redisCmd(["HDEL", "DKIM_PRIV_KEYS", "dkim.acme.test"]);
    }
  });

  it("answers not-found (400) while the TXT record is missing", async () => {
    txt = async () => {
      throw Object.assign(new Error("nope"), { code: "ENOTFOUND" });
    };
    expect(await verify()).toEqual({ status: 400, body: { status: "not-found", expected: TOKEN } });
  });

  it("answers no-token (400) with what it found", async () => {
    txt = async () => [["something-else"]];
    expect(await verify()).toEqual({ status: 400, body: { status: "no-token", expected: TOKEN, found: ["something-else"] } });
  });

  it("answers error (503, retryable) when the resolver fails", async () => {
    txt = async () => {
      throw Object.assign(new Error("queryTxt ESERVFAIL"), { code: "ESERVFAIL" });
    };
    expect(await verify()).toEqual({ status: 503, body: { status: "error", message: "queryTxt ESERVFAIL" } });
  });

  it("verifies a chunked record, activates the domain and onboards it", async () => {
    txt = async (name) => {
      expect(name).toBe("_mailstr-verify.acme.test");
      return [["mailstr-verify-", "0123"]];
    };
    const { status, body } = await verify();
    expect(status).toBe(200);
    expect(body.status).toBe("verified");
    expect(body.onboarding.bridgeIdentity).toBe("created");

    const row = await db("domains").where({ domain: "acme.test" }).first("status", "verified_at");
    expect(row.status).toBe("active");
    expect(row.verified_at).not.toBeNull();
    // The bridge identity now resolves, and the bridge routes the domain.
    expect(await (await fetch(`${base}/api/nip-05/resolve?address=_smtp@acme.test`)).json()).toEqual({
      pubkey: BRIDGE,
      pubkeys: [BRIDGE],
      address: "_smtp@acme.test",
    });
    expect(await (await fetch(`${base}/api/domains/managed`)).json()).toEqual({ domains: ["acme.test"] });

    if (redis) {
      expect(body.onboarding.dkim).toBe("created");
      expect(body.onboarding.dkimTxtValue).toMatch(/^v=DKIM1; k=rsa; p=[A-Za-z0-9+/=]+$/);
      expect(body.onboarding.problems).toEqual([]);
      // What rspamd reads: selector, public key, and the private key under <selector>.<domain>.
      expect(await redisCmd(["HGET", "DKIM_SELECTORS", "acme.test"])).toBe("dkim");
      expect(`v=DKIM1; k=rsa; p=${await redisCmd(["HGET", "DKIM_PUB_KEYS", "acme.test"])}`).toBe(body.onboarding.dkimTxtValue);
      expect(await redisCmd(["HGET", "DKIM_PRIV_KEYS", "dkim.acme.test"])).toMatch(/^-----BEGIN PRIVATE KEY-----/);
      // The DNS view now shows the real key instead of the placeholder.
      const path = "/api/domains/acme.test/dns";
      const dns = (await (await fetch(base + path, { headers: { authorization: auth("GET", path) } })).json()) as any;
      expect(dns.dns.dkim.value).toBe(body.onboarding.dkimTxtValue);
    } else {
      expect(body.onboarding.dkim).toBe("unavailable");
    }
  });

  it("re-verifying an active domain keeps the same identity and key", async () => {
    txt = async () => [[TOKEN]];
    const first = (await verify()).body;
    txt = async () => {
      throw new Error("must not be asked: the domain is already active");
    };
    const second = await verify();
    expect(second.status).toBe(200);
    expect(second.body.onboarding.bridgeIdentity).toBe("exists");
    if (redis) {
      expect(second.body.onboarding.dkim).toBe("exists");
      expect(second.body.onboarding.dkimTxtValue).toBe(first.onboarding.dkimTxtValue);
    }
  });

  it("reports a missing platform bridge identity as a problem, still activating", async () => {
    await db("addresses").where({ local_part: "_smtp", domain: "mailstr.app" }).update({ status: "revoked" });
    txt = async () => [[TOKEN]];
    const { status, body } = await verify();
    expect(status).toBe(200);
    expect(body.onboarding.bridgeIdentity).toBe("failed");
    expect(body.onboarding.problems).toContain("no _smtp record for mailstr.app to copy");
  });

  it("refuses anyone but the owner", async () => {
    txt = async () => [[TOKEN]];
    const other = generateSecretKey();
    const path = "/api/domains/acme.test/verify";
    const event = finalizeEvent(
      { kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [["u", `${base}${path}`], ["method", "POST"]], content: "" },
      other,
    );
    const res = await fetch(base + path, { method: "POST", headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}` } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Not your domain" });
  });
});
