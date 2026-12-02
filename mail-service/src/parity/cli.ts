import { createDb } from "../db.js";
import { askHttp, buildProbes, describeProbe, runProbes } from "./compare.js";

/**
 * `pnpm parity` — compare a running backend with a running mail service.
 *
 *   BACKEND_URL           e.g. http://127.0.0.1:5000 (the backend's API)
 *   SERVICE_URL           e.g. http://127.0.0.1:5070 (this service)
 *   DATABASE_URL          this service's database, read for the list of names to probe
 *   PLATFORM_DOMAINS      as configured for both (default mailstr.app)
 *   DOMAIN_DIRECTORY_KEY  if the directory endpoints require it
 *   PARITY_CONCURRENCY    parallel probes (default 4; keep it low against production)
 *
 * Read-only on both sides: only GETs. Exits 1 on any difference.
 */
const backendUrl = process.env.BACKEND_URL?.replace(/\/$/, "");
const serviceUrl = process.env.SERVICE_URL?.replace(/\/$/, "");
const databaseUrl = process.env.DATABASE_URL;
if (!backendUrl || !serviceUrl || !databaseUrl) {
  console.error("Set BACKEND_URL, SERVICE_URL and DATABASE_URL.");
  process.exit(1);
}
const directoryKey = process.env.DOMAIN_DIRECTORY_KEY ?? "";
const concurrency = Math.max(1, Number(process.env.PARITY_CONCURRENCY ?? 4));
const platformDomains = (process.env.PLATFORM_DOMAINS ?? "mailstr.app")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

const db = createDb(databaseUrl);
try {
  const addresses = await db("addresses").select("local_part", "domain", "wkd_hash");
  const domains = (await db("domains").select("domain")).map((r: { domain: string }) => r.domain);
  // Rows the last import skipped or demoted still exist in the backend: probe
  // them too, in the spelling the backend stored.
  const lastRun = await db("import_runs").where({ status: "ok" }).orderBy("id", "desc").first("report");
  const report = (lastRun?.report ?? {}) as { skipped?: Array<{ row: string }> };
  const extraAddresses = (report.skipped ?? []).map((s) => s.row).filter((r) => r.includes("@"));

  const probes = buildProbes({ addresses, extraAddresses, domains, platformDomains });
  const results = await runProbes(
    probes,
    (side, probe) => askHttp(side === "backend" ? backendUrl : serviceUrl, probe, directoryKey),
    concurrency,
  );

  const diffs = results.filter((r) => r.verdict === "diff");
  const notes = results.filter((r) => r.verdict === "note");
  for (const r of notes) console.log(`NOTE  ${describeProbe(r.probe)} — ${r.why}`);
  for (const r of diffs) {
    console.log(
      `DIFF  ${describeProbe(r.probe)}\n      backend: ${JSON.stringify(r.backend)}\n      service: ${JSON.stringify(r.service)}`,
    );
  }
  console.log(`\nparity: ${results.length} probes, ${results.length - diffs.length - notes.length} match, ${notes.length} notes, ${diffs.length} differences`);
  process.exitCode = diffs.length ? 1 : 0;
} catch (error) {
  console.error("mail-service: parity failed:", (error as Error).message);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
