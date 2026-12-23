import type { Knex } from "knex";
import { exposeId } from "../account/ids.js";
import type { Db } from "../db.js";

/**
 * The rollback path: write the mail service's state back into the backend's
 * tables, so the backend can take over again without losing anything written
 * since the switch. Run once, during a rollback, with a role that may write
 * the backend's NIP-05 / workspace tables; then redeploy the backend that
 * reads its own tables.
 *
 * It is the inverse of the import, in the backend's own model:
 * - every row keeps the id the API has been handing out (imported rows their
 *   backend id, native rows theirs), so clients holding any id keep working;
 * - a revoked workspace address is a `nip05` row whose link is revoked (what
 *   the backend reads as "not held"); where a revoked name was given out
 *   again, the dead row is removed, as the backend's own assign does;
 * - a revoked address with no member link (a platform name that disappeared)
 *   is removed: the backend has no other way to say "revoked";
 * - domains and members the account API deleted are deleted (export_tombstones);
 *   nothing else the mail service does not know is touched (e.g. rows the
 *   import skipped as invalid);
 * - the backend's id sequences move past the highest id written, so it never
 *   issues an id the mail service already handed out.
 *
 * One transaction on the backend database: all of it is written, or none.
 */

export interface ExportReport {
  domains: { upserted: number; deleted: number };
  nip05: { upserted: number; deleted: number };
  members: { upserted: number; deleted: number };
  links: number;
  seatPools: number;
}

/** Remember a deletion for the rollback export. */
export async function recordTombstone(db: Db, table: "domains" | "domain_members", exposedId: number): Promise<void> {
  await db("export_tombstones").insert({ table_name: table, exposed_id: exposedId }).onConflict(["table_name", "exposed_id"]).ignore();
}

