import knexFactory, { type Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { migrationSource } from "../migrate.js";
import { resolveAddress } from "../repo.js";
import { applyImport, assertNotLegacy } from "./apply.js";
import { planImport } from "./plan.js";
import { readLegacySnapshot } from "./snapshot.js";

/**
 * The import against real Postgres (TEST_DATABASE_URL, see app.db.test.ts).
 *
 * The backend's tables are recreated in a `legacy` schema of the same test
 * database — only the columns the import reads, with the backend's names and
 * types — so the import reads from one "database" and writes another.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const A = "a".repeat(64);
const B = "b".repeat(64);
const OWNER = "0".repeat(64);

let target: Knex;
let legacy: Knex;

async function importOnce() {
  return applyImport(target, planImport(await readLegacySnapshot(legacy)));
}

async function live(localPart: string, domain: string) {
  return (await resolveAddress(target, localPart, domain))?.pubkey ?? null;
}

suite("legacy import (real Postgres)", () => {
  beforeAll(async () => {
    target = createDb(url!);
    legacy = knexFactory({ client: "pg", connection: url!, searchPath: ["legacy"] });
  });

  afterAll(async () => {
    await target?.destroy();
    await legacy?.destroy();
  });

  beforeEach(async () => {
    await target.migrate.rollback({ migrationSource }, true);
    await target.migrate.latest({ migrationSource });
    await target.raw("drop schema if exists legacy cascade");
    await target.raw("create schema legacy");
    await legacy.schema.createTable("domains", (t) => {
      t.increments("id");
      t.string("domain").notNullable().unique();
      t.string("owner_pubkey").notNullable();
      t.string("status").notNullable();
      t.string("dns_token");
      t.timestamp("verified_at");
      t.timestamp("created_at").defaultTo(legacy.fn.now());
      t.integer("seats_total").notNullable().defaultTo(0);
      t.integer("seats_used").notNullable().defaultTo(0);
    });
    await legacy.schema.createTable("nip05", (t) => {
      t.increments("id");
      t.string("pubkey").notNullable();
      t.string("nip05").notNullable();
      t.string("domain");
      t.string("wkd_hash");
      t.text("pgp_pubkey_b64");
      t.unique(["nip05", "domain"]);
    });
    await legacy.schema.createTable("domain_members", (t) => {
      t.increments("id");
      t.integer("domain_id").notNullable();
      t.string("pubkey").notNullable();
      t.string("role").notNullable().defaultTo("member");
      t.string("status").notNullable();
      t.integer("nip05_id");
      t.string("invited_by");
      t.timestamp("claimed_at");
      t.timestamp("revoked_at");
      t.timestamp("created_at").defaultTo(legacy.fn.now());
    });
    await legacy.schema.createTable("domain_member_addresses", (t) => {
      t.increments("id");
      t.integer("member_id").notNullable();
      t.integer("nip05_id").notNullable();
      t.string("status").notNullable();
      t.timestamp("claimed_at");
      t.timestamp("created_at").defaultTo(legacy.fn.now());
    });
    await legacy.schema.createTable("workspace_seat_pools", (t) => {
      t.string("owner_pubkey").primary();
      t.integer("seats_total").notNullable().defaultTo(0);
      t.integer("seats_used").notNullable().defaultTo(0);
    });
    await legacy.schema.createTable("workspace_orders", (t) => {
      t.increments("id");
      t.integer("domain_id").notNullable();
      t.integer("seats").notNullable();
      t.string("status").notNullable();
      t.string("owner_pubkey");
    });
    await legacy.schema.createTable("users", (t) => {
      t.increments("id");
      t.string("pubkey").notNullable();
      t.string("role");
    });
    await legacy.schema.createTable("invoices", (t) => {
      t.increments("id");
      t.string("product");
      t.string("pubkey");
      t.integer("product_id");
    });

    await legacy("domains").insert([
      { id: 1, domain: "acme.test", owner_pubkey: OWNER, status: "active" },
      { id: 2, domain: "old.test", owner_pubkey: OWNER, status: "suspended" },
    ]);
    await legacy("nip05").insert([
      { id: 1, pubkey: A, nip05: "alice", domain: "mailstr.app" },
      { id: 2, pubkey: B, nip05: "m1", domain: "acme.test" },
      { id: 3, pubkey: B, nip05: "gone", domain: "acme.test" },
      { id: 4, pubkey: A, nip05: "Carol", domain: "mailstr.app" },
      { id: 5, pubkey: A, nip05: "x", domain: "old.test" },
    ]);
    await legacy("domain_members").insert([
      { id: 1, domain_id: 1, pubkey: B, status: "active" },
      { id: 2, domain_id: 2, pubkey: A, status: "active" },
    ]);
    await legacy("domain_member_addresses").insert([
      { member_id: 1, nip05_id: 2, status: "active" },
      { member_id: 1, nip05_id: 3, status: "revoked" },
      { member_id: 2, nip05_id: 5, status: "active" },
    ]);
  });

  it("imports domains and addresses with the backend's rules, and records the run", async () => {
    const outcome = await importOnce();
    expect(outcome.report).toMatchObject({ domains: 2, addresses: 5, live: 4, revoked: 1 });
    expect(await live("alice", "mailstr.app")).toBe(A);
    expect(await live("m1", "acme.test")).toBe(B);
    expect(await live("gone", "acme.test")).toBeNull();
    expect(await live("carol", "mailstr.app")).toBe(A);
    expect(await target("domains").orderBy("domain").pluck("domain")).toEqual(["acme.test", "old.test"]);
    // Workspace addresses point at their domain row; platform names do not.
    const m1 = await target("addresses").where({ local_part: "m1" }).first("domain_id");
    const alice = await target("addresses").where({ local_part: "alice" }).first("domain_id");
    expect(m1.domain_id).not.toBeNull();
    expect(alice.domain_id).toBeNull();
    expect(await target("import_runs").where({ id: outcome.runId }).first("status")).toEqual({ status: "ok" });
  });

  it("changes nothing when re-run against an unchanged backend", async () => {
    await importOnce();
    const before = await target("address_holders").orderBy("id").select("id", "address_id", "pubkey", "status");
    const second = await importOnce();
    expect(second.changes).toMatchObject({ domainsDeleted: 0, addressesRevoked: 0, holdersReplaced: 0 });
    expect(await target("address_holders").orderBy("id").select("id", "address_id", "pubkey", "status")).toEqual(before);
  });

  it("follows a revocation in the backend", async () => {
    await importOnce();
    await legacy("domain_member_addresses").where({ nip05_id: 2 }).update({ status: "revoked" });
    const outcome = await importOnce();
    expect(outcome.changes.addressesRevoked).toBe(1);
    expect(await live("m1", "acme.test")).toBeNull();
    const holders = await target("address_holders")
      .join("addresses", "addresses.id", "address_holders.address_id")
      .where("addresses.local_part", "m1")
      .pluck("address_holders.status");
    expect(holders).toEqual(["revoked"]);
  });

  it("follows a name reassigned to a new backend row (old row deleted, new row created)", async () => {
    await importOnce();
    // What the backend's assign does for a revoked name: delete the dead row,
    // create a fresh one. Here m1 moves from B to A under a new id.
    await legacy("domain_member_addresses").where({ nip05_id: 2 }).del();
    await legacy("nip05").where({ id: 2 }).del();
    await legacy("nip05").insert({ id: 9, pubkey: A, nip05: "m1", domain: "acme.test" });
    await importOnce();
    expect(await live("m1", "acme.test")).toBe(A);
    expect(await target("addresses").where({ local_part: "m1" }).orderBy("id").pluck("status")).toEqual(["revoked", "active"]);
  });

  it("removes a domain the backend deleted, keeping its addresses' history", async () => {
    await importOnce();
    await legacy("domain_member_addresses").where({ nip05_id: 5 }).update({ status: "revoked" });
    await legacy("domains").where({ id: 2 }).del();
    const outcome = await importOnce();
    expect(outcome.changes.domainsDeleted).toBe(1);
    expect(await target("domains").pluck("domain")).toEqual(["acme.test"]);
    const x = await target("addresses").where({ local_part: "x" }).first("status", "domain_id");
    expect(x).toEqual({ status: "revoked", domain_id: null });
  });

  it("never touches rows created natively in the mail service", async () => {
    await importOnce();
    const [row] = await target("addresses").insert({ local_part: "native", domain: "mailstr.app" }).returning("id");
    await target("address_holders").insert({ address_id: row.id, pubkey: B });
    await importOnce();
    expect(await live("native", "mailstr.app")).toBe(B);
  });

  it("records a failed run and leaves the previous data in place", async () => {
    await importOnce();
    // A native live row with the same name as a backend row: the import
    // cannot make both live, so it must fail as a whole.
    await target("addresses").where({ local_part: "alice" }).update({ status: "revoked" });
    const [row] = await target("addresses").insert({ local_part: "alice", domain: "mailstr.app" }).returning("id");
    await target("address_holders").insert({ address_id: row.id, pubkey: B });

    await expect(importOnce()).rejects.toThrow(/addresses_live_name/);
    const last = await target("import_runs").orderBy("id", "desc").first("status", "error");
    expect(last.status).toBe("failed");
    expect(last.error).toMatch(/addresses_live_name/);
    expect(await live("m1", "acme.test")).toBe(B);
  });

  it("refuses to write into the backend's database", async () => {
    await expect(assertNotLegacy(legacy)).rejects.toThrow(/backend database/);
  });

  it("carries members, their address links and PGP keys over with the backend's ids", async () => {
    await legacy("nip05").where({ id: 2 }).update({ wkd_hash: "h-m1", pgp_pubkey_b64: "a2V5" });
    await importOnce();

    const member = await target("workspace_members").where({ legacy_id: 1 }).first("pubkey", "role", "status", "domain_id");
    expect(member).toMatchObject({ pubkey: B, role: "member", status: "active" });

    const m1 = await target("addresses").where({ legacy_nip05_id: 2 }).first("id", "wkd_hash", "pgp_pubkey_b64");
    expect(m1).toMatchObject({ wkd_hash: "h-m1", pgp_pubkey_b64: "a2V5" });
    const link = await target("address_holders").where({ address_id: m1.id, status: "active" }).first("member_id", "legacy_link_id");
    const memberRow = await target("workspace_members").where({ legacy_id: 1 }).first("id");
    expect(link.member_id).toBe(memberRow.id);
    const legacyLink = await legacy("domain_member_addresses").where({ nip05_id: 2 }).first("id");
    expect(link.legacy_link_id).toBe(legacyLink.id);
    // Platform names have no member link.
    const alice = await target("addresses").where({ legacy_nip05_id: 1 }).first("id");
    expect(await target("address_holders").where({ address_id: alice.id }).first("member_id", "legacy_link_id")).toEqual({
      member_id: null,
      legacy_link_id: null,
    });
  });

  it("deletes a member the backend deleted", async () => {
    await importOnce();
    await legacy("domain_member_addresses").where({ member_id: 2 }).del();
    await legacy("domain_members").where({ id: 2 }).del();
    const outcome = await importOnce();
    expect(outcome.changes.membersDeleted).toBe(1);
    expect(await target("workspace_members").where({ legacy_id: 2 }).first()).toBeUndefined();
  });

  it("imports seat pools as the backend reports them, computing the seed for owners without one", async () => {
    const C = "c".repeat(64);
    const D = "d".repeat(64);
    // A pooled owner: the row as it is.
    await legacy("workspace_seat_pools").insert({ owner_pubkey: OWNER, seats_total: 10, seats_used: 3 });
    // An unpooled owner: legacy per-domain counters + an active order whose
    // domain is gone (owned directly).
    await legacy("domains").insert({ id: 3, domain: "c.test", owner_pubkey: C, status: "active", seats_total: 2, seats_used: 1 });
    await legacy("workspace_orders").insert({ domain_id: 999, seats: 5, status: "active", owner_pubkey: C });
    // An owner known only through an old order's invoice (no owner recorded).
    const [order] = await legacy("workspace_orders").insert({ domain_id: 998, seats: 4, status: "active", owner_pubkey: null }).returning("id");
    await legacy("invoices").insert({ product: "workspace", pubkey: D, product_id: order.id });
    // An inactive order counts for nothing.
    await legacy("workspace_orders").insert({ domain_id: 997, seats: 50, status: "inactive", owner_pubkey: C });

    await importOnce();
    const pools = await target("seat_pools").orderBy("owner_pubkey").select("owner_pubkey", "seats_total", "seats_used");
    expect(pools).toEqual([
      { owner_pubkey: OWNER, seats_total: 10, seats_used: 3 },
      { owner_pubkey: C, seats_total: 7, seats_used: 1 },
      { owner_pubkey: D, seats_total: 4, seats_used: 0 },
    ]);
  });

  it("copies the backend's operators, and follows changes to them", async () => {
    const OP = "e".repeat(64);
    await legacy("users").insert([
      { pubkey: OP, role: "admin" },
      { pubkey: A, role: "user" },
    ]);
    await importOnce();
    expect(await target("admins").pluck("pubkey")).toEqual([OP]);
    await legacy("users").where({ pubkey: OP }).update({ role: "user" });
    await importOnce();
    expect(await target("admins").pluck("pubkey")).toEqual([]);
  });
});
