import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Knex } from "knex";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import { createDb } from "./db.js";
import { migrationSource } from "./migrate.js";

/**
 * The read endpoints against a real Postgres. Set TEST_DATABASE_URL to a
 * disposable database (its name must end in `_test`; the suite drops and
 * re-creates the schema):
 *
 *   docker run -d --rm --name mailsvc-pg -e POSTGRES_PASSWORD=x -e POSTGRES_DB=mailsvc_test \
 *     -p 127.0.0.1:55436:5432 postgres:17-alpine
 *   TEST_DATABASE_URL=postgresql://postgres:x@127.0.0.1:55436/mailsvc_test pnpm test
 *
 * Without it the suite is skipped.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const ADMIN = "f".repeat(64);

let db: Knex;
let server: Server;
let base: string;
const config: Config = {
  port: 0,
  databaseUrl: url ?? "",
  platformDomains: ["mailstr.app"],
  adminPubkey: ADMIN,
  directoryKey: "",
  authHosts: [],
  mailHost: "mail.example.com",
  storage: null,
  verifyDnsServers: [],
  bridgeSendUrl: "",
  bridgeSendKey: "",
  mailApiBaseUrl: "",
  discoveryRelays: [],
  internalKey: "",
};

async function address(localPart: string, domain: string, pubkey: string, state: "live" | "revoked" | "no-holder" = "live") {
  const domainRow = await db("domains").where({ domain }).first("id");
  const [row] = await db("addresses")
    .insert({ local_part: localPart, domain, domain_id: domainRow?.id ?? null, status: state === "revoked" ? "revoked" : "active" })
    .returning("id");
  await db("address_holders").insert({
    address_id: row.id,
    pubkey,
    status: state === "live" ? "active" : "revoked",
    is_public: state === "live",
  });
}

async function get(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { headers });
  return { status: res.status, body: await res.json() };
}

suite("read endpoints (real Postgres)", () => {
  beforeAll(async () => {
    db = createDb(url!);
    await db.migrate.rollback({ migrationSource }, true);
    await db.migrate.latest({ migrationSource });
    await db("domains").insert([
      {
        domain: "acme.test",
        owner_pubkey: A,
        status: "active",
        term_started_at: new Date(),
        term_expires_at: new Date(Date.now() + 365 * 86_400_000),
        member_seats_total: 3,
      },
      {
        domain: "old.test",
        owner_pubkey: A,
        status: "suspended",
        term_started_at: new Date(),
        term_expires_at: new Date(Date.now() + 365 * 86_400_000),
      },
      { domain: "new.test", owner_pubkey: A, status: "pending" },
    ]);
    await address("alice", "mailstr.app", A);
    await address("shared", "mailstr.app", A);
    await address("shared", "acme.test", B);
    await address("m1", "acme.test", B);
    await address("gone", "acme.test", B, "revoked");
    await address("orphan", "acme.test", B, "no-holder");
    await address("x", "old.test", A);
    server = createApp(db, config).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await db?.destroy();
  });

  // Until an import has succeeded the tables are empty; answering "not found"
  // would make the bridge bounce every message, so everything answers 503.
  describe("before the directory has been loaded", () => {
    it("answers 503 to every lookup, and /health is unhealthy", async () => {
      const host = { "x-forwarded-host": "mailstr.app" };
      for (const path of [
        "/.well-known/nostr.json?name=alice",
        "/api/nip-05?name=alice",
        "/api/nip-05/resolve?address=alice@mailstr.app",
        "/api/domains/resolve?address=alice@mailstr.app",
        "/api/domains/managed",
      ]) {
        expect(await get(path, host)).toEqual({ status: 503, body: { error: "Directory not loaded yet" } });
      }
      expect(await get("/health")).toEqual({ status: 503, body: { ok: false, ready: false } });
    });

    it("stays unloaded after a failed import", async () => {
      await db("import_runs").insert({ status: "failed", error: "boom" });
      expect((await get("/api/nip-05/resolve?address=alice@mailstr.app")).status).toBe(503);
    });

    it("serves once an import has succeeded", async () => {
      await db("import_runs").insert({ status: "ok" });
      expect(await get("/health")).toEqual({ status: 200, body: { ok: true, ready: true } });
      expect((await get("/api/nip-05/resolve?address=alice@mailstr.app")).status).toBe(200);
    });
  });

  describe("well-known", () => {
    const host = { "x-forwarded-host": "mailstr.app" };

    it("answers a held name", async () => {
      expect(await get("/.well-known/nostr.json?name=alice", host)).toEqual({ status: 200, body: { names: { alice: A } } });
    });

    it("matches case-insensitively and answers under the name as asked", async () => {
      expect((await get("/.well-known/nostr.json?name=Alice", host)).body).toEqual({ names: { Alice: A } });
      expect((await get("/.well-known/nostr.json?name=alice", { "x-forwarded-host": "MailStr.App" })).body).toEqual({
        names: { alice: A },
      });
    });

    it("uses the first forwarded host", async () => {
      expect((await get("/.well-known/nostr.json?name=m1", { "x-forwarded-host": "acme.test, mailstr.app" })).body).toEqual({
        names: { m1: B },
      });
    });

    it("does not answer for a revoked address or one with no live holder", async () => {
      const wk = (name: string) => get(`/.well-known/nostr.json?name=${name}`, { "x-forwarded-host": "acme.test" });
      expect((await wk("gone")).body).toEqual({ names: {} });
      expect((await wk("orphan")).body).toEqual({ names: {} });
    });

    it("answers an unclaimed reserved name with the operator key", async () => {
      expect((await get("/.well-known/nostr.json?name=support", host)).body).toEqual({ names: { support: ADMIN } });
    });

    it("without a forwarded host, answers with the oldest match on any domain", async () => {
      expect((await get("/.well-known/nostr.json?name=shared")).body).toEqual({ names: { shared: A } });
    });

    it("rejects a missing or repeated name with 400", async () => {
      expect((await get("/.well-known/nostr.json", host)).status).toBe(400);
      expect((await get("/.well-known/nostr.json?name=a&name=b", host)).status).toBe(400);
    });

    it("is also served at /api/nip-05, the path nginx proxies to", async () => {
      expect((await get("/api/nip-05?name=alice", host)).body).toEqual({ names: { alice: A } });
    });
  });

  describe("resolve", () => {
    it("resolves a held address", async () => {
      expect(await get("/api/nip-05/resolve?address=m1@acme.test")).toEqual({
        status: 200,
        body: { pubkey: B, pubkeys: [B], address: "m1@acme.test" },
      });
    });

    it("ignores case and surrounding space", async () => {
      expect((await get(`/api/nip-05/resolve?address=${encodeURIComponent("  M1@ACME.test ")}`)).body).toEqual({
        pubkey: B,
        pubkeys: [B],
        address: "m1@acme.test",
      });
    });

    it("404s a revoked address, one with no live holder, and an unknown one", async () => {
      for (const a of ["gone@acme.test", "orphan@acme.test", "nobody@acme.test"]) {
        expect(await get(`/api/nip-05/resolve?address=${a}`)).toEqual({ status: 404, body: { error: "Address not found" } });
      }
    });

    it("rejects a missing, @-less or repeated address with 400", async () => {
      for (const q of ["", "?address=bob", "?address=a@b&address=c@d"]) {
        expect((await get(`/api/nip-05/resolve${q}`)).status).toBe(400);
      }
    });

    it("is also served at /api/domains/resolve", async () => {
      expect((await get("/api/domains/resolve?address=m1@acme.test")).body).toEqual({
        pubkey: B,
        pubkeys: [B],
        address: "m1@acme.test",
      });
    });
  });

  describe("domain directory", () => {
    it("lists only active domains", async () => {
      expect(await get("/api/domains/managed")).toEqual({ status: 200, body: { domains: ["acme.test"] } });
    });

    it("requires the bearer key when one is configured", async () => {
      const keyed = createApp(db, { ...config, directoryKey: "k" }).listen(0);
      const keyedBase = `http://127.0.0.1:${(keyed.address() as AddressInfo).port}`;
      try {
        expect((await fetch(`${keyedBase}/api/domains/managed`)).status).toBe(401);
        const ok = await fetch(`${keyedBase}/api/domains/managed`, { headers: { authorization: "Bearer k" } });
        expect(ok.status).toBe(200);
      } finally {
        keyed.close();
      }
    });
  });

  describe("schema guarantees", () => {
    it("allows several live holders, one per npub, with one public holder", async () => {
      const { id } = await db("addresses").where({ local_part: "alice", domain: "mailstr.app" }).first("id");
      await expect(
        db("address_holders").insert({ address_id: id, pubkey: B, status: "active" }),
      ).resolves.toBeDefined();
      await expect(
        db("address_holders").insert({ address_id: id, pubkey: B, status: "active" }),
      ).rejects.toThrow(/address_holders_live_holder/);
      await expect(
        db("address_holders").insert({ address_id: id, pubkey: C, status: "active", is_public: true }),
      ).rejects.toThrow(/address_holders_one_public/);
    });

    it("resolves every holder and puts the public one first", async () => {
      const { id } = await db("addresses").where({ local_part: "m1", domain: "acme.test" }).first("id");
      await db("address_holders").insert({ address_id: id, pubkey: A, status: "active" });
      expect((await get("/api/nip-05/resolve?address=m1@acme.test")).body).toEqual({
        pubkey: B,
        pubkeys: [B, A],
        address: "m1@acme.test",
      });
    });

    it("allows only one live address per name, but a revoked name can be reused", async () => {
      await expect(db("addresses").insert({ local_part: "m1", domain: "acme.test" })).rejects.toThrow(/addresses_live_name/);
      await expect(db("addresses").insert({ local_part: "gone", domain: "acme.test" })).resolves.toBeDefined();
    });

    it("refuses names that are not lowercase", async () => {
      await expect(db("addresses").insert({ local_part: "Carol", domain: "mailstr.app" })).rejects.toThrow(/addresses_lower/);
    });

    it("refuses a holder pubkey that is not 64 lowercase hex", async () => {
      const { id } = await db("addresses").where({ local_part: "x", domain: "old.test" }).first("id");
      await db("address_holders").where({ address_id: id }).update({ status: "revoked" });
      await expect(db("address_holders").insert({ address_id: id, pubkey: "npub1xyz" })).rejects.toThrow(/address_holders_pubkey_hex/);
    });
  });
});
