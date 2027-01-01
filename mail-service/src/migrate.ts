import type { Knex } from "knex";
import { createDb } from "./db.js";
import * as m001 from "./migrations/001_addresses.js";
import * as m002 from "./migrations/002_legacy_import.js";
import * as m003 from "./migrations/003_account.js";
import * as m004 from "./migrations/004_admins.js";
import * as m005 from "./migrations/005_payments.js";
import * as m006 from "./migrations/006_tombstones.js";
import * as m007 from "./migrations/007_workspace_sharing_billing.js";
import * as m008 from "./migrations/008_workspace_purchase_links.js";

/**
 * Migrations are imported, not discovered on disk: the service runs as ESM
 * under tsx in dev and as compiled JS in the image, and an explicit list
 * behaves the same in both. New migrations are appended here.
 */
const migrations: Record<string, { up(k: Knex): Promise<void>; down(k: Knex): Promise<void> }> = {
  "001_addresses": m001,
  "002_legacy_import": m002,
  "003_account": m003,
  "004_admins": m004,
  "005_payments": m005,
  "006_tombstones": m006,
  "007_workspace_sharing_billing": m007,
  "008_workspace_purchase_links": m008,
};

export const migrationSource: Knex.MigrationSource<string> = {
  getMigrations: async () => Object.keys(migrations),
  getMigrationName: (name) => name,
  getMigration: async (name) => migrations[name],
};

export async function migrateLatest(db: Knex): Promise<void> {
  await db.migrate.latest({ migrationSource });
}

// `pnpm migrate` / `pnpm migrate down`
if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.DATABASE_URL) throw new Error("Missing required env var: DATABASE_URL");
  const db = createDb(process.env.DATABASE_URL);
  const direction = process.argv[2] === "down" ? "rollback" : "latest";
  await db.migrate[direction]({ migrationSource });
  console.log(`mail-service: migrations ${direction} done`);
  await db.destroy();
}
