import type { Knex } from "knex";

/**
 * Workspace sharing and domain-scoped billing — schema only.
 *
 * - An address may have several active holders. The one-live-holder index is
 *   replaced by one live row per (address, holder), plus one public holder
 *   per address for NIP-05 and WKD.
 * - User seats and aliases are sold separately. Each domain carries the
 *   number of purchased seats (`member_seats_total`) and aliases
 *   (`alias_credits_total`); there are no included credits, packs, terms or
 *   pro-rata charges.
 * - A paid cart is applied once per backend order reference and recorded in
 *   `workspace_order_credits` for idempotent replays.
 * - The legacy owner-level seat pool is kept as `legacy_seat_pools` for the
 *   data backfill and parity scripts; no code reads it for entitlement
 *   decisions.
 *
 * No data is backfilled or modified here. After applying this migration run:
 *
 *   pnpm backfill:workspace        # idempotent data backfill
 *   pnpm parity:workspace          # data parity check, exits non-zero on diffs
 */
export async function up(knex: Knex): Promise<void> {
  // ---------------------------------------------------------------- holders
  await knex.raw("drop index if exists address_holders_one_live");
  await knex.schema.alterTable("address_holders", (t) => {
    t.boolean("is_public").notNullable().defaultTo(false);
  });
  await knex.raw(
    "create unique index address_holders_live_holder on address_holders (address_id, pubkey) where status = 'active'",
  );
  await knex.raw(
    "create unique index address_holders_one_public on address_holders (address_id) where is_public and status = 'active'",
  );

  // ---------------------------------------------------------------- domains
  await knex.schema.alterTable("domains", (t) => {
    t.integer("member_seats_total").notNullable().defaultTo(0);
    t.integer("alias_credits_total").notNullable().defaultTo(0);
  });

  // ---------------------------------------------------------------- purchases
  // One row per fulfilled workspace cart. The unique order_ref makes the
  // backend's outbox delivery idempotent; `cart` keeps the assignments the
  // order applied for audit and replay answers.
  await knex.schema.createTable("workspace_order_credits", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.integer("domain_id").notNullable().references("id").inTable("domains").onDelete("CASCADE");
    t.integer("seats").notNullable().defaultTo(0);
    t.integer("aliases").notNullable().defaultTo(0);
    t.jsonb("cart");
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.check("seats >= 0", [], "workspace_order_credits_seats");
    t.check("aliases >= 0", [], "workspace_order_credits_aliases");
    t.check("seats + aliases > 0", [], "workspace_order_credits_positive");
  });

  // Preserve the old owner-level pool as read-only legacy input for the
  // backfill/parity scripts. Entitlement code never reads it. It can be
  // dropped in a later cleanup migration once the rollout is complete.
  if (await knex.schema.hasTable("seat_pools")) {
    await knex.schema.renameTable("seat_pools", "legacy_seat_pools");
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("workspace_order_credits");

  await knex.schema.alterTable("domains", (t) => {
    t.dropColumn("alias_credits_total");
    t.dropColumn("member_seats_total");
  });

  await knex.raw("drop index if exists address_holders_one_public");
  await knex.raw("drop index if exists address_holders_live_holder");
  // Restoring the old one-live-holder index is only possible when no address
  // has multiple active holders. Never rewrite holder rows inside a migration:
  // if duplicates exist, keep rolling back the schema and warn.
  await knex.raw(`
    do $$
    begin
      execute 'create unique index address_holders_one_live on address_holders (address_id) where status = ''active''';
    exception when unique_violation then
      raise notice 'address_holders_one_live not recreated: multiple active holders exist; collapse holders before using the old schema';
    end $$
  `);
  await knex.schema.alterTable("address_holders", (t) => {
    t.dropColumn("is_public");
  });

  if ((await knex.schema.hasTable("legacy_seat_pools")) && !(await knex.schema.hasTable("seat_pools"))) {
    await knex.schema.renameTable("legacy_seat_pools", "seat_pools");
  }
}
