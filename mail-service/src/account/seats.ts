import type { Db } from "../db.js";

/**
 * Seats, kept exactly as the backend keeps them (services/seats.ts and
 * models/workspaceSeatPools.ts):
 *
 * - Seats belong to the owner's npub: one pool per owner, shared by all the
 *   domains they own (`seat_pools`).
 * - Each domain also keeps its own `seats_used` counter — what `domain_used`
 *   reports — moved in the same transaction as the pool.
 * - Consuming is a conditional UPDATE (`seats_used < seats_total`), so two
 *   assignments racing for the last seat cannot both win.
 *
 * The import fills `seat_pools` with what the backend reports, including the
 * seed it computes for owners without a stored pool. An owner who first
 * appears here natively starts from the sum of their domains' counters — the
 * same seed the backend would compute when no payments exist.
 */

export interface SeatView {
  total: number;
  used: number;
  available: number;
}

export interface OwnerSeats extends SeatView {
  domains: Array<{ domain: string; used: number }>;
}

function view(row: { seats_total: number; seats_used: number } | undefined): SeatView {
  const total = Number(row?.seats_total ?? 0);
  const used = Number(row?.seats_used ?? 0);
  return { total, used, available: Math.max(0, total - used) };
}

async function seed(db: Db, owner: string): Promise<{ seats_total: number; seats_used: number }> {
  const row = await db("domains")
    .where({ owner_pubkey: owner })
    .select(db.raw("coalesce(sum(seats_total), 0)::int as seats_total"), db.raw("coalesce(sum(seats_used), 0)::int as seats_used"))
    .first();
  return { seats_total: Number(row?.seats_total ?? 0), seats_used: Number(row?.seats_used ?? 0) };
}

/** The owner's pool as the API reports it (without creating one). */
export async function poolView(db: Db, owner: string): Promise<SeatView> {
  const row = await db("seat_pools").where({ owner_pubkey: owner }).first("seats_total", "seats_used");
  return view(row ?? (await seed(db, owner)));
}

/** `GET /api/workspace/seats` and the `seats` of `domains/mine`. */
export async function ownerSeats(db: Db, owner: string): Promise<OwnerSeats> {
  const [pool, domains] = await Promise.all([
    poolView(db, owner),
    db("domains").where({ owner_pubkey: owner }).orderBy("id").select("domain", "seats_used"),
  ]);
  return { ...pool, domains: domains.map((d) => ({ domain: d.domain, used: Number(d.seats_used ?? 0) })) };
}

/** One domain's view: its owner's pool plus its own usage. */
export async function domainSeats(db: Db, domainId: number): Promise<(SeatView & { domain_used: number }) | null> {
  const domain = await db("domains").where({ id: domainId }).first("owner_pubkey", "seats_used");
  if (!domain) return null;
  return { ...(await poolView(db, domain.owner_pubkey)), domain_used: Number(domain.seats_used ?? 0) };
}

/** Store the owner's pool if they have none yet, seeded from their domains' counters. */
export async function ensurePool(trx: Db, owner: string): Promise<void> {
  const s = await seed(trx, owner);
  await trx("seat_pools").insert({ owner_pubkey: owner, ...s }).onConflict("owner_pubkey").ignore();
}

/** Take one seat for an address on this domain. */
export async function consumeSeat(trx: Db, domainId: number): Promise<"ok" | "full" | "no-domain"> {
  const domain = await trx("domains").where({ id: domainId }).first("owner_pubkey");
  if (!domain) return "no-domain";
  await ensurePool(trx, domain.owner_pubkey);
  const updated = await trx("seat_pools")
    .where({ owner_pubkey: domain.owner_pubkey })
    .whereRaw("seats_used < seats_total")
    .increment("seats_used", 1)
    .update({ updated_at: trx.fn.now() });
  if (!updated) return "full";
  await trx("domains").where({ id: domainId }).increment("seats_used", 1).update({ updated_at: trx.fn.now() });
  return "ok";
}

/** Give back `count` seats (never below zero). */
export async function releaseSeats(trx: Db, domainId: number, count: number): Promise<void> {
  if (count <= 0) return;
  const domain = await trx("domains").where({ id: domainId }).first("owner_pubkey");
  if (!domain) return;
  await ensurePool(trx, domain.owner_pubkey);
  await trx("seat_pools")
    .where({ owner_pubkey: domain.owner_pubkey })
    .update({ seats_used: trx.raw("greatest(seats_used - ?, 0)", [count]), updated_at: trx.fn.now() });
  await trx("domains")
    .where({ id: domainId })
    .update({ seats_used: trx.raw("greatest(seats_used - ?, 0)", [count]), updated_at: trx.fn.now() });
}

/**
 * Recount the owner's used seats from the addresses actually held on their
 * domains (after a domain is deleted, its addresses stop counting).
 */
export async function recountOwnerSeats(trx: Db, owner: string): Promise<number> {
  await ensurePool(trx, owner);
  const row = await trx("address_holders as h")
    .join("workspace_members as m", "m.id", "h.member_id")
    .join("domains as d", "d.id", "m.domain_id")
    .where("d.owner_pubkey", owner)
    .where("h.status", "active")
    .count<{ count: string }[]>("h.id as count")
    .first();
  const used = Number(row?.count ?? 0);
  await trx("seat_pools").where({ owner_pubkey: owner }).update({ seats_used: used, updated_at: trx.fn.now() });
  return used;
}
