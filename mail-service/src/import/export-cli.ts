import { createDb } from "../db.js";
import { exportToLegacy } from "./export.js";

/**
 * `pnpm export:legacy -- --yes` — ROLLBACK ONLY: write the mail service's
 * state back into the backend's tables (see export.ts).
 *
 *   DATABASE_URL               this service's database (read)
 *   LEGACY_WRITE_DATABASE_URL  the backend's database, with a role that may
 *                              write nip05, domains, domain_members,
 *                              domain_member_addresses, workspace_seat_pools
 *
 * A different variable from the import's read-only LEGACY_DATABASE_URL on
 * purpose: a write role should never be lying around for the import to use.
 */
const service = process.env.DATABASE_URL;
const legacy = process.env.LEGACY_WRITE_DATABASE_URL;
if (!service || !legacy) {
  console.error("Set DATABASE_URL (this service) and LEGACY_WRITE_DATABASE_URL (the backend, write role).");
  process.exit(1);
}
if (!process.argv.includes("--yes")) {
  console.error("This writes into the backend's tables (rollback). Re-run with --yes to proceed.");
  process.exit(1);
}
const serviceDb = createDb(service);
const legacyDb = createDb(legacy);
try {
  console.log(JSON.stringify(await exportToLegacy(serviceDb, legacyDb), null, 2));
} catch (error) {
  console.error("mail-service: export failed (nothing was written):", (error as Error).message);
  process.exitCode = 1;
} finally {
  await Promise.all([serviceDb.destroy(), legacyDb.destroy()]);
}
