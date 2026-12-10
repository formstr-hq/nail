import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db.js";
import { migrateLatest } from "./migrate.js";

const config = loadConfig();
if (config.authHosts.length === 0) {
  console.warn(
    "mail-service: AUTH_HOSTS is empty; NIP-98 requests forwarded by the backend will be rejected (401)",
  );
}
const db = createDb(config.databaseUrl);
// Additive migrations only, so running them on start is safe for a rolling
// restart; the first instance to start applies them under knex's lock.
await migrateLatest(db);

const server = createApp(db, config).listen(config.port, () => {
  console.log(`mail-service: listening on :${config.port}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => void db.destroy().then(() => process.exit(0)));
  });
}
