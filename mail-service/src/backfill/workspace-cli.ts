import { createDb } from "../db.js";
import { migrateLatest } from "../migrate.js";
import { backfillWorkspaceSharingBilling } from "./workspace-sharing-billing.js";

/**
 * `pnpm backfill:workspace` — data backfill for migration 007.
 *
 *   DATABASE_URL  this service's database (written)
 *
 * Safe to re-run at any time: the schema migration is applied first if needed,
 * and every update only touches rows that still need it. Prints a JSON report.
 */
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (this service's database).");
  process.exit(1);
}

const db = createDb(url);
try {
  await migrateLatest(db);
  const report = await backfillWorkspaceSharingBilling(db);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error("mail-service: workspace backfill failed:", (error as Error).message);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
