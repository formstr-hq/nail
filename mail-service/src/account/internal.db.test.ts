import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { Config } from "../config.js";
import { createDb } from "../db.js";
import { applyImport } from "../import/apply.js";
import { planImport } from "../import/plan.js";
import { migrationSource } from "../migrate.js";
import { NATIVE_ID_START } from "./ids.js";

/**
 * The payment handoff (backend → mail service) against a real Postgres. The
 * backend delivers from an outbox and retries, so every call must be safe to
 * repeat; names must never be sold twice.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const A = "a".repeat(64);
const B = "b".repeat(64);
const OWNER = "0".repeat(64);
const KEY = "internal-test-key";

let db: Knex;
let server: Server;
let base: string;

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
  internalKey: KEY,
};

async function post(path: string, body: unknown, key = KEY) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const available = async (address: string) =>
  ((await (await fetch(`${base}/api/domains/check?address=${address}`)).json()) as { available: boolean }).available;
const resolves = async (address: string) =>
  ((await (await fetch(`${base}/api/nip-05/resolve?address=${address}`)).json()) as { pubkey?: string }).pubkey ?? null;

suite("payment handoff (real Postgres)", () => {
  beforeAll(async () => {
    db = createDb(url!);
    server = createApp(db, config, { storage: null }).listen(0);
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
        domains: [{ id: 5, domain: "acme.test", owner_pubkey: OWNER, status: "active", dns_token: null, verified_at: null, created_at: null, seats_total: 2, seats_used: 1 }],
        nip05: [{ id: 50, pubkey: A, nip05: "taken", domain: "mailstr.app" }],
        links: [],
      }),
    );
  });

  it("refuses without the internal key", async () => {
    expect((await post("/internal/fulfil/name", {}, "wrong")).status).toBe(401);
    const res = await fetch(`${base}/internal/addresses?pubkey=${A}`);
    expect(res.status).toBe(401);
  });

  describe("reservations", () => {
    it("holds a name for its order only; the public check sees it as taken", async () => {
      expect(await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "Fresh" })).toEqual({
        status: 200,
        body: { reserved: true, address: "fresh@mailstr.app" },
      });
      expect(await available("fresh@mailstr.app")).toBe(false);
      // The same order again just extends it; another order is refused.
      expect((await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" })).status).toBe(200);
      expect(await post("/internal/names/reserve", { order_ref: "mail:2", pubkey: A, local_part: "fresh" })).toEqual({
        status: 409,
        body: { error: "This address is already taken." },
      });
      expect((await post("/internal/names/reserve", { order_ref: "mail:3", pubkey: B, local_part: "taken" })).status).toBe(409);
    });

    it("never lapses on its own: only a release lets the name go", async () => {
      await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      // However long the payment takes, the name stays with the order.
      await db("name_reservations").update({ created_at: db.raw("now() - interval '30 days'") });
      expect(await available("fresh@mailstr.app")).toBe(false);
      expect(await post("/internal/names/release", { order_ref: "mail:1" })).toEqual({ status: 200, body: { released: true } });
      expect(await available("fresh@mailstr.app")).toBe(true);
      // Releasing again, or an unknown order, is harmless.
      expect((await post("/internal/names/release", { order_ref: "mail:1" })).body).toEqual({ released: false });
      expect((await post("/internal/names/release", { order_ref: "nope" })).body).toEqual({ released: false });
    });

    it("does not let an order switch names", async () => {
      await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      expect((await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "other" })).status).toBe(409);
    });

    it("holds a released order's name again while it is still free, and not once it is gone", async () => {
      await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      await post("/internal/names/release", { order_ref: "mail:1" });
      expect((await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" })).status).toBe(200);
      expect(await available("fresh@mailstr.app")).toBe(false);

      await post("/internal/names/release", { order_ref: "mail:1" });
      await post("/internal/names/reserve", { order_ref: "mail:2", pubkey: A, local_part: "fresh" });
      expect((await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" })).status).toBe(409);
    });

    it("answers a fulfilled order's repeat hold without refusing", async () => {
      await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      await post("/internal/fulfil/name", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      expect((await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" })).status).toBe(200);
    });

    it("guarantees the paid order its name: fulfilment after a long wait still succeeds", async () => {
      await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      // Someone else tries to buy it meanwhile: refused at reservation and at fulfilment.
      expect((await post("/internal/names/reserve", { order_ref: "mail:2", pubkey: A, local_part: "fresh" })).status).toBe(409);
      expect((await post("/internal/fulfil/name", { order_ref: "mail:2", pubkey: A, local_part: "fresh" })).status).toBe(409);
      const paid = await post("/internal/fulfil/name", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      expect(paid).toMatchObject({ status: 200, body: { status: "created", address: "fresh@mailstr.app" } });
      // Once fulfilled, a stray release does not undo it.
      expect((await post("/internal/names/release", { order_ref: "mail:1" })).body).toEqual({ released: false });
      expect(await resolves("fresh@mailstr.app")).toBe(B);
    });
  });

  describe("fulfilling a name", () => {
    it("creates it with a native id, consumes the reservation, and answers a replay the same", async () => {
      await post("/internal/names/reserve", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      const first = await post("/internal/fulfil/name", { order_ref: "mail:1", pubkey: B, local_part: "Fresh" });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ status: "created", address: "fresh@mailstr.app" });
      expect(first.body.nip05_id).toBeGreaterThanOrEqual(NATIVE_ID_START);
      expect(await resolves("fresh@mailstr.app")).toBe(B);
      expect(await db("name_reservations").where({ order_ref: "mail:1" }).first("consumed_at")).not.toEqual({ consumed_at: null });

      // A replay answers with what the first delivery did, so a caller that lost
      // the first answer still learns the name was created (and welcomes).
      const replay = await post("/internal/fulfil/name", { order_ref: "mail:1", pubkey: B, local_part: "fresh" });
      expect(replay.body).toEqual({ status: "created", nip05_id: first.body.nip05_id, address: "fresh@mailstr.app" });
      expect(await db("addresses").where({ local_part: "fresh" }).count("* as n").first()).toEqual({ n: "1" });
    });

    it("refuses a name someone else holds or has reserved; accepts the holder's own", async () => {
      expect(await post("/internal/fulfil/name", { order_ref: "mail:9", pubkey: B, local_part: "taken" })).toEqual({
        status: 409,
        body: { error: "address taken@mailstr.app is already taken" },
      });
      // The holder buying their own name again (an old flow): provisioned, with the backend id.
      expect(await post("/internal/fulfil/name", { order_ref: "mail:10", pubkey: A, local_part: "taken" })).toEqual({
        status: 200,
        body: { status: "already", nip05_id: 50, address: "taken@mailstr.app" },
      });
      await post("/internal/names/reserve", { order_ref: "mail:11", pubkey: A, local_part: "held" });
      expect((await post("/internal/fulfil/name", { order_ref: "mail:12", pubkey: B, local_part: "held" })).status).toBe(409);
    });

    it("never sells a name twice when two orders race for it", async () => {
      // A competing fulfilment holds the name (and its lock) uncommitted while
      // this one arrives. With the lock, this one waits, then sees the name
      // taken: a clean 409. Without it, it would collide on the live-name
      // index: a 500 the backend's outbox would retry forever. (Firing two
      // requests at once does not show this — they happen to run in turn.)
      const competitor = await db.transaction();
      await competitor.raw("select pg_advisory_xact_lock(hashtext(?))", ["reserve:contested@mailstr.app"]);
      const [addr] = await competitor("addresses").insert({ local_part: "contested", domain: "mailstr.app" }).returning("id");
      await competitor("address_holders").insert({ address_id: addr.id, pubkey: A });

      let settled = false;
      const contender = post("/internal/fulfil/name", { order_ref: "race:2", pubkey: B, local_part: "contested" }).finally(
        () => (settled = true),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      await competitor.commit();

      expect((await contender).status).toBe(409);
      expect(await db("addresses").where({ local_part: "contested", status: "active" }).count("* as n").first()).toEqual({ n: "1" });
      expect(await resolves("contested@mailstr.app")).toBe(A);
    });

    it("refuses to bind an npub name to another key", async () => {
      const res = await post("/internal/fulfil/name", {
        order_ref: "mail:20",
        pubkey: B,
        local_part: "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      });
      expect(res.status).toBe(422);
    });
  });

  describe("crediting seats", () => {
    const pool = () => db("seat_pools").where({ owner_pubkey: OWNER }).first("seats_total", "seats_used");

    it("seeds the pool from the domain counters, then adds, and mirrors on the owned domain", async () => {
      await db("seat_pools").where({ owner_pubkey: OWNER }).del();
      expect(await post("/internal/fulfil/seats", { order_ref: "ws:1", owner_pubkey: OWNER, seats: 3, domain_id: 5 })).toEqual({
        status: 200,
        body: { credited: true, already: false },
      });
      expect(await pool()).toEqual({ seats_total: 5, seats_used: 1 });
      expect(await db("domains").where({ legacy_id: 5 }).first("seats_total")).toEqual({ seats_total: 5 });
    });

    it("credits an order once, however often it is delivered", async () => {
      await post("/internal/fulfil/seats", { order_ref: "ws:2", owner_pubkey: OWNER, seats: 3 });
      const before = await pool();
      expect((await post("/internal/fulfil/seats", { order_ref: "ws:2", owner_pubkey: OWNER, seats: 3 })).body).toEqual({ credited: true, already: true });
      expect(await pool()).toEqual(before);
    });

    it("does not mirror on a domain the buyer no longer owns", async () => {
      await post("/internal/fulfil/seats", { order_ref: "ws:3", owner_pubkey: B, seats: 4, domain_id: 5 });
      expect(await db("seat_pools").where({ owner_pubkey: B }).first("seats_total")).toEqual({ seats_total: 4 });
      expect(await db("domains").where({ legacy_id: 5 }).first("seats_total")).toEqual({ seats_total: 2 });
    });

    it("rejects bad input", async () => {
      expect((await post("/internal/fulfil/seats", { order_ref: "ws:4", owner_pubkey: OWNER, seats: 0 })).status).toBe(400);
      expect((await post("/internal/fulfil/seats", { order_ref: "ws:5", owner_pubkey: "x", seats: 1 })).status).toBe(400);
    });
  });

  it("lists a pubkey's held addresses for the backend's own views", async () => {
    const res = await fetch(`${base}/internal/addresses?pubkey=${A}`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(await res.json()).toEqual({
      addresses: [{ id: 50, pubkey: A, nip05: "taken", domain: "mailstr.app", wkd_hash: null, pgp_pubkey_b64: null }],
    });
  });

  it("describes a domain and its owner's pool, for seat checkout", async () => {
    const res = await fetch(`${base}/internal/domains/ACME.test`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(await res.json()).toEqual({
      id: 5,
      domain: "acme.test",
      owner_pubkey: OWNER,
      status: "active",
      pool: { total: 2, used: 1, available: 1 },
    });
    const missing = await fetch(`${base}/internal/domains/none.test`, { headers: { authorization: `Bearer ${KEY}` } });
    expect([missing.status, await missing.json()]).toEqual([404, { error: "Domain not registered" }]);
  });

  it("lists every domain for the backend's analytics, imported and native, behind the key", async () => {
    await db("domains").insert({ domain: "native.test", owner_pubkey: B, status: "pending" });

    expect((await fetch(`${base}/internal/domains`)).status).toBe(401);
    const res = await fetch(`${base}/internal/domains`, { headers: { authorization: `Bearer ${KEY}` } });
    const body = (await res.json()) as { domains: Array<Record<string, unknown>> };
    expect(body.domains).toEqual([
      { id: 5, domain: "acme.test", owner_pubkey: OWNER, status: "active", seats_total: 2, created_at: expect.any(String) },
      {
        id: expect.any(Number),
        domain: "native.test",
        owner_pubkey: B,
        status: "pending",
        seats_total: 0,
        created_at: expect.any(String),
      },
    ]);
    expect(body.domains[1].id as number).toBeGreaterThanOrEqual(NATIVE_ID_START);
  });
});
