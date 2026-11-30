import type { Knex } from "knex";

/**
 * Has the directory ever been loaded?
 *
 * Until an import has succeeded the tables are empty, and every lookup would
 * answer "not found" — which the bridge turns into a permanent bounce. So the
 * lookup endpoints answer 503 instead (the bridge retries later) until the
 * first successful import. Once true it stays true for the life of the
 * process: a later failed import leaves the last good data in place.
 */
export function readiness(db: Knex): () => Promise<boolean> {
  let ready = false;
  return async () => {
    if (ready) return true;
    const run = await db("import_runs").where({ status: "ok" }).first("id");
    ready = Boolean(run);
    return ready;
  };
}
