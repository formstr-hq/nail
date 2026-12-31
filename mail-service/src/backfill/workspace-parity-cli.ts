import { createDb } from "../db.js";
import { checkWorkspaceSharingBillingParity } from "./workspace-sharing-billing.js";

/**
 * `pnpm parity:workspace` — verify migration 007 data after the backfill.
 *
 *   DATABASE_URL  this service's database (read only)
 *
 * Exits 1 if any invariant differs; prints the counts and every difference.
 */
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (this service's database).");
  process.exit(1);
}

const db = createDb(url);
try {
  const result = await checkWorkspaceSharingBillingParity(db);
  if (!result.ok) {
    for (const diff of result.differences) {
      console.log(`DIFF  [${diff.check}] ${diff.detail}`);
    }
  }
  console.log(JSON.stringify({ ok: result.ok, counts: result.counts, differences: result.differences.length }, null, 2));
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  console.error("mail-service: workspace parity failed:", (error as Error).message);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
