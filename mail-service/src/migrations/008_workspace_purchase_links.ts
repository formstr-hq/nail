import type { Knex } from "knex";

/**
 * Link user seats and aliases to the paid workspace order credit that created
 * or re-activated them. The credit row's order_ref ties back to the backend's
 * workspace order and invoice; capacity-only purchases stay unlinked until a
 * user or alias is assigned by a cart.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("workspace_members", (t) => {
    t.integer("order_credit_id")
      .references("id")
      .inTable("workspace_order_credits")
      .onDelete("SET NULL");
    t.index(["order_credit_id"]);
  });

  await knex.schema.alterTable("addresses", (t) => {
    t.integer("order_credit_id")
      .references("id")
      .inTable("workspace_order_credits")
      .onDelete("SET NULL");
    t.index(["order_credit_id"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("addresses", (t) => {
    t.dropIndex(["order_credit_id"]);
    t.dropColumn("order_credit_id");
  });

  await knex.schema.alterTable("workspace_members", (t) => {
    t.dropIndex(["order_credit_id"]);
    t.dropColumn("order_credit_id");
  });
}
