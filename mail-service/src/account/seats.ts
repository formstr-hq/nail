import type { Db } from "../db.js";

/**
 * Domain-scoped entitlements.
 *
 * - A member seat is one active `workspace_members` row on one domain.
 * - The domain's `member_seats_total` is the number of paid seats. A prepaid
 *   seat can be assigned without another payment; beyond that the backend
 *   sells a pro-rata seat and calls the internal member route.
 * - Each active member seat adds two address credits to its own domain.
 * - Address packs add permanent credits to one domain.
 * - The domain term is one year. Addresses only resolve while the term is
 *   active. An expired term does not delete rows.
 *
 * All counts are derived from the rows, so a counter cannot drift. The legacy
 * `domains.seats_total` / `seats_used` columns are kept in step for older
 * clients and for the rollback export.
 */

export interface TermView {
  started_at: Date | string | null;
  expires_at: Date | string | null;
  active: boolean;
}

export interface MemberSeatView {
  total: number;
  used: number;
  available: number;
}

export interface AddressCreditView {
  used: number;
  capacity: number;
  included: number;
  bought: number;
}

export interface DomainEntitlements {
  term: TermView;
  member_seats: MemberSeatView;
  addresses: AddressCreditView;
  /** Active member rows to renew, regardless of whether the term has expired. */
  members_to_renew: number;
}

export interface DomainSeats extends MemberSeatView, DomainEntitlements {
  /** This domain's member usage, the old `domain_used` field. */
  domain_used: number;
}

export interface OwnerDomainSeats extends MemberSeatView, DomainEntitlements {
  domain: string;
}

export interface OwnerSeats extends MemberSeatView {
  domains: OwnerDomainSeats[];
}

/** A term is active when it has an end and that end is still in the future. */
export function termActive(expiresAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!expiresAt) return false;
  const expires = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  return Number.isFinite(expires.getTime()) && expires.getTime() > now.getTime();
}

function termView(startedAt: Date | string | null, expiresAt: Date | string | null, now = new Date()): TermView {
  return { started_at: startedAt, expires_at: expiresAt, active: termActive(expiresAt, now) };
}

const n = (value: unknown) => Number(value ?? 0);

interface DomainCountsRow {
  id: number;
  domain: string;
  term_started_at: Date | null;
  term_expires_at: Date | null;
  member_seats_total: number;
  address_pack_credits: number;
  members_used: number | string;
  members_renewable: number | string;
  addresses_used: number | string;
}

function countsQuery(db: Db) {
  return db("domains as d").select(
    "d.id",
    "d.domain",
    "d.term_started_at",
    "d.term_expires_at",
    "d.member_seats_total",
    "d.address_pack_credits",
    db.raw(
      "(select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active' and d.term_expires_at > now())::int as members_used",
    ),
    db.raw(
      "(select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active')::int as members_renewable",
    ),
    db.raw(
      "(select count(*) from addresses a where a.domain_id = d.id and a.status = 'active')::int as addresses_used",
    ),
  );
}

function entitlementsOf(row: DomainCountsRow): DomainEntitlements {
  const used = n(row.members_used);
  const total = n(row.member_seats_total);
  const included = 2 * used;
  const bought = n(row.address_pack_credits);
  return {
    term: termView(row.term_started_at, row.term_expires_at),
    member_seats: { total, used, available: Math.max(0, total - used) },
    addresses: {
      used: n(row.addresses_used),
      capacity: included + bought,
      included,
      bought,
    },
    members_to_renew: n(row.members_renewable),
  };
}

/** One domain's term, member seats and address credits. Null when absent. */
export async function domainEntitlements(db: Db, domainId: number): Promise<DomainEntitlements | null> {
  const row = await countsQuery(db).where("d.id", domainId).first<DomainCountsRow>();
  return row ? entitlementsOf(row) : null;
}

/** The old `domainSeats` shape plus the new fields. Null when absent. */
export async function domainSeats(db: Db, domainId: number): Promise<DomainSeats | null> {
  const row = await countsQuery(db).where("d.id", domainId).first<DomainCountsRow>();
  if (!row) return null;
  const e = entitlementsOf(row);
  return { ...e.member_seats, domain_used: e.member_seats.used, ...e };
}

/** The owner's domains, one row each. The aggregate keeps the old shape. */
export async function ownerSeats(db: Db, owner: string): Promise<OwnerSeats> {
  const rows = await countsQuery(db).where("d.owner_pubkey", owner).orderBy("d.id");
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

export type SeatResult = "ok" | "full" | "no-domain" | "no-term";

/** Take a prepaid member seat on this domain, if one is free. */
export async function consumeMemberSeat(trx: Db, domainId: number): Promise<SeatResult> {
  const row = await lockDomain(trx, domainId);
  if (!row) return "no-domain";
  if (!termActive(row.term_expires_at)) return "no-term";
  const used = n(row.members_used);
  if (used >= n(row.member_seats_total)) return "full";
  return "ok";
}

/** Take one address credit on this domain, if the domain has capacity. */
export async function consumeAddressCredit(trx: Db, domainId: number): Promise<SeatResult> {
  const row = await lockDomain(trx, domainId);
  if (!row) return "no-domain";
  if (!termActive(row.term_expires_at)) return "no-term";
  const included = 2 * n(row.members_used);
  const capacity = included + n(row.address_pack_credits);
  if (n(row.addresses_used) >= capacity) return "full";
  return "ok";
}

/** Keep the legacy per-domain counters in step with the derived counts. */
export async function syncDomainCounters(trx: Db, domainId: number): Promise<number> {
  const row = await trx("domains").where({ id: domainId }).first("member_seats_total", "term_expires_at");
  if (!row) return 0;
  const members = termActive(row.term_expires_at)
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
