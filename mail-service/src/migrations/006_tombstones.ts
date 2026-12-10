import type { Knex } from "knex";

/**
 * Deletions, remembered for the rollback export. When the account API
 * deletes a domain or a member, its row is gone here — but the backend's copy
 * is not. The export (import/export.ts) deletes exactly the ids recorded
 * here, and nothing else, from the backend's tables.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("export_tombstones", (t) => {
    t.increments("id").primary();
    // The backend table the id belongs to: domains | domain_members.
    t.text("table_name").notNullable();
    // The id the API exposed (the backend's, for imported rows).
    t.integer("exposed_id").notNullable();
    t.timestamp("deleted_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(["table_name", "exposed_id"]);
    t.check("table_name in ('domains','domain_members')", [], "export_tombstones_table");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("export_tombstones");
}
