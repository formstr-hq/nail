import type { Knex } from "knex";

/**
 * Workspace sharing and domain-scoped billing — schema only.
 *
 * - An address may have several active holders. The one-live-holder index is
 *   replaced by one live row per (address, holder), plus one public holder
 *   per address for NIP-05 and WKD.
 * - Member seats and address credits are counted per domain. A member seat
 *   includes two address credits; packs add more. The owner-level seat pool
 *   is kept as `legacy_seat_pools` for the data backfill and parity scripts;
 *   no code reads it for entitlement decisions.
 * - Each domain has a one-year term. The first payment starts it; a member
 *   add beyond the prepaid seats is charged pro rata by the backend.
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

  // ---------------------------------------------------------------- members
  await knex.raw("alter table workspace_members drop constraint workspace_members_status");
  await knex.raw(
    "alter table workspace_members add constraint workspace_members_status check (status in ('invited','active','expired','revoked'))",
  );
  await knex.schema.alterTable("workspace_members", (t) => {
    // The order that created this membership, while a pro-rata add is pending.
    t.text("order_ref");
    t.timestamp("reserved_until", { useTz: true });
  });
  await knex.raw(
    "create unique index workspace_members_order_ref on workspace_members (order_ref) where order_ref is not null",
  );

  // ---------------------------------------------------------------- domains
  await knex.schema.alterTable("domains", (t) => {
    t.timestamp("term_started_at", { useTz: true });
    t.timestamp("term_expires_at", { useTz: true });
    t.integer("member_seats_total").notNullable().defaultTo(0);
    t.integer("address_pack_credits").notNullable().defaultTo(0);
  });

  // ---------------------------------------------------------------- credits
  await knex.schema.createTable("domain_term_credits", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.integer("domain_id").notNullable().references("id").inTable("domains").onDelete("CASCADE");
    t.text("kind").notNullable();
    t.timestamp("period_start", { useTz: true }).notNullable();
    t.timestamp("period_end", { useTz: true }).notNullable();
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.check("kind in ('onboarding','extension')", [], "domain_term_credits_kind");
  });

  await knex.schema.createTable("member_seat_credits", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.integer("domain_id").notNullable().references("id").inTable("domains").onDelete("CASCADE");
    t.text("pubkey").notNullable();
    t.text("kind").notNullable();
    t.timestamp("period_start", { useTz: true }).notNullable();
    t.timestamp("period_end", { useTz: true }).notNullable();
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(["domain_id", "pubkey"]);
    t.check("kind in ('onboarding','pro_rata','renewal','seat_pack')", [], "member_seat_credits_kind");
  });

  await knex.schema.createTable("address_pack_credits", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.integer("domain_id").notNullable().references("id").inTable("domains").onDelete("CASCADE");
    t.integer("quantity").notNullable();
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.check("quantity > 0", [], "address_pack_credits_positive");
  });

  // Preserve the old owner-level pool as read-only legacy input for the
  // backfill/parity scripts. Entitlement code never reads it. It can be
  // dropped in a later cleanup migration once the rollout is complete.
  if (await knex.schema.hasTable("seat_pools")) {
    await knex.schema.renameTable("seat_pools", "legacy_seat_pools");
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("address_pack_credits");
  await knex.schema.dropTableIfExists("member_seat_credits");
  await knex.schema.dropTableIfExists("domain_term_credits");

  await knex.schema.alterTable("domains", (t) => {
    t.dropColumn("address_pack_credits");
    t.dropColumn("member_seats_total");
    t.dropColumn("term_expires_at");
    t.dropColumn("term_started_at");
  });

  await knex.raw("drop index if exists workspace_members_order_ref");
  await knex.schema.alterTable("workspace_members", (t) => {
    t.dropColumn("reserved_until");
    t.dropColumn("order_ref");
  });
  await knex.raw("alter table workspace_members drop constraint workspace_members_status");
  // NOT VALID: rolling back the schema must not rewrite expired member rows.
  // New rows still have to satisfy the pre-007 status set.
  await knex.raw(
    "alter table workspace_members add constraint workspace_members_status check (status in ('invited','active','revoked')) not valid",
  );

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
