import type { Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../db.js";
import { migrationSource } from "../migrate.js";
import * as m001 from "../migrations/001_addresses.js";
import * as m002 from "../migrations/002_legacy_import.js";
import * as m003 from "../migrations/003_account.js";
import * as m004 from "../migrations/004_admins.js";
import * as m005 from "../migrations/005_payments.js";
import * as m006 from "../migrations/006_tombstones.js";
import {
  backfillWorkspaceSharingBilling,
  checkWorkspaceSharingBillingParity,
} from "./workspace-sharing-billing.js";

const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const OWNER = "a".repeat(64);
const MEMBER = "b".repeat(64);
const OTHER = "c".repeat(64);
const SOLO = "d".repeat(64);
const NOW = new Date("2026-12-29T12:00:00Z");

const before007: Knex.MigrationSource<string> = (() => {
  const migrations: Record<string, { up(k: Knex): Promise<void>; down(k: Knex): Promise<void> }> = {
    "001_addresses": m001,
    "002_legacy_import": m002,
    "003_account": m003,
    "004_admins": m004,
    "005_payments": m005,
    "006_tombstones": m006,
  };
  return {
    getMigrations: async () => Object.keys(migrations),
    getMigrationName: (name) => name,
    getMigration: async (name) => migrations[name],
  };
})();

let db: Knex;
let ids: { domains: Record<string, number>; addresses: Record<string, number>; members: Record<string, number> };

async function seedLegacyRows() {
  const domainRows = await db("domains")
    .insert([
      {
        domain: "acme.test",
        owner_pubkey: OWNER,
        status: "active",
        verified_at: "2026-01-01T00:00:00Z",
        created_at: "2025-01-01T00:00:00Z",
        seats_total: 2,
        seats_used: 1,
      },
      {
        domain: "second.test",
        owner_pubkey: OWNER,
        status: "active",
        verified_at: "2026-01-02T00:00:00Z",
        created_at: "2025-02-01T00:00:00Z",
        seats_total: 0,
        seats_used: 0,
      },
      {
        domain: "pend.test",
        owner_pubkey: OWNER,
        status: "pending",
        verified_at: null,
        created_at: "2025-03-01T00:00:00Z",
        seats_total: 0,
        seats_used: 0,
      },
    ])
    .returning(["id", "domain"]);
  const domains = Object.fromEntries(domainRows.map((r: any) => [r.domain, r.id]));

  const addressRows = await db("addresses")
    .insert([
      { local_part: "owner", domain: "acme.test", domain_id: domains["acme.test"], status: "active" },
      { local_part: "team", domain: "acme.test", domain_id: domains["acme.test"], status: "active" },
      { local_part: "extra", domain: "acme.test", domain_id: domains["acme.test"], status: "active" },
      {
        local_part: "revoked",
        domain: "acme.test",
        domain_id: domains["acme.test"],
        status: "revoked",
        revoked_at: "2025-05-01T00:00:00Z",
      },
      { local_part: "fifth", domain: "acme.test", domain_id: domains["acme.test"], status: "active" },
      { local_part: "sixth", domain: "acme.test", domain_id: domains["acme.test"], status: "active" },
      { local_part: "solo", domain: "mailstr.app", domain_id: null, status: "active" },
    ])
    .returning(["id", "local_part"]);
  const addresses = Object.fromEntries(addressRows.map((r: any) => [r.local_part, r.id]));

  const memberRows = await db("workspace_members")
    .insert([
      {
        domain_id: domains["acme.test"],
        pubkey: OWNER,
        role: "owner",
        status: "active",
        address_id: addresses["owner"],
        created_at: "2025-01-01T00:00:00Z",
      },
      {
        domain_id: domains["acme.test"],
        pubkey: MEMBER,
        role: "member",
        status: "active",
        address_id: addresses["team"],
        created_at: "2025-01-02T00:00:00Z",
      },
      {
        domain_id: domains["second.test"],
        pubkey: OWNER,
        role: "owner",
        status: "active",
        address_id: null,
        created_at: "2025-02-01T00:00:00Z",
      },
      {
        domain_id: domains["pend.test"],
        pubkey: OWNER,
        role: "owner",
        status: "active",
        address_id: null,
        created_at: "2025-03-01T00:00:00Z",
      },
    ])
    .returning(["id", "domain_id", "pubkey"]);
  const members = {
    owner: memberRows.find((r: any) => r.domain_id === domains["acme.test"] && r.pubkey === OWNER)!.id,
    member: memberRows.find((r: any) => r.domain_id === domains["acme.test"] && r.pubkey === MEMBER)!.id,
  };

  await db("address_holders").insert([
    {
      address_id: addresses["owner"],
      pubkey: OWNER,
      member_id: members.owner,
      status: "active",
      created_at: "2024-01-01T00:00:00Z",
    },
    {
      // Deliberately oldest, while MEMBER is the member's primary address:
      // the backfill must prefer the primary member holder.
      address_id: addresses["team"],
      pubkey: OTHER,
      status: "active",
      created_at: "2024-01-01T00:00:00Z",
    },
    {
      address_id: addresses["extra"],
      pubkey: OTHER,
      status: "active",
      created_at: "2024-02-01T00:00:00Z",
    },
    {
      address_id: addresses["revoked"],
      pubkey: OTHER,
      status: "revoked",
      created_at: "2024-03-01T00:00:00Z",
      revoked_at: "2025-05-01T00:00:00Z",
    },
    {
      address_id: addresses["fifth"],
      pubkey: OWNER,
      status: "active",
      created_at: "2024-04-01T00:00:00Z",
    },
    {
      address_id: addresses["sixth"],
      pubkey: OWNER,
      status: "active",
      created_at: "2024-05-01T00:00:00Z",
    },
    {
      address_id: addresses["solo"],
      pubkey: SOLO,
      status: "active",
      created_at: "2024-06-01T00:00:00Z",
    },
  ]);

  // Legacy owner-level pool: 5 paid seats, but the domains only sum to 2.
  // The 3-seat excess goes to acme.test (oldest owner domain with addresses).
  await db("seat_pools").insert({ owner_pubkey: OWNER, seats_total: 5, seats_used: 3 });

  ids = { domains, addresses, members };
}

async function apply007() {
  await db.migrate.latest({ migrationSource });
}

suite("workspace sharing billing backfill (real Postgres)", () => {
  beforeAll(() => {
    db = createDb(url!);
  });

  afterAll(async () => {
    await db?.destroy();
  });

  beforeEach(async () => {
    await db.migrate.rollback({ migrationSource }, true);
    await db.migrate.latest({ migrationSource: before007 });
    await seedLegacyRows();
    await apply007();
    // A transitional multi-holder row: MEMBER is the primary member for
    // `team@acme.test`, so it must win the public flag over the older OTHER.
    await db("address_holders").insert({
      address_id: ids.addresses["team"],
      pubkey: MEMBER,
      member_id: ids.members.member,
      status: "active",
      is_public: false,
      created_at: "2026-06-01T00:00:00Z",
    });
  });

  it("migration 007 changes schema only and leaves existing data untouched", async () => {
    const acme = await db("domains").where({ domain: "acme.test" }).first();
    expect(acme).toMatchObject({
      member_seats_total: 0,
      address_pack_credits: 0,
      term_started_at: null,
      term_expires_at: null,
      seats_total: 2,
      seats_used: 1,
    });
    expect(await db("address_holders").where({ is_public: true })).toHaveLength(0);
    expect(await db.schema.hasTable("seat_pools")).toBe(false);
    expect(await db("legacy_seat_pools").where({ owner_pubkey: OWNER }).first()).toMatchObject({
      seats_total: 5,
      seats_used: 3,
    });
    expect(await db.schema.hasTable("domain_term_credits")).toBe(true);
    expect(await db.schema.hasTable("member_seat_credits")).toBe(true);
    expect(await db.schema.hasTable("address_pack_credits")).toBe(true);
  });

  it("backfills all data, is idempotent and passes parity", async () => {
    const first = await backfillWorkspaceSharingBilling(db, { now: NOW });
    expect(first).toMatchObject({
      nonActivePublicCleared: 0,
      publicHoldersSet: 6,
      memberSeatsCopied: 1,
      poolSeatsDistributed: 3,
      termsStarted: 2,
      domainsWithCreditsAdded: 1,
      legacyCountersSynced: 2,
      unmatchedPoolSeats: [],
    });

    const acme = await db("domains").where({ domain: "acme.test" }).first();
    expect(acme).toMatchObject({
      member_seats_total: 5,
      address_pack_credits: 1,
      seats_total: 5,
      seats_used: 2,
    });
    expect(new Date(acme.term_started_at).toISOString()).toBe(NOW.toISOString());
    expect(new Date(acme.term_expires_at).toISOString()).toBe("2027-12-29T12:00:00.000Z");

    const second = await db("domains").where({ domain: "second.test" }).first();
    expect(second).toMatchObject({ member_seats_total: 0, address_pack_credits: 0, seats_total: 0, seats_used: 1 });
    expect(second.term_started_at).not.toBeNull();
    expect(second.term_expires_at).not.toBeNull();

    const pending = await db("domains").where({ domain: "pend.test" }).first();
    expect(pending).toMatchObject({ member_seats_total: 0, address_pack_credits: 0, term_started_at: null, term_expires_at: null });

    const teamHolders = await db("address_holders")
      .where({ address_id: ids.addresses["team"], status: "active" })
      .orderBy("id")
      .select("pubkey", "is_public");
    expect(teamHolders).toEqual([
      { pubkey: OTHER, is_public: false },
      { pubkey: MEMBER, is_public: true },
    ]);
    expect(await db("address_holders").where({ address_id: ids.addresses["solo"] }).first()).toMatchObject({
      is_public: true,
    });
    expect(await db("address_holders").where({ address_id: ids.addresses["revoked"] }).first()).toMatchObject({
      is_public: false,
    });

    const parity = await checkWorkspaceSharingBillingParity(db, { now: NOW });
    expect(parity.differences).toEqual([]);
    expect(parity.ok).toBe(true);
    expect(parity.counts).toMatchObject({
      domains: 3,
      addresses: 7,
      activeAddresses: 6,
      publicHolders: 6,
      legacySeatPools: 1,
      memberSeatsTotal: 5,
      addressPackCredits: 1,
    });

    const secondRun = await backfillWorkspaceSharingBilling(db, { now: NOW });
    expect(secondRun).toEqual({
      nonActivePublicCleared: 0,
      publicHoldersSet: 0,
      memberSeatsCopied: 0,
      poolSeatsDistributed: 0,
      termsStarted: 0,
      domainsWithCreditsAdded: 0,
      legacyCountersSynced: 0,
      unmatchedPoolSeats: [],
    });
    expect((await checkWorkspaceSharingBillingParity(db, { now: NOW })).ok).toBe(true);
  });

  it("parity reports differences when backfilled data is wrong", async () => {
    await backfillWorkspaceSharingBilling(db, { now: NOW });
    await db("domains").where({ domain: "acme.test" }).update({ address_pack_credits: 0 });
    await db("address_holders").where({ address_id: ids.addresses["owner"] }).update({ is_public: false });

    const result = await checkWorkspaceSharingBillingParity(db, { now: NOW });
    expect(result.ok).toBe(false);
    const checks = result.differences.map((d) => d.check);
    expect(checks).toContain("address-capacity");
    expect(checks).toContain("public-holder-count");
  });
});
