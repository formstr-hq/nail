import type { Knex } from "knex";

/**
 * What the account API needs beyond resolution: PGP keys, workspace members
 * and their address links, and seats. Additive: new tables and nullable /
 * defaulted columns only; the next import fills them.
 *
 * Identifiers. The API speaks the backend's ids for imported rows (the
 * `legacy_*` columns), in responses and in paths, so a client holding ids from
 * the backend keeps working after the switch. Rows created here natively take
 * ids from 10,000,000 up — far above anything the backend has issued — so a
 * backend id and a native id can never be the same number.
 */
const NATIVE_ID_START = 10_000_000;

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("addresses", (t) => {
    // WKD: zbase32(sha1(local part)), and the binary key base64-encoded.
    t.text("wkd_hash");
    t.text("pgp_pubkey_b64");
    t.index(["wkd_hash", "domain"]);
  });

  await knex.schema.alterTable("domains", (t) => {
    // The backend's per-domain seat mirror; returned as part of the domain row.
    t.integer("seats_total").notNullable().defaultTo(0);
    t.integer("seats_used").notNullable().defaultTo(0);
  });

  await knex.schema.createTable("workspace_members", (t) => {
    t.increments("id").primary();
    t.integer("domain_id").notNullable().references("id").inTable("domains").onDelete("CASCADE");
    t.text("pubkey").notNullable();
    t.text("role").notNullable().defaultTo("member");
    t.text("status").notNullable().defaultTo("invited");
    // The member's primary address (the backend's `domain_members.nip05_id`).
    t.integer("address_id").references("id").inTable("addresses").onDelete("SET NULL");
    t.text("invited_by");
    t.timestamp("claimed_at", { useTz: true });
    t.timestamp("revoked_at", { useTz: true });
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.integer("legacy_id").unique();
    t.unique(["domain_id", "pubkey"]);
    t.index(["pubkey"]);
    t.check("role in ('owner','admin','member')", [], "workspace_members_role");
    t.check("status in ('invited','active','revoked')", [], "workspace_members_status");
  });

  await knex.schema.alterTable("address_holders", (t) => {
    // A workspace address's holder is a member's link to it (the backend's
    // `domain_member_addresses` row). Platform addresses have no member.
    t.integer("member_id").references("id").inTable("workspace_members").onDelete("SET NULL");
    t.integer("legacy_link_id").unique();
    t.timestamp("claimed_at", { useTz: true });
  });

  await knex.schema.createTable("seat_pools", (t) => {
    t.text("owner_pubkey").primary();
    t.integer("seats_total").notNullable().defaultTo(0);
    t.integer("seats_used").notNullable().defaultTo(0);
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  for (const table of ["domains", "addresses", "workspace_members", "address_holders"]) {
    await knex.raw(`alter sequence ${table}_id_seq restart with ${NATIVE_ID_START}`);
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("seat_pools");
  await knex.schema.alterTable("address_holders", (t) => {
    t.dropColumn("claimed_at");
    t.dropColumn("legacy_link_id");
    t.dropColumn("member_id");
  });
  await knex.schema.dropTableIfExists("workspace_members");
  await knex.schema.alterTable("domains", (t) => {
    t.dropColumn("seats_used");
    t.dropColumn("seats_total");
  });
  await knex.schema.alterTable("addresses", (t) => {
    t.dropIndex(["wkd_hash", "domain"]);
    t.dropColumn("pgp_pubkey_b64");
    t.dropColumn("wkd_hash");
  });
}
