import type { Knex } from "knex";

/**
 * Domains and addresses — what the public read endpoints answer from.
 *
 * The backend stores an address as one `nip05` row carrying one `pubkey`.
 * Here the name and who holds it are separate tables:
 *
 *   addresses         the name (`local_part@domain`) and whether it is live
 *   address_holders   the npub it routes to
 *
 * Today every address has exactly one live holder, and the database enforces
 * that (`address_holders_one_live`). Keeping the holder in its own table is
 * what lets group aliases add holders later without rewriting address rows.
 *
 * Names are stored lowercase (NIP-05 names are lowercase by spec, and the
 * bridge lowercases before it looks one up), so a lookup lowercases its input
 * and never needs lower() on the column.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("domains", (t) => {
    t.increments("id").primary();
    t.text("domain").notNullable().unique();
    t.text("owner_pubkey").notNullable();
    t.text("status").notNullable().defaultTo("pending");
    t.text("dns_token");
    t.timestamp("verified_at", { useTz: true });
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(["owner_pubkey"]);
    t.check("domain = lower(domain)", [], "domains_domain_lower");
    t.check("status in ('pending','active','suspended')", [], "domains_status");
  });

  await knex.schema.createTable("addresses", (t) => {
    t.increments("id").primary();
    t.text("local_part").notNullable();
    t.text("domain").notNullable();
    // Null for platform domains, which have no workspace row — and for the
    // (revoked) addresses of a workspace domain that has since been deleted.
    t.integer("domain_id").references("id").inTable("domains").onDelete("SET NULL");
    t.text("status").notNullable().defaultTo("active");
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("revoked_at", { useTz: true });
    t.check("local_part = lower(local_part) and domain = lower(domain)", [], "addresses_lower");
    t.check("status in ('active','revoked')", [], "addresses_status");
  });
  // One live address per name. A revoked name stays as history and does not
  // block assigning the name again.
  await knex.raw(
    "create unique index addresses_live_name on addresses (local_part, domain) where status = 'active'",
  );

  await knex.schema.createTable("address_holders", (t) => {
    t.increments("id").primary();
    t.integer("address_id").notNullable().references("id").inTable("addresses").onDelete("CASCADE");
    t.text("pubkey").notNullable();
    t.text("status").notNullable().defaultTo("active");
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("revoked_at", { useTz: true });
    t.index(["pubkey", "status"]);
    t.check("pubkey ~ '^[0-9a-f]{64}$'", [], "address_holders_pubkey_hex");
    t.check("status in ('active','revoked')", [], "address_holders_status");
  });
  // Every address resolves to exactly one npub today. Group aliases relax
  // this in their own migration.
  await knex.raw(
    "create unique index address_holders_one_live on address_holders (address_id) where status = 'active'",
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("address_holders");
  await knex.schema.dropTableIfExists("addresses");
  await knex.schema.dropTableIfExists("domains");
}
