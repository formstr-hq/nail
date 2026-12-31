import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHash } from "node:crypto";
import knexFactory, { type Knex } from "knex";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NATIVE_ID_START } from "../account/ids.js";
import { createApp } from "../app.js";
import type { Config } from "../config.js";
import { createDb } from "../db.js";
import { migrationSource } from "../migrate.js";
import { applyImport } from "./apply.js";
import { exportToLegacy } from "./export.js";
import { planImport } from "./plan.js";
import { readLegacySnapshot } from "./snapshot.js";

/**
 * The rollback round trip on a real Postgres: backend tables (with the
 * backend's own constraints) → import → changes through the mail service's
 * API → export back → the backend answers every name as the mail service did
 * → re-import into a fresh service gives the same directory.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const key = () => {
  const sk = generateSecretKey();
  return { sk, pk: getPublicKey(sk) };
};
const owner = key();
const member = key();
const newcomer = key();
const SOLO = "5".repeat(64);
const CAROL = "c".repeat(64);
const INTERNAL = "internal-key";

let service: Knex;
let legacy: Knex;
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
  internalKey: INTERNAL,
};

async function signed(who: { sk: Uint8Array }, method: string, path: string, body?: unknown) {
  const tags = [["u", base + path], ["method", method]];
  if (body !== undefined) tags.push(["payload", createHash("sha256").update(JSON.stringify(body)).digest("hex")]);
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, who.sk);
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function internal(path: string, body: unknown) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { authorization: `Bearer ${INTERNAL}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.status;
}

/** The backend's own answer for a name: held = no links, or a held link (its whereHeld rule). */
async function backendResolves(localPart: string, domain: string): Promise<string | null> {
  const row = await legacy("nip05 as n")
    .whereRaw("lower(n.nip05) = ? and lower(n.domain) = ?", [localPart, domain])
    .where((q) =>
      q
        .whereNotExists(legacy("domain_member_addresses as dma").whereRaw("dma.nip05_id = n.id").select(legacy.raw("1")))
        .orWhereExists(
          legacy("domain_member_addresses as dma")
            .join("domain_members as dm", "dm.id", "dma.member_id")
            .whereRaw("dma.nip05_id = n.id")
            .whereNot("dma.status", "revoked")
            .whereNot("dm.status", "revoked")
            .select(legacy.raw("1")),
        ),
    )
    .first("n.pubkey");
  return row?.pubkey ?? null;
}

async function serviceResolves(db: Knex, localPart: string, domain: string): Promise<string | null> {
  const row = await db("addresses as a")
    .join("address_holders as h", function () {
      this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
    })
    .where({ "a.local_part": localPart, "a.domain": domain, "a.status": "active" })
    .first("h.pubkey");
  return row?.pubkey ?? null;
}

/** The backend's tables, with the backend's own keys and cascades. */
async function createBackendTables(k: Knex) {
  await k.raw("drop schema if exists legacy cascade");
  await k.raw("create schema legacy");
  await k.schema.createTable("domains", (t) => {
    t.increments("id");
    t.string("domain").notNullable().unique();
    t.string("owner_pubkey").notNullable();
    t.string("status").notNullable().defaultTo("active");
    t.string("dns_token");
    t.timestamp("verified_at");
    t.integer("seats_total").notNullable().defaultTo(0);
    t.integer("seats_used").notNullable().defaultTo(0);
    t.timestamp("created_at").defaultTo(k.fn.now());
    t.timestamp("updated_at").defaultTo(k.fn.now());
  });
  await k.schema.createTable("nip05", (t) => {
    t.increments("id");
    t.string("pubkey").notNullable();
    t.string("nip05").notNullable();
    t.string("domain");
    t.string("wkd_hash");
    t.text("pgp_pubkey_b64");
    t.unique(["nip05", "domain"]);
  });
  await k.schema.createTable("domain_members", (t) => {
    t.increments("id");
    t.integer("domain_id").notNullable().references("id").inTable("domains").onDelete("CASCADE");
    t.string("pubkey").notNullable();
    t.string("role").notNullable().defaultTo("member");
    t.string("status").notNullable().defaultTo("invited");
    t.integer("nip05_id").references("id").inTable("nip05").onDelete("SET NULL");
    t.string("invited_by");
    t.timestamp("claimed_at");
    t.timestamp("revoked_at");
    t.timestamp("created_at").defaultTo(k.fn.now());
    t.timestamp("updated_at").defaultTo(k.fn.now());
    t.unique(["domain_id", "pubkey"]);
  });
  await k.schema.createTable("domain_member_addresses", (t) => {
    t.increments("id");
    t.integer("member_id").notNullable().references("id").inTable("domain_members").onDelete("CASCADE");
    t.integer("nip05_id").notNullable().references("id").inTable("nip05").onDelete("CASCADE");
    t.string("status").notNullable().defaultTo("active");
    t.timestamp("claimed_at");
    t.timestamp("revoked_at");
    t.timestamp("created_at").defaultTo(k.fn.now());
    t.timestamp("updated_at").defaultTo(k.fn.now());
    t.unique(["member_id", "nip05_id"]);
    t.unique(["nip05_id"]);
  });
  await k.schema.createTable("workspace_seat_pools", (t) => {
    t.string("owner_pubkey").primary();
    t.integer("seats_total").notNullable().defaultTo(0);
    t.integer("seats_used").notNullable().defaultTo(0);
  });
  await k.schema.createTable("workspace_orders", (t) => {
    t.increments("id");
    t.integer("domain_id");
    t.integer("seats");
    t.string("status");
    t.string("owner_pubkey");
  });
  await k.schema.createTable("invoices", (t) => {
    t.increments("id");
    t.string("product");
    t.string("pubkey");
    t.integer("product_id");
  });
  await k.schema.createTable("users", (t) => {
    t.increments("id");
    t.string("pubkey");
    t.string("role");
  });
}

