import type { Knex } from "knex";

/**
 * Operators: who may call the admin endpoints. The backend keeps them as
 * `users.role = 'admin'` (added by hand in SQL); the import copies that set
 * here, so both agree on who is an operator.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("admins", (t) => {
    t.text("pubkey").primary();
    // `legacy` = copied from the backend by the import (replaced on each run).
    t.text("source").notNullable().defaultTo("legacy");
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("admins");
}