export async function exportToLegacy(service: Knex, legacy: Knex): Promise<ExportReport> {
  if (!(await legacy.schema.hasTable("nip05"))) {
    throw new Error("export target has no `nip05` table — is it the backend database?");
  }
  if (await service.schema.hasTable("nip05")) {
    throw new Error("export source has a `nip05` table — that is the backend database, not the mail service");
  }

  // The mail service, as one consistent snapshot.
  const state = await service.transaction(
    async (trx) => {
      await trx.raw("set transaction isolation level repeatable read read only");
      return {
        domains: await trx("domains").select("*"),
        addresses: await trx("addresses").select("*"),
        holders: await trx("address_holders").orderBy("created_at").orderBy("id").select("*"),
        members: await trx("workspace_members").select("*"),
        tombstones: await trx("export_tombstones").select("table_name", "exposed_id"),
      };
    },
    { readOnly: true },
  );

  const domainId = new Map<number, number>(state.domains.map((d) => [d.id, exposeId(d.legacy_id, d.id)]));
  const addressId = new Map<number, number>(state.addresses.map((a) => [a.id, exposeId(a.legacy_nip05_id, a.id)]));
  const memberId = new Map<number, number>(state.members.map((m) => [m.id, exposeId(m.legacy_id, m.id)]));

  // The backend's `nip05` row carries one pubkey. Prefer the public holder.
  // Other holders of a shared address cannot be represented there; the
  // rollback keeps the public one, and the rest have to be re-created by hand.
  const holderOf = new Map<number, (typeof state.holders)[number]>();
  for (const h of state.holders) {
    const current = holderOf.get(h.address_id);
    if (!current) {
      holderOf.set(h.address_id, h);
      continue;
    }
    if (h.is_public && !current.is_public) holderOf.set(h.address_id, h);
    else if (!h.is_public && !current.is_public && current.status !== "active" && h.status === "active") {
      holderOf.set(h.address_id, h);
    }
  }

  // The owner-level pool is derived: the backend still reads a single pool per
  // owner, while the mail service counts member seats per domain.
  const pools = new Map<string, { owner_pubkey: string; seats_total: number; seats_used: number }>();
  for (const d of state.domains) {
    const p = pools.get(d.owner_pubkey) ?? { owner_pubkey: d.owner_pubkey, seats_total: 0, seats_used: 0 };
    p.seats_total += Number(d.member_seats_total ?? 0);
    p.seats_used += Number(d.seats_used ?? 0);
    pools.set(d.owner_pubkey, p);
  }

  // A revoked address survives only as a workspace address (it has a member
  // link) whose name was not given out again — and only the most recent one
  // per name, since the backend allows one row per (nip05, domain).
  const nameOf = (a: (typeof state.addresses)[number]) => `${a.local_part}@${a.domain}`;
  const liveNames = new Set(state.addresses.filter((a) => a.status === "active").map(nameOf));
  const latestRevoked = new Map<string, number>();
  for (const a of state.addresses) {
    if (a.status !== "revoked" || holderOf.get(a.id)?.member_id == null) continue;
    const prev = state.addresses.find((x) => x.id === latestRevoked.get(nameOf(a)));
    const newer = !prev || Number(new Date(a.revoked_at ?? a.updated_at)) > Number(new Date(prev.revoked_at ?? prev.updated_at)) || (Number(new Date(a.revoked_at ?? a.updated_at)) === Number(new Date(prev.revoked_at ?? prev.updated_at)) && a.id > prev.id);
    if (newer) latestRevoked.set(nameOf(a), a.id);
  }
  const keep = (a: (typeof state.addresses)[number]) =>
    a.status === "active" || (!liveNames.has(nameOf(a)) && latestRevoked.get(nameOf(a)) === a.id);
  const kept = state.addresses.filter((a) => holderOf.has(a.id) && keep(a));
  const droppedIds = state.addresses.filter((a) => !keep(a)).map((a) => addressId.get(a.id)!);
  const keptIds = new Set(kept.map((a) => addressId.get(a.id)!));

  const gone = (table: string) => state.tombstones.filter((t) => t.table_name === table).map((t) => t.exposed_id);

  const report: ExportReport = {
    domains: { upserted: 0, deleted: 0 },
    nip05: { upserted: 0, deleted: 0 },
    members: { upserted: 0, deleted: 0 },
    links: 0,
    seatPools: 0,
  };

  await legacy.transaction(async (trx) => {
    // Deletions first: a domain's members and links cascade in the backend.
    const goneDomains = gone("domains").filter((id) => ![...domainId.values()].includes(id));
    if (goneDomains.length) report.domains.deleted = await trx("domains").whereIn("id", goneDomains).del();
    const goneMembers = gone("domain_members").filter((id) => ![...memberId.values()].includes(id));
    if (goneMembers.length) report.members.deleted = await trx("domain_members").whereIn("id", goneMembers).del();
    // Dead twins and vanished platform names, so (nip05, domain) has room.
    if (droppedIds.length) report.nip05.deleted = await trx("nip05").whereIn("id", droppedIds).del();

    for (const d of state.domains) {
      await trx("domains")
        .insert({
          id: domainId.get(d.id),
          domain: d.domain,
          owner_pubkey: d.owner_pubkey,
          status: d.status,
          dns_token: d.dns_token,
          verified_at: d.verified_at,
          seats_total: d.member_seats_total,
          seats_used: d.seats_used,
          created_at: d.created_at,
          updated_at: d.updated_at,
        })
        .onConflict("id")
        .merge(["domain", "owner_pubkey", "status", "dns_token", "verified_at", "seats_total", "seats_used", "updated_at"]);
      report.domains.upserted += 1;
    }

    for (const a of kept) {
      await trx("nip05")
        .insert({
          id: addressId.get(a.id),
          pubkey: holderOf.get(a.id)!.pubkey,
          nip05: a.local_part,
          domain: a.domain,
          wkd_hash: a.wkd_hash,
          pgp_pubkey_b64: a.pgp_pubkey_b64,
        })
        .onConflict("id")
        .merge(["pubkey", "nip05", "domain", "wkd_hash", "pgp_pubkey_b64"]);
      report.nip05.upserted += 1;
    }

    for (const m of state.members) {
      const primary = m.address_id != null ? addressId.get(m.address_id) : undefined;
      await trx("domain_members")
        .insert({
          id: memberId.get(m.id),
          domain_id: domainId.get(m.domain_id),
          pubkey: m.pubkey,
          role: m.role,
          status: m.status,
          nip05_id: primary != null && keptIds.has(primary) ? primary : null,
          invited_by: m.invited_by,
          claimed_at: m.claimed_at,
          revoked_at: m.revoked_at,
          created_at: m.created_at,
          updated_at: m.updated_at,
        })
        .onConflict("id")
        .merge(["domain_id", "pubkey", "role", "status", "nip05_id", "invited_by", "claimed_at", "revoked_at", "updated_at"]);
      report.members.upserted += 1;
    }

    // One link per kept workspace address (the backend allows one per nip05 row).
    for (const a of kept) {
      const holder = holderOf.get(a.id)!;
      if (holder.member_id == null || !memberId.has(holder.member_id)) continue;
      const nip05Id = addressId.get(a.id)!;
      const linkId = exposeId(holder.legacy_link_id, holder.id);
      await trx("domain_member_addresses").where({ nip05_id: nip05Id }).whereNot({ id: linkId }).del();
      await trx("domain_member_addresses")
        .insert({
          id: linkId,
          member_id: memberId.get(holder.member_id),
          nip05_id: nip05Id,
          status: holder.status === "active" && a.status === "active" ? "active" : "revoked",
          claimed_at: holder.claimed_at,
          revoked_at: holder.revoked_at,
          created_at: holder.created_at,
          updated_at: holder.updated_at,
        })
        .onConflict("id")
        .merge(["member_id", "nip05_id", "status", "claimed_at", "revoked_at", "updated_at"]);
      report.links += 1;
    }

    for (const p of pools.values()) {
      await trx("workspace_seat_pools")
        .insert({ owner_pubkey: p.owner_pubkey, seats_total: p.seats_total, seats_used: p.seats_used })
        .onConflict("owner_pubkey")
        .merge(["seats_total", "seats_used"]);
      report.seatPools += 1;
    }

    // Sequences past every id now in each table.
    for (const table of ["domains", "nip05", "domain_members", "domain_member_addresses"]) {
      await trx.raw(`select setval(pg_get_serial_sequence(?, 'id'), (select coalesce(max(id), 0) + 1 from ??), false)`, [
        table,
        table,
      ]);
    }
  });

  return report;
}
