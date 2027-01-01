import type { Db } from "../db.js";

/**
 * Domain-scoped entitlements.
 *
 * User seats and aliases are sold separately and counted per domain:
 * - a user seat is one active `workspace_members` row on the domain;
 * - an alias is one active `addresses` row on the domain (shared addresses
 *   still use one alias).
 * Seats and aliases are one-time purchases with no term or pro-rata charge.
 *
 * All counts are derived from the rows, so a counter cannot drift. The legacy
 * `domains.seats_total` / `seats_used` columns are kept in step for older
 * clients and for the rollback export.
 */

export interface MemberSeatView {
  total: number;
  used: number;
  available: number;
}

export interface AliasView {
  total: number;
  used: number;
  available: number;
}

export interface DomainEntitlements {
  member_seats: MemberSeatView;
  aliases: AliasView;
  /** True only for a fresh domain with no prior seats, aliases, or carts. */
  first_purchase: boolean;
}

export interface DomainSeats extends MemberSeatView, DomainEntitlements {
  /** Alias usage on this domain, kept as the old `domain_used` field. */
  domain_used: number;
}

export interface OwnerDomainSeats extends MemberSeatView, DomainEntitlements {
  domain: string;
}

export interface OwnerSeats extends MemberSeatView {
  domains: OwnerDomainSeats[];
}

const n = (value: unknown) => Number(value ?? 0);

interface DomainCountsRow {
  id: number;
  domain: string;
  status: string;
  member_seats_total: number;
  alias_credits_total: number;
  first_purchase: boolean;
  members_used: number | string;
  addresses_used: number | string;
}

export function countsQuery(db: Db) {
  return db("domains as d").select(
    "d.id",
    "d.domain",
    "d.status",
    "d.member_seats_total",
    "d.alias_credits_total",
    db.raw(
      `(not exists (select 1 from workspace_order_credits c where c.domain_id = d.id)
        and d.member_seats_total = 0
        and d.alias_credits_total = 0
        and coalesce(d.seats_total, 0) = 0
        and not exists (select 1 from addresses a where a.domain_id = d.id and a.status = 'active'))::boolean as first_purchase`,
    ),
    db.raw(
      "(case when d.status = 'active' then (select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active') else 0 end)::int as members_used",
    ),
    db.raw(
      "(select count(*) from addresses a where a.domain_id = d.id and a.status = 'active')::int as addresses_used",
    ),
  );
}

function entitlementsOf(row: DomainCountsRow): DomainEntitlements {
  const seatsUsed = n(row.members_used);
  const seatsTotal = n(row.member_seats_total);
  const aliasesUsed = n(row.addresses_used);
  const aliasesTotal = n(row.alias_credits_total);
  return {
    member_seats: {
      total: seatsTotal,
      used: seatsUsed,
      available: Math.max(0, seatsTotal - seatsUsed),
    },
    aliases: {
      total: aliasesTotal,
      used: aliasesUsed,
      available: Math.max(0, aliasesTotal - aliasesUsed),
    },
    first_purchase: Boolean(row.first_purchase),
  };
}

/** One domain's user seats and aliases. Null when absent. */
export async function domainEntitlements(db: Db, domainId: number): Promise<DomainEntitlements | null> {
  const row = await countsQuery(db).where("d.id", domainId).first<DomainCountsRow>();
  return row ? entitlementsOf(row) : null;
}

/** The old `domainSeats` shape plus the new fields. Null when absent. */
export async function domainSeats(db: Db, domainId: number): Promise<DomainSeats | null> {
  const row = await countsQuery(db).where("d.id", domainId).first<DomainCountsRow>();
  if (!row) return null;
  const e = entitlementsOf(row);
  return { ...e.member_seats, domain_used: e.aliases.used, ...e };
}

/**
 * Domains the caller owns or actively administers, one row each. Keeping the
 * old `ownerSeats` name preserves the response shape; an admin sees the
 * domains they can manage as well as their own.
 */
export async function ownerSeats(db: Db, pubkey: string): Promise<OwnerSeats> {
  const rows = await countsQuery(db)
    .where((q) => {
      q.where("d.owner_pubkey", pubkey).orWhereExists(
        db("workspace_members as m")
          .select(db.raw("1"))
          .whereRaw("m.domain_id = d.id")
          .where({ "m.pubkey": pubkey, "m.status": "active" })
          .whereIn("m.role", ["owner", "admin"]),
      );
    })
    .orderBy("d.id");
  const domains: OwnerDomainSeats[] = rows.map((row) => {
    const e = entitlementsOf(row);
    return { domain: row.domain, ...e.member_seats, ...e };
  });
  const total = domains.reduce((sum, d) => sum + d.total, 0);
  const used = domains.reduce((sum, d) => sum + d.used, 0);
  return { total, used, available: Math.max(0, total - used), domains };
}

/** Lock the domain row so two assignments cannot both pass the last seat. */
export async function lockDomain(
  trx: Db,
  domainId: number,
): Promise<DomainCountsRow | undefined> {
  return countsQuery(trx).where("d.id", domainId).forUpdate().first<DomainCountsRow>();
}

export type SeatResult = "ok" | "full" | "no-domain";

/** Take a prepaid user seat on this domain, if one is free. */
export async function consumeMemberSeat(trx: Db, domainId: number): Promise<SeatResult> {
  const row = await lockDomain(trx, domainId);
  if (!row) return "no-domain";
  if (n(row.members_used) >= n(row.member_seats_total)) return "full";
  return "ok";
}

/** Take one alias credit on this domain, if the domain has capacity. */
export async function consumeAliasCredit(trx: Db, domainId: number): Promise<SeatResult> {
  const row = await lockDomain(trx, domainId);
  if (!row) return "no-domain";
  if (n(row.addresses_used) >= n(row.alias_credits_total)) return "full";
  return "ok";
}

/** Keep the legacy per-domain counters in step with the derived counts. */
export async function syncDomainCounters(trx: Db, domainId: number): Promise<number> {
  const row = await trx("domains").where({ id: domainId }).first("member_seats_total", "status");
  if (!row) return 0;
  const members =
    row.status === "active"
      ? await trx("workspace_members")
          .where({ domain_id: domainId, status: "active" })
          .count<{ count: string }[]>("id as count")
          .first()
      : undefined;
  const used = n(members?.count);
  await trx("domains")
    .where({ id: domainId })
    .update({ seats_used: used, seats_total: n(row.member_seats_total), updated_at: trx.fn.now() });
  return used;
}

/** Does this pubkey already hold an active member seat on the domain? */
export async function hasMemberSeat(db: Db, domainId: number, pubkey: string): Promise<boolean> {
  const row = await db("workspace_members")
    .where({ domain_id: domainId, pubkey, status: "active" })
    .first("id");
  return Boolean(row);
}
