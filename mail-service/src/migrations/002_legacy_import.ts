import type { Knex } from "knex";

/**
 * Bookkeeping for importing the formstr backend's addresses.
 *
 * - `legacy_id` / `legacy_nip05_id` record which backend row each row came
 *   from, so a re-import updates rows in place instead of duplicating them.
 * - `import_runs` records every import. Until one has succeeded the directory
 *   is empty, and the lookup endpoints refuse to answer (503) rather than
 *   answer "not found" for every address — the bridge turns a not-found into a
 *   permanent bounce, a 503 into a retry.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("domains", (t) => {
    t.integer("legacy_id").unique();
  });
  await knex.schema.alterTable("addresses", (t) => {
    t.integer("legacy_nip05_id").unique();
  });
  await knex.schema.createTable("import_runs", (t) => {
    t.increments("id").primary();
    t.timestamp("started_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("finished_at", { useTz: true });
    t.text("status").notNullable().defaultTo("running");
    // Counts and the rows that were skipped or adjusted, for the operator.
    t.jsonb("report");
    t.text("error");
    t.check("status in ('running','ok','failed')", [], "import_runs_status");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("import_runs");
  await knex.schema.alterTable("addresses", (t) => {
    t.dropColumn("legacy_nip05_id");
  });
  await knex.schema.alterTable("domains", (t) => {
    t.dropColumn("legacy_id");
  });
}
