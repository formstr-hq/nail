import type { Knex } from "knex";

/**
 * Payment handoff from the backend (which keeps payments): every row is keyed
 * by the backend's order reference, so a repeated delivery — the backend
 * retries from its outbox — is answered from here instead of acting twice.
 *
 * - name_reservations: a name held for an order, so two buyers cannot pay for
 *   the same name. It never lapses on a timer — a payment can arrive late and
 *   must still find its name. It ends when the order is fulfilled
 *   (consumed_at) or when the backend releases it because the order can no
 *   longer be paid (released_at: an expired Lightning invoice, an expired
 *   card checkout).
 * - name_fulfilments: which address an order created (or found).
 * - seat_credits: seats an order added to an owner's pool.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("name_reservations", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.text("local_part").notNullable();
    t.text("domain").notNullable();
    t.text("pubkey").notNullable();
    t.timestamp("consumed_at", { useTz: true });
    t.timestamp("released_at", { useTz: true });
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(["local_part", "domain"]);
  });

  await knex.schema.createTable("name_fulfilments", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.integer("address_id").notNullable().references("id").inTable("addresses").onDelete("CASCADE");
    t.text("pubkey").notNullable();
    // What the first delivery did (created | already), returned on every replay,
    // so a retry after the backend lost the answer still says "created".
    t.text("outcome").notNullable();
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable("seat_credits", (t) => {
    t.increments("id").primary();
    t.text("order_ref").notNullable().unique();
    t.text("owner_pubkey").notNullable();
    t.integer("seats").notNullable();
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(["owner_pubkey"]);
    t.check("seats > 0", [], "seat_credits_positive");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("seat_credits");
  await knex.schema.dropTableIfExists("name_fulfilments");
  await knex.schema.dropTableIfExists("name_reservations");
}