suite("rollback export (real Postgres)", () => {
  beforeAll(async () => {
    service = createDb(url!);
    legacy = knexFactory({ client: "pg", connection: url!, searchPath: ["legacy"] });
    server = createApp(service, config, { storage: null }).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await service?.destroy();
    await legacy?.destroy();
  });

  beforeEach(async () => {
    await service.migrate.rollback({ migrationSource }, true);
    await service.migrate.latest({ migrationSource });
    await createBackendTables(legacy);
    await legacy("domains").insert([
      { id: 5, domain: "acme.test", owner_pubkey: owner.pk, status: "active", seats_total: 5, seats_used: 2 },
      { id: 6, domain: "pend.test", owner_pubkey: owner.pk, status: "pending", dns_token: "t" },
    ]);
    await legacy("nip05").insert([
      { id: 50, pubkey: owner.pk, nip05: "owner", domain: "acme.test" },
      { id: 51, pubkey: member.pk, nip05: "m1", domain: "acme.test" },
      { id: 52, pubkey: SOLO, nip05: "solo", domain: "mailstr.app" },
      { id: 53, pubkey: CAROL, nip05: "Carol", domain: "mailstr.app" },
    ]);
    await legacy("domain_members").insert([
      { id: 70, domain_id: 5, pubkey: owner.pk, role: "owner", status: "active", nip05_id: 50 },
      { id: 72, domain_id: 5, pubkey: member.pk, role: "member", status: "active", nip05_id: 51 },
      { id: 73, domain_id: 6, pubkey: owner.pk, role: "owner", status: "active" },
    ]);
    await legacy("domain_member_addresses").insert([
      { id: 90, member_id: 70, nip05_id: 50, status: "active" },
      { id: 91, member_id: 72, nip05_id: 51, status: "active" },
    ]);
    await legacy("workspace_seat_pools").insert({ owner_pubkey: owner.pk, seats_total: 5, seats_used: 2 });
    for (const t of ["domains", "nip05", "domain_members", "domain_member_addresses"]) {
      await legacy.raw(`select setval(pg_get_serial_sequence(?, 'id'), 100)`, [t]);
    }
    await applyImport(service, planImport(await readLegacySnapshot(legacy)));
    // In the new pricing model aliases are bought separately; give the
    // fixture spare alias credits so the post-switch API calls can add them.
    await service("domains").where({ domain: "acme.test" }).update({ alias_credits_total: 5 });
  });

  /** A realistic stretch of life after the switch, all through the API. */
  async function liveAfterTheSwitch() {
    expect((await signed(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "new" })).status).toBe(201);
    expect((await signed(owner, "DELETE", "/api/domains/acme.test/addresses/51")).status).toBe(200);
    expect((await signed(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "m1" })).status).toBe(201);
    expect((await signed(newcomer, "POST", "/api/domains", { domain: "fresh.test" })).status).toBe(201);
    expect((await signed(owner, "DELETE", "/api/domains/pend.test")).status).toBe(200);
    expect(await internal("/internal/fulfil/seats", { order_ref: "ws:1", owner_pubkey: owner.pk, seats: 2 })).toBe(200);
    expect(await internal("/internal/fulfil/name", { order_ref: "mail:1", pubkey: newcomer.pk, local_part: "gift" })).toBe(200);
  }

  it("leaves the backend answering every name exactly as the mail service does", async () => {
    await liveAfterTheSwitch();
    await exportToLegacy(service, legacy);

    for (const [local, domain] of [
      ["owner", "acme.test"],
      ["m1", "acme.test"],
      ["new", "acme.test"],
      ["solo", "mailstr.app"],
      ["carol", "mailstr.app"],
      ["gift", "mailstr.app"],
      ["nobody", "acme.test"],
    ]) {
      expect([local, await backendResolves(local, domain)]).toEqual([local, await serviceResolves(service, local, domain)]);
    }
    expect(await backendResolves("m1", "acme.test")).toBe(newcomer.pk);
  });

  it("keeps every id the API handed out, and moves the sequences past them", async () => {
    await liveAfterTheSwitch();
    await exportToLegacy(service, legacy);

    // The reassigned m1 is the native row; the dead backend row 51 is gone.
    const m1 = await legacy("nip05").where({ nip05: "m1", domain: "acme.test" }).first("id", "pubkey");
    expect(m1.id).toBeGreaterThanOrEqual(NATIVE_ID_START);
    expect(await legacy("nip05").where({ id: 51 }).first()).toBeUndefined();
    expect((await legacy("nip05").where({ id: 50 }).first("pubkey")).pubkey).toBe(owner.pk);
    // The new domain with its native id; the deleted one is gone, members and all.
    expect((await legacy("domains").where({ domain: "fresh.test" }).first("id")).id).toBeGreaterThanOrEqual(NATIVE_ID_START);
    expect(await legacy("domains").where({ domain: "pend.test" }).first()).toBeUndefined();
    expect(await legacy("domain_members").where({ id: 73 }).first()).toBeUndefined();
    // Seats: imported 5 + 2 credited; used 2 + 2 assigned - 1 revoked = 3.
    expect(await legacy("workspace_seat_pools").where({ owner_pubkey: owner.pk }).first("seats_total", "seats_used")).toEqual({
      seats_total: 7,
      seats_used: 3,
    });
    // The backend's next ids are past everything written.
    const [{ id: nextNip05 }] = await legacy("nip05").insert({ pubkey: SOLO, nip05: "probe", domain: "x.test" }).returning("id");
    expect(nextNip05).toBeGreaterThan(m1.id);
  });

  it("round-trips: re-importing the exported backend gives the same directory", async () => {
    await liveAfterTheSwitch();
    await exportToLegacy(service, legacy);

    const fresh = createDb(url!);
    try {
      await fresh.raw("drop schema if exists roundtrip cascade");
      await fresh.raw("create schema roundtrip");
      const scoped = knexFactory({ client: "pg", connection: url!, searchPath: ["roundtrip"] });
      try {
        await scoped.migrate.latest({ migrationSource });
        await applyImport(scoped, planImport(await readLegacySnapshot(legacy)));
        for (const [local, domain] of [
          ["owner", "acme.test"],
          ["m1", "acme.test"],
          ["new", "acme.test"],
          ["carol", "mailstr.app"],
          ["gift", "mailstr.app"],
        ]) {
          expect(await serviceResolves(scoped, local, domain)).toBe(await serviceResolves(service, local, domain));
        }
      } finally {
        await scoped.destroy();
      }
      await fresh.raw("drop schema if exists roundtrip cascade");
    } finally {
      await fresh.destroy();
    }
  });

  it("can be run twice", async () => {
    await liveAfterTheSwitch();
    const first = await exportToLegacy(service, legacy);
    const second = await exportToLegacy(service, legacy);
    expect(second.nip05.upserted).toBe(first.nip05.upserted);
    expect(await backendResolves("m1", "acme.test")).toBe(newcomer.pk);
  });

  it("refuses to run the wrong way round", async () => {
    await expect(exportToLegacy(legacy, legacy)).rejects.toThrow(/export source has a `nip05` table/);
    await expect(exportToLegacy(service, service)).rejects.toThrow(/export target has no `nip05` table/);
  });
});
