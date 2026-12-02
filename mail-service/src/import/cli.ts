import { createDb } from "../db.js";
import { migrateLatest } from "../migrate.js";
import { applyImport, assertNotLegacy } from "./apply.js";
import { planImport } from "./plan.js";
import { readLegacySnapshot } from "./snapshot.js";

/**
 * `pnpm import:legacy` — copy the backend's addresses into this service.
 *
 *   DATABASE_URL         this service's database (written)
 *   LEGACY_DATABASE_URL  the backend's database (read only; a read-only role is enough)
 *
 * Safe to re-run at any time; prints the report (skipped rows, case
 * collisions, lowercased names) and what changed.
 */
const target = process.env.DATABASE_URL;
const source = process.env.LEGACY_DATABASE_URL;
if (!target || !source) {
  console.error("Set DATABASE_URL (this service) and LEGACY_DATABASE_URL (the backend, read only).");
  process.exit(1);
}
if (target === source) {
  console.error("DATABASE_URL and LEGACY_DATABASE_URL are the same database; refusing.");
  process.exit(1);
}

const targetDb = createDb(target);
const legacyDb = createDb(source);
try {
  await assertNotLegacy(targetDb);
  await migrateLatest(targetDb);
  const plan = planImport(await readLegacySnapshot(legacyDb));
  const outcome = await applyImport(targetDb, plan);
  console.log(JSON.stringify({ run: outcome.runId, ...outcome.report, changes: outcome.changes }, null, 2));
} catch (error) {
  console.error("mail-service: import failed:", (error as Error).message);
  process.exitCode = 1;
} finally {
  await Promise.all([targetDb.destroy(), legacyDb.destroy()]);
}
