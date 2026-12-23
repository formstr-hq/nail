import type { Knex } from "knex";

/**
 * Workspace sharing and domain-scoped billing.
 *
 * - An address may have several active holders. The one-live-holder index is
 *   replaced by one live row per (address, holder), plus one public holder
 *   per address for NIP-05 and WKD.
 * - Member seats and address credits are counted per domain. A member seat
 *   includes two address credits; packs add more. The owner-level seat pool
 *   is removed.
 * - Each domain has a one-year term. The first payment starts it; a member
 *   add beyond the prepaid seats is charged pro rata by the backend.
 *
 * The backfill is deliberately conservative: existing active addresses keep
 * resolving, and each domain gets enough permanent credits to cover the
 * addresses it already has.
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

  // The public holder is the address's NIP-05 identity: prefer the holder
  // whose member row already names this address as its primary, else the
  // oldest live holder.
  await knex.raw(`
    update address_holders h
    set is_public = true
    where h.status = 'active'
      and h.id = (
        select h2.id
        from address_holders h2
        left join workspace_members m
          on m.id = h2.member_id
         and m.address_id = h2.address_id
         and m.status <> 'revoked'
        where h2.address_id = h.address_id
          and h2.status = 'active'
        order by (m.id is not null) desc, h2.created_at asc, h2.id asc
        limit 1
      )
  `);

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

  // Old per-domain counters become member-seat counters. A verified active
  // domain starts its term at migration time; the backend can replace this
  // with the first paid order date when it has that history.
  await knex("domains").update({
    member_seats_total: knex.raw("coalesce(seats_total, 0)"),
  });
  await knex.raw(`
    update domains
    set term_started_at = now(),
        term_expires_at = now() + interval '1 year'
    where status = 'active' and verified_at is not null
      and term_expires_at is null
  `);
  await knex.raw(`
    update domains d
    set address_pack_credits = greatest(
      0,
      (select count(*) from addresses a where a.domain_id = d.id and a.status = 'active')
      - 2 * (select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active')
    )
  `);
  await knex.raw(`
    update domains d
    set seats_used = (select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active'),
        seats_total = d.member_seats_total
  `);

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

  // The owner-level pool is gone. A fresh empty table keeps rollback exports
  // simple; nothing reads it for entitlement decisions.
  await knex.schema.dropTableIfExists("seat_pools");
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("address_pack_credits");
  await knex.schema.dropTableIfExists("member_seat_credits");
  await knex.schema.dropTableIfExists("domain_term_credits");

  await knex.schema.createTable("seat_pools", (t) => {
    t.text("owner_pubkey").primary();
    t.integer("seats_total").notNullable().defaultTo(0);
    t.integer("seats_used").notNullable().defaultTo(0);
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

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
  await knex.raw("update workspace_members set status = 'revoked' where status = 'expired'");
  await knex.raw("alter table workspace_members drop constraint workspace_members_status");
  await knex.raw(
    "alter table workspace_members add constraint workspace_members_status check (status in ('invited','active','revoked'))",
  );

  await knex.raw("drop index if exists address_holders_one_public");
  await knex.raw("drop index if exists address_holders_live_holder");
  // A rollback cannot represent several live holders. Keep the public one (or
  // the oldest) and revoke the rest, so the old one-live index can be rebuilt.
  await knex.raw(`
    update address_holders h
    set status = 'revoked', is_public = false, revoked_at = now(), updated_at = now()
    where h.status = 'active'
      and h.id <> (
        select h2.id
        from address_holders h2
        where h2.address_id = h.address_id
          and h2.status = 'active'
        order by h2.is_public desc, h2.id asc
        limit 1
      )
  `);
  await knex.schema.alterTable("address_holders", (t) => {
    t.dropColumn("is_public");
  });
  await knex.raw(
    "create unique index address_holders_one_live on address_holders (address_id) where status = 'active'",
  );
}
