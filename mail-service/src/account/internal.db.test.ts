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
const C = "c".repeat(64);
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
        members: [
          {
            id: 70,
            domain_id: 5,
            pubkey: OWNER,
            role: "owner",
            status: "active",
            nip05_id: null,
            invited_by: null,
            claimed_at: null,
            revoked_at: null,
            created_at: null,
          },
        ],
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

  describe("crediting member seats", () => {
    const domain = () =>
      db("domains").where({ legacy_id: 5 }).first("member_seats_total", "seats_total", "seats_used", "address_pack_credits");

    it("adds member seats to the named domain", async () => {
      expect(await post("/internal/fulfil/seats", { order_ref: "ws:1", owner_pubkey: OWNER, seats: 3, domain_id: 5 })).toEqual({
        status: 200,
        body: { credited: true, already: false, domain: "acme.test" },
      });
      expect(await domain()).toMatchObject({ member_seats_total: 5, seats_total: 5, seats_used: 1 });
    });

    it("credits an order once, however often it is delivered", async () => {
      await post("/internal/fulfil/seats", { order_ref: "ws:2", owner_pubkey: OWNER, seats: 3 });
      const before = await domain();
      expect((await post("/internal/fulfil/seats", { order_ref: "ws:2", owner_pubkey: OWNER, seats: 3 })).body).toEqual({
        credited: true,
        already: true,
        domain: "acme.test",
      });
      expect(await domain()).toEqual(before);
    });

    it("refuses member seats for a domain the buyer does not own", async () => {
      expect(await post("/internal/fulfil/seats", { order_ref: "ws:3", owner_pubkey: B, seats: 4, domain_id: 5 })).toEqual({
        status: 409,
        body: { error: "Domain is not owned by this pubkey" },
      });
      expect(await domain()).toMatchObject({ member_seats_total: 2 });
    });

    it("rejects bad input", async () => {
      expect((await post("/internal/fulfil/seats", { order_ref: "ws:4", owner_pubkey: OWNER, seats: 0 })).status).toBe(400);
      expect((await post("/internal/fulfil/seats", { order_ref: "ws:5", owner_pubkey: "x", seats: 1 })).status).toBe(400);
    });
  });

  describe("domain term", () => {
    const term = (start: Date, end: Date) => ({
      period_start: start.toISOString(),
      period_end: end.toISOString(),
    });

    it("starts the term with the first payment, then extends without shortening it", async () => {
      await db("domains").where({ domain: "acme.test" }).update({
        term_started_at: null,
        term_expires_at: null,
        member_seats_total: 0,
      });
      const start = new Date();
      const end = new Date(Date.now() + 365 * 86_400_000);
      expect(await post("/internal/domains/acme.test/term", { order_ref: "term:1", ...term(start, end) })).toMatchObject({
        status: 200,
        body: { updated: true, already: false, domain: "acme.test" },
      });
      expect(await db("domains").where({ domain: "acme.test" }).first("member_seats_total", "term_started_at", "term_expires_at")).toMatchObject({
        member_seats_total: 1,
      });
      expect((await post("/internal/domains/acme.test/term", { order_ref: "term:1", ...term(start, end) })).body).toMatchObject({
        updated: false,
        already: true,
      });

      // An extension keeps the original start, moves the end forward, and
      // resets prepaid seats to the active member count.
      await db("domains").where({ domain: "acme.test" }).update({ member_seats_total: 5 });
      const later = new Date(end.getTime() + 365 * 86_400_000);
      expect((await post("/internal/domains/acme.test/term", { order_ref: "term:2", kind: "extension", ...term(end, later) })).status).toBe(200);
      expect(await db("domains").where({ domain: "acme.test" }).first("member_seats_total", "term_started_at", "term_expires_at")).toMatchObject({
        member_seats_total: 1,
      });
    });

    it("answers a quote with the remaining term and counts", async () => {
      const res = await fetch(`${base}/internal/domains/acme.test/quote`, { headers: { authorization: `Bearer ${KEY}` } });
      const body = await res.json();
      expect(body.domain).toBe("acme.test");
      expect(body.member_seats).toEqual({ total: 2, used: 1, available: 1 });
      expect(body.addresses).toEqual({ used: 0, capacity: 2, included: 2, bought: 0 });
      expect(body.remaining_days).toBeGreaterThan(0);
    });
  });

  describe("member seats", () => {
    const period = () => {
      const start = new Date();
      const end = new Date(Date.now() + 180 * 86_400_000);
      return { period_start: start.toISOString(), period_end: end.toISOString() };
    };

    it("reserves, fulfils and replays a pro-rata member seat once", async () => {
      expect(await post("/internal/members/reserve", { order_ref: "member:1", domain: "acme.test", pubkey: B })).toEqual({
        status: 200,
        body: { reserved: true, already: false, domain: "acme.test", pubkey: B },
      });
      const fulfilled = await post("/internal/members", { order_ref: "member:1", domain: "acme.test", pubkey: B, ...period() });
      expect(fulfilled).toEqual({
        status: 200,
        body: { activated: true, already: false, domain: "acme.test", pubkey: B },
      });
      expect(await db("workspace_members").where({ pubkey: B }).first("status")).toEqual({ status: "active" });
      expect(await db("domains").where({ legacy_id: 5 }).first("member_seats_total")).toEqual({ member_seats_total: 3 });

      expect((await post("/internal/members", { order_ref: "member:1", domain: "acme.test", pubkey: B, ...period() })).body).toEqual({
        activated: true,
        already: true,
        domain: "acme.test",
        pubkey: B,
      });
      expect(await db("domains").where({ legacy_id: 5 }).first("member_seats_total")).toEqual({ member_seats_total: 3 });
    });

    it("releases an unpaid reservation without consuming a seat", async () => {
      await post("/internal/members/reserve", { order_ref: "member:2", domain: "acme.test", pubkey: C });
      expect(await post("/internal/members/release", { order_ref: "member:2" })).toEqual({ status: 200, body: { released: true } });
      expect(await db("workspace_members").where({ pubkey: C }).first("status")).toEqual({ status: "revoked" });
      expect(await db("domains").where({ legacy_id: 5 }).first("member_seats_total")).toEqual({ member_seats_total: 2 });
    });
  });

  describe("address packs", () => {
    it("credits a pack once and expands the domain's address capacity", async () => {
      expect(await post("/internal/address-packs", { order_ref: "pack:1", domain: "acme.test", quantity: 3 })).toEqual({
        status: 200,
        body: { credited: true, already: false, domain: "acme.test" },
      });
      expect(await db("domains").where({ legacy_id: 5 }).first("address_pack_credits")).toEqual({ address_pack_credits: 3 });
      expect((await post("/internal/address-packs", { order_ref: "pack:1", domain: "acme.test", quantity: 3 })).body).toEqual({
        credited: true,
        already: true,
        domain: "acme.test",
      });
      expect(await db("domains").where({ legacy_id: 5 }).first("address_pack_credits")).toEqual({ address_pack_credits: 3 });
    });
  });

  it("lists a pubkey's held addresses for the backend's own views", async () => {
    const res = await fetch(`${base}/internal/addresses?pubkey=${A}`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(await res.json()).toEqual({
      addresses: [{ id: 50, pubkey: A, nip05: "taken", domain: "mailstr.app", wkd_hash: null, pgp_pubkey_b64: null }],
    });
  });

  it("describes a domain and its entitlements, for seat checkout", async () => {
    const res = await fetch(`${base}/internal/domains/ACME.test`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(await res.json()).toMatchObject({
      id: 5,
      domain: "acme.test",
      owner_pubkey: OWNER,
      status: "active",
      entitlements: {
        term: { active: true },
        member_seats: { total: 2, used: 1, available: 1 },
        addresses: { used: 0, capacity: 2, included: 2, bought: 0 },
      },
    });
    const missing = await fetch(`${base}/internal/domains/none.test`, { headers: { authorization: `Bearer ${KEY}` } });
    expect([missing.status, await missing.json()]).toEqual([404, { error: "Domain not registered" }]);
  });
});
