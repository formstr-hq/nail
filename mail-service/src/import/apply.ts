import type { Knex } from "knex";
import type { ImportPlan, ImportReport } from "./plan.js";

/**
 * Write an import plan into the mail service's database.
 *
 * One transaction under an advisory lock: two imports never interleave, and
 * the lookup endpoints see the directory either before or after a run, never
 * half-way. Re-running with an unchanged backend changes nothing.
 *
 * Rows that came from the backend (`legacy_*` set) follow it:
 * - a domain no longer in the backend is deleted (its addresses keep their
 *   history, with `domain_id` cleared by the foreign key);
 * - an address no longer in the backend, or no longer held there, is revoked
 *   here, holder included.
 * Rows created natively in the mail service (no `legacy_*`) are never touched.
 *
 * Every run is recorded in `import_runs` (outside the transaction, so a
 * failed run is recorded too). The lookup endpoints answer only once a run
 * has succeeded.
 */

export interface ImportOutcome {
  runId: number;
  report: ImportReport;
  changes: {
    domainsUpserted: number;
    domainsDeleted: number;
    addressesUpserted: number;
    addressesRevoked: number;
    holdersReplaced: number;
  };
}

const IMPORT_LOCK = "mail-service:legacy-import";

/** Refuse to write into the backend's own database (it has a `nip05` table). */
export async function assertNotLegacy(target: Knex): Promise<void> {
  if (await target.schema.hasTable("nip05")) {
    throw new Error("import target has a `nip05` table — that is the backend database, refusing to write to it");
  }
}

export async function applyImport(target: Knex, plan: ImportPlan): Promise<ImportOutcome> {
  await assertNotLegacy(target);
  const [run] = await target("import_runs").insert({ status: "running" }).returning("id");

  try {
    const changes = await target.transaction(async (trx) => {
      await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [IMPORT_LOCK]);
      return applyInTransaction(trx, plan);
    });
    await target("import_runs")
      .where({ id: run.id })
      .update({ status: "ok", finished_at: target.fn.now(), report: JSON.stringify({ ...plan.report, changes }) });
    return { runId: run.id, report: plan.report, changes };
  } catch (error) {
    await target("import_runs")
      .where({ id: run.id })
      .update({ status: "failed", finished_at: target.fn.now(), error: (error as Error).message });
    throw error;
  }
}

async function applyInTransaction(trx: Knex.Transaction, plan: ImportPlan): Promise<ImportOutcome["changes"]> {
  const changes = { domainsUpserted: 0, domainsDeleted: 0, addressesUpserted: 0, addressesRevoked: 0, holdersReplaced: 0 };
  const now = trx.fn.now();

  // --- Domains: delete the ones the backend no longer has first, so a domain
  // deleted and registered again (new backend id, same name) can be inserted.
  const plannedDomainIds = plan.domains.map((d) => d.legacy_id);
  changes.domainsDeleted = await trx("domains")
    .whereNotNull("legacy_id")
    .whereNotIn("legacy_id", plannedDomainIds.length ? plannedDomainIds : [-1])
    .del();

  const domainIdByName = new Map<string, number>();
  for (const d of plan.domains) {
    const [row] = await trx("domains")
      .insert({ ...d, updated_at: now })
      .onConflict("legacy_id")
      .merge(["domain", "owner_pubkey", "status", "dns_token", "verified_at", "updated_at"])
      .returning(["id", "domain"]);
    domainIdByName.set(row.domain, row.id);
    changes.domainsUpserted += 1;
  }

  // --- Addresses, phase 1: revoke what is no longer live in the backend
  // BEFORE inserting anything live, so a name that moved to a new backend row
  // never has two live rows at once (the live-name index would refuse it).
  const plannedLive = new Set(plan.addresses.filter((a) => a.live).map((a) => a.legacy_nip05_id));
  const toRevoke: Array<{ id: number }> = await trx("addresses")
    .whereNotNull("legacy_nip05_id")
    .where("status", "active")
    .select("id", "legacy_nip05_id")
    .then((rows: Array<{ id: number; legacy_nip05_id: number }>) => rows.filter((r) => !plannedLive.has(r.legacy_nip05_id)));
  if (toRevoke.length) {
    const ids = toRevoke.map((r) => r.id);
    await trx("addresses").whereIn("id", ids).update({ status: "revoked", revoked_at: now, updated_at: now });
    await trx("address_holders")
      .whereIn("address_id", ids)
      .where("status", "active")
      .update({ status: "revoked", revoked_at: now, updated_at: now });
    changes.addressesRevoked = ids.length;
  }

  // --- Addresses, phase 2: upsert every planned row, then make its holder match.
  for (const a of plan.addresses) {
    const existing = await trx("addresses").where({ legacy_nip05_id: a.legacy_nip05_id }).first("id", "status");
    const fields = {
      local_part: a.local_part,
      domain: a.domain,
      domain_id: domainIdByName.get(a.domain) ?? null,
      status: a.live ? "active" : "revoked",
      updated_at: now,
    };
    let addressId: number;
    if (existing) {
      await trx("addresses")
        .where({ id: existing.id })
        .update({
          ...fields,
          // Keep the original revocation time; clear it if the address is live again.
          ...(a.live ? { revoked_at: null } : existing.status === "active" ? { revoked_at: now } : {}),
        });
      addressId = existing.id;
    } else {
      const [row] = await trx("addresses")
        .insert({ ...fields, legacy_nip05_id: a.legacy_nip05_id, revoked_at: a.live ? null : now })
        .returning("id");
      addressId = row.id;
    }
    changes.addressesUpserted += 1;

    const holders: Array<{ id: number; pubkey: string; status: string }> = await trx("address_holders")
      .where({ address_id: addressId })
      .select("id", "pubkey", "status");
    const liveHolder = holders.find((h) => h.status === "active");
    if (a.live) {
      if (liveHolder?.pubkey === a.pubkey) continue;
      if (liveHolder) {
        await trx("address_holders").where({ id: liveHolder.id }).update({ status: "revoked", revoked_at: now, updated_at: now });
      }
      await trx("address_holders").insert({ address_id: addressId, pubkey: a.pubkey });
      if (liveHolder) changes.holdersReplaced += 1;
    } else {
      if (liveHolder) {
        await trx("address_holders").where({ id: liveHolder.id }).update({ status: "revoked", revoked_at: now, updated_at: now });
      }
      // Keep who held a revoked address, as history.
      if (!holders.some((h) => h.pubkey === a.pubkey)) {
        await trx("address_holders").insert({ address_id: addressId, pubkey: a.pubkey, status: "revoked", revoked_at: now });
      }
    }
  }

  return changes;
}
