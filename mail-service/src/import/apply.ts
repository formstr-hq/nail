import type { Knex } from "knex";
import type { ImportPlan, ImportReport } from "./plan.js";
import { termActive } from "../account/seats.js";

/**
 * Write an import plan into the mail service's database.
 *
 * One transaction under an advisory lock: two imports never interleave, and
 * the endpoints see the directory either before or after a run, never half-way.
 * Re-running with an unchanged backend changes nothing.
 *
 * Rows that came from the backend (`legacy_*` set) follow it:
 * - a domain or member no longer in the backend is deleted here;
 * - an address no longer in the backend, or no longer held there, is revoked
 *   here, holder included (its history is kept).
 * Rows created natively in the mail service (no `legacy_*`) are never touched.
 *
 * Every run is recorded in `import_runs` (outside the transaction, so a failed
 * run is recorded too). The lookup endpoints answer only once a run succeeded.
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
    membersUpserted: number;
    membersDeleted: number;
    seatPoolsUpserted: number;
    admins: number;
  };
}

type Changes = ImportOutcome["changes"];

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

const notIn = (ids: number[]) => (ids.length ? ids : [-1]);

async function applyInTransaction(trx: Knex.Transaction, plan: ImportPlan): Promise<Changes> {
  const changes: Changes = {
    domainsUpserted: 0,
    domainsDeleted: 0,
    addressesUpserted: 0,
    addressesRevoked: 0,
    holdersReplaced: 0,
    membersUpserted: 0,
    membersDeleted: 0,
    seatPoolsUpserted: 0,
    admins: 0,
  };
  const now = trx.fn.now();

  // --- Domains. Delete the ones the backend no longer has first, so a domain
  // deleted and registered again (new backend id, same name) can be inserted.
  // Their members go with them (FK cascade); their addresses keep their
  // history with domain_id cleared.
  changes.domainsDeleted = await trx("domains")
    .whereNotNull("legacy_id")
    .whereNotIn("legacy_id", notIn(plan.domains.map((d) => d.legacy_id)))
    .del();

  const domainIdByName = new Map<string, number>();
  const domainIdByLegacy = new Map<number, number>();
  for (const d of plan.domains) {
    // A new active domain needs a term or its addresses would stop resolving.
    // The backend's first paid order is the real anchor; the import does not
    // have it, so use the verification/creation time and let the billing
    // handoff correct it later.
    const termStart =
      d.status === "active" ? (d.verified_at ?? d.created_at ?? new Date()) : null;
    const termEnd = termStart ? new Date(new Date(termStart).getTime() + 365 * 86_400_000) : null;
    const [row] = await trx("domains")
      // The backend's created_at is nullable; ours is not.
      .insert({
        ...d,
        created_at: d.created_at ?? now,
        updated_at: now,
        member_seats_total: d.seats_total,
        address_pack_credits: 0,
        term_started_at: termStart,
        term_expires_at: termEnd,
      })
      .onConflict("legacy_id")
      // Terms, member seats and packs are managed here after the switch. An
      // import must not lower a native purchase.
      .merge(["domain", "owner_pubkey", "status", "dns_token", "verified_at", "updated_at"])
      .returning(["id", "domain"]);
    domainIdByName.set(row.domain, row.id);
    domainIdByLegacy.set(d.legacy_id, row.id);
    changes.domainsUpserted += 1;
  }

  // --- Addresses, phase 1: revoke what is no longer live in the backend
  // BEFORE inserting anything live, so a name that moved to a new backend row
  // never has two live rows at once (the live-name index would refuse it).
  const plannedLive = new Set(plan.addresses.filter((a) => a.live).map((a) => a.legacy_nip05_id));
  const staleLive: Array<{ id: number; legacy_nip05_id: number }> = await trx("addresses")
    .whereNotNull("legacy_nip05_id")
    .where("status", "active")
    .select("id", "legacy_nip05_id");
  const toRevoke = staleLive.filter((r) => !plannedLive.has(r.legacy_nip05_id)).map((r) => r.id);
  if (toRevoke.length) {
    await trx("addresses").whereIn("id", toRevoke).update({ status: "revoked", revoked_at: now, updated_at: now });
    await trx("address_holders")
      .whereIn("address_id", toRevoke)
      .where("status", "active")
      .update({ status: "revoked", revoked_at: now, updated_at: now });
    changes.addressesRevoked = toRevoke.length;
  }

  // --- Addresses, phase 2: upsert every planned row, then make its holder match.
  const addressIdByLegacy = new Map<number, number>();
  const holderIdByAddress = new Map<number, number>();
  for (const a of plan.addresses) {
    const existing = await trx("addresses").where({ legacy_nip05_id: a.legacy_nip05_id }).first("id", "status");
    const fields = {
      local_part: a.local_part,
      domain: a.domain,
      domain_id: domainIdByName.get(a.domain) ?? null,
      status: a.live ? "active" : "revoked",
      wkd_hash: a.wkd_hash,
      pgp_pubkey_b64: a.pgp_pubkey_b64,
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
    addressIdByLegacy.set(a.legacy_nip05_id, addressId);
    changes.addressesUpserted += 1;

    const holders: Array<{ id: number; pubkey: string; status: string; member_id: number | null; legacy_link_id: number | null }> = await trx(
      "address_holders",
    )
      .where({ address_id: addressId })
      .select("id", "pubkey", "status", "member_id", "legacy_link_id");
    const activeHolders = holders.filter((h) => h.status === "active");
    if (a.live) {
      const same = activeHolders.find((h) => h.pubkey === a.pubkey);
      if (same) {
        holderIdByAddress.set(addressId, same.id);
        continue;
      }
      // Replace only the holder this import owns. Native holders added after
      // the switch (a member link, no legacy link) are left in place.
      const replaceable = activeHolders.filter(
        (h) => h.member_id == null || (a.link != null && h.legacy_link_id === a.link.legacy_link_id),
      );
      if (replaceable.length) {
        await trx("address_holders")
          .whereIn("id", replaceable.map((h) => h.id))
          .update({ status: "revoked", is_public: false, revoked_at: now, updated_at: now, legacy_link_id: null });
        changes.holdersReplaced += replaceable.length;
      }
      const previous = holders.find((h) => h.pubkey === a.pubkey);
      const publicHolder = await trx("address_holders")
        .where({ address_id: addressId, status: "active", is_public: true })
        .first("id");
      const isPublic = publicHolder == null;
      if (previous) {
        await trx("address_holders")
          .where({ id: previous.id })
          .update({ status: "active", is_public: isPublic, revoked_at: null, updated_at: now });
        holderIdByAddress.set(addressId, previous.id);
      } else {
        const [h] = await trx("address_holders")
          .insert({ address_id: addressId, pubkey: a.pubkey, status: "active", is_public: isPublic })
          .returning("id");
        holderIdByAddress.set(addressId, h.id);
      }
    } else {
      // The backend revoked the address: every holder goes. The history keeps
      // the holder row that the backend last showed.
      if (activeHolders.length) {
        await trx("address_holders")
          .whereIn("id", activeHolders.map((h) => h.id))
          .update({ status: "revoked", is_public: false, revoked_at: now, updated_at: now });
      }
      const own = holders.find((h) => h.pubkey === a.pubkey);
      if (own) {
        holderIdByAddress.set(addressId, own.id);
      } else {
        const [h] = await trx("address_holders")
          .insert({ address_id: addressId, pubkey: a.pubkey, status: "revoked", revoked_at: now })
          .returning("id");
        holderIdByAddress.set(addressId, h.id);
      }
    }
  }

  // --- Members. Delete the ones the backend no longer has (a pending domain
  // taken over drops the old claimant's row), then upsert the rest.
  changes.membersDeleted = await trx("workspace_members")
    .whereNotNull("legacy_id")
    .whereNotIn("legacy_id", notIn(plan.members.map((m) => m.legacy_id)))
    .del();

  const memberIdByLegacy = new Map<number, number>();
  for (const m of plan.members) {
    const domainId = domainIdByLegacy.get(m.legacy_domain_id);
    if (domainId == null) continue;
    const [row] = await trx("workspace_members")
      .insert({
        legacy_id: m.legacy_id,
        domain_id: domainId,
        pubkey: m.pubkey,
        role: m.role,
        status: m.status,
        address_id: m.legacy_nip05_id != null ? (addressIdByLegacy.get(m.legacy_nip05_id) ?? null) : null,
        invited_by: m.invited_by,
        claimed_at: m.claimed_at,
        revoked_at: m.revoked_at,
        created_at: m.created_at ?? now,
        updated_at: now,
      })
      .onConflict("legacy_id")
      .merge(["domain_id", "pubkey", "role", "status", "address_id", "invited_by", "claimed_at", "revoked_at", "updated_at"])
      .returning("id");
    memberIdByLegacy.set(m.legacy_id, row.id);
    changes.membersUpserted += 1;
  }

  // --- Holder ↔ member links: a workspace address's holder is its member's
  // link (the backend's domain_member_addresses row, whose id the API exposes).
  for (const a of plan.addresses) {
    const holderId = holderIdByAddress.get(addressIdByLegacy.get(a.legacy_nip05_id)!);
    if (holderId == null) continue;
    const link = a.link;
    if (link) {
      // The id is unique: release it from any other holder first.
      await trx("address_holders")
        .where({ legacy_link_id: link.legacy_link_id })
        .whereNot({ id: holderId })
        .update({ legacy_link_id: null });
    }
    await trx("address_holders")
      .where({ id: holderId })
      .update({
        member_id: link ? (memberIdByLegacy.get(link.legacy_member_id) ?? null) : null,
        legacy_link_id: link?.legacy_link_id ?? null,
        claimed_at: link?.claimed_at ?? null,
        // The members list orders a member's addresses by when the link was made.
        ...(link?.created_at ? { created_at: link.created_at } : {}),
      });
  }

  // --- Domain entitlements. The old per-domain `seats_total` becomes member
  // seats. Each domain also gets enough permanent address credits to cover
  // the addresses it already has, so an import never puts a live address over
  // capacity. Existing native packs are never lowered.
  for (const d of plan.domains) {
    const domainId = domainIdByLegacy.get(d.legacy_id);
    if (domainId == null) continue;
    const [members, addresses, current] = await Promise.all([
      trx("workspace_members")
        .where({ domain_id: domainId, status: "active" })
        .count<{ count: string }[]>("id as count")
        .first(),
      trx("addresses")
        .where({ domain_id: domainId, status: "active" })
        .count<{ count: string }[]>("id as count")
        .first(),
      trx("domains").where({ id: domainId }).first("member_seats_total", "address_pack_credits", "term_expires_at"),
    ]);
    const addressCount = Number(addresses?.count ?? 0);
    const used = termActive(current?.term_expires_at) ? Number(members?.count ?? 0) : 0;
    const total = Math.max(Number(current?.member_seats_total ?? 0), d.seats_total);
    const credits = Math.max(
      Number(current?.address_pack_credits ?? 0),
      Math.max(0, addressCount - 2 * used),
    );
    await trx("domains").where({ id: domainId }).update({
      member_seats_total: total,
      address_pack_credits: credits,
      seats_total: total,
      seats_used: used,
      updated_at: now,
    });
  }

  // Operators: the backend's set, replaced as a whole.
  await trx("admins").where({ source: "legacy" }).del();
  if (plan.admins.length) {
    await trx("admins").insert(plan.admins.map((pubkey) => ({ pubkey, source: "legacy" }))).onConflict("pubkey").ignore();
  }
  changes.admins = plan.admins.length;

  return changes;
}
