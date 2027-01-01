import { nip19 } from "nostr-tools";
import type { Db } from "../db.js";

/**
 * A workspace cart: the users and aliases an admin is assigning before paying.
 *
 * The cart is a snapshot carried by the backend order and applied only once
 * the invoice is fulfilled. Validation and application live here so the direct
 * "apply using prepaid capacity" route and the backend hand-off share the
 * same rules.
 */

const PUBKEY_RE = /^[0-9a-f]{64}$/;
const LOCAL_PART_RE = /^[a-z0-9._-]+$/;

export type MemberRole = "member" | "admin" | "owner";

export interface CartMember {
  pubkey: string;
  role: MemberRole;
}

export interface CartAlias {
  localPart: string;
  holders: string[];
}

export interface WorkspaceCart {
  members: CartMember[];
  aliases: CartAlias[];
}

export class CartError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePubkey(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function npubMismatch(localPart: string, pubkey: string): boolean {
  const local = localPart.split("+")[0].trim().toLowerCase();
  if (!local.startsWith("npub1")) return false;
  try {
    const decoded = nip19.decode(local);
    return decoded.type !== "npub" || decoded.data !== pubkey;
  } catch {
    return true;
  }
}

/** Validate the shape and normalize a cart payload from a request. */
export function normalizeWorkspaceCart(raw: unknown): WorkspaceCart {
  if (raw == null) return { members: [], aliases: [] };
  if (!isRecord(raw)) throw new CartError(400, "cart must be an object");

  const rawMembers = raw.members ?? [];
  const rawAliases = raw.aliases ?? [];
  if (!Array.isArray(rawMembers)) throw new CartError(400, "cart.members must be a list");
  if (!Array.isArray(rawAliases)) throw new CartError(400, "cart.aliases must be a list");

  const members: CartMember[] = [];
  const seenMembers = new Set<string>();
  for (const entry of rawMembers) {
    if (!isRecord(entry)) throw new CartError(400, "Each cart member must be an object");
    const pubkey = normalizePubkey(entry.pubkey);
    if (!PUBKEY_RE.test(pubkey)) throw new CartError(400, "A valid hex pubkey is required");
    if (seenMembers.has(pubkey)) throw new CartError(400, "A member is listed twice in the cart");
    seenMembers.add(pubkey);
    const role: MemberRole =
      entry.role === "owner" ? "owner" : entry.role === "admin" ? "admin" : "member";
    members.push({ pubkey, role });
  }

  const aliases: CartAlias[] = [];
  const seenAliases = new Set<string>();
  for (const entry of rawAliases) {
    if (!isRecord(entry)) throw new CartError(400, "Each cart alias must be an object");
    const localPart = String(entry.localPart ?? entry.local_part ?? entry.name ?? "")
      .trim()
      .toLowerCase();
    if (!LOCAL_PART_RE.test(localPart)) {
      throw new CartError(400, "A valid local part (a-z, 0-9, . _ -) is required");
    }
    if (seenAliases.has(localPart)) throw new CartError(400, "An alias is listed twice in the cart");
    seenAliases.add(localPart);

    const rawHolders = entry.holders ?? (entry.pubkey != null ? [entry.pubkey] : []);
    if (!Array.isArray(rawHolders) || rawHolders.length === 0) {
      throw new CartError(400, "At least one holder is required");
    }
    const holders = [...new Set(rawHolders.map(normalizePubkey))];
    if (holders.some((pubkey) => !PUBKEY_RE.test(pubkey))) {
      throw new CartError(400, "A valid hex pubkey is required");
    }
    for (const pubkey of holders) {
      if (npubMismatch(localPart, pubkey)) {
        throw new CartError(400, "This address is an npub and can only be registered by that npub's owner.");
      }
    }
    aliases.push({ localPart, holders });
  }

  return { members, aliases };
}

export interface WorkspaceDomainRow {
  id: number;
  domain: string;
  status: string;
  owner_pubkey: string;
  member_seats_total: number;
  alias_credits_total: number;
  seats_total?: number;
}

export interface CartPlan {
  cart: WorkspaceCart;
  /** New unique user seats the cart adds, plus the owner's first seat on validation. */
  neededSeats: number;
  /** New unique aliases the cart adds. */
  neededAliases: number;
  activeMemberPubkeys: string[];
}

/**
 * Check a cart against the domain's current members/addresses.
 *
 * Pricing is per **new unique user and unique alias in the cart**:
 * - a fresh domain's first cart must include an alias (the owner's seat is
 *   included automatically);
 * - later carts, and carts on migrated domains with existing seats/aliases,
 *   may add any number of users or aliases (including only one kind) and are
 *   charged for each new unique entry;
 * - an existing active member/alias is rejected as a duplicate rather than
 *   charged again.
 *
 * `validate` mode enforces the first-cart minimum and the owner's first seat;
 * `apply` mode only checks that a paid order covers the cart's new entries, so
 * a payment already taken for a capacity-only purchase (e.g. a store pack)
 * is not retroactively refused.
 */
export async function planWorkspaceCart(
  db: Db,
  domain: WorkspaceDomainRow,
  rawCart: unknown,
  purchase: { seats: number; aliases: number } | null = null,
  options: { mode?: "validate" | "apply" } = {},
): Promise<CartPlan> {
  const cart = normalizeWorkspaceCart(rawCart);
  const mode = options.mode ?? "validate";

  const activeMembers: Array<{ pubkey: string; status: string }> = await db("workspace_members")
    .where({ domain_id: domain.id, status: "active" })
    .select("pubkey", "status");
  const activeMemberPubkeys = activeMembers.map((m) => m.pubkey);
  const activeSet = new Set(activeMemberPubkeys);

  for (const member of cart.members) {
    if (activeSet.has(member.pubkey)) {
      throw new CartError(400, "This member is already active on the domain", "member_exists");
    }
    // A revoked member may be re-added, but not while another pending row
    // holds the same (domain, pubkey) uniqueness key unexpectedly.
    const existing = await db("workspace_members")
      .where({ domain_id: domain.id, pubkey: member.pubkey })
      .first("status");
    if (existing && existing.status === "invited") {
      throw new CartError(409, "This member has a pending invitation", "member_invited");
    }
  }

  const memberSet = new Set([...activeMemberPubkeys, ...cart.members.map((m) => m.pubkey)]);
  for (const alias of cart.aliases) {
    for (const holder of alias.holders) {
      if (!memberSet.has(holder)) {
        throw new CartError(400, "Every holder must be an active member of this domain");
      }
    }
    const taken = await db("addresses")
      .where({ local_part: alias.localPart, domain: domain.domain, status: "active" })
      .first("id");
    if (taken) throw new CartError(409, "Address is already taken", "address_taken");
  }

  const newSeats = cart.members.length;
  const newAliases = cart.aliases.length;

  let firstPurchase = false;
  if (mode === "validate") {
    const [credits, activeAddresses] = await Promise.all([
      db("workspace_order_credits")
        .where({ domain_id: domain.id })
        .count<{ count: string }[]>("id as count")
        .first(),
      db("addresses")
        .where({ domain_id: domain.id, status: "active" })
        .count<{ count: string }[]>("id as count")
        .first(),
    ]);
    firstPurchase =
      Number(credits?.count ?? 0) === 0 &&
      Number(domain.member_seats_total ?? 0) === 0 &&
      Number(domain.alias_credits_total ?? 0) === 0 &&
      Number(domain.seats_total ?? 0) === 0 &&
      Number(activeAddresses?.count ?? 0) === 0;
  }
  const firstOwnerSeat =
    mode === "validate" && firstPurchase && activeSet.has(domain.owner_pubkey) ? 1 : 0;
  const neededSeats = newSeats + firstOwnerSeat;
  const neededAliases = newAliases;

  if (mode === "validate" && firstPurchase) {
    if (neededSeats < 1) {
      throw new CartError(400, "A user seat is needed to continue", "first_cart_minimum");
    }
    if (neededAliases < 1) {
      throw new CartError(400, "An alias is needed to continue", "first_cart_minimum");
    }
  }

  if (purchase) {
    const requiredSeats = mode === "apply" ? newSeats : neededSeats;
    const requiredAliases = mode === "apply" ? newAliases : neededAliases;
    if (purchase.seats < requiredSeats || purchase.aliases < requiredAliases) {
      const parts: string[] = [];
      if (purchase.seats < requiredSeats) parts.push(`${requiredSeats} user seat${requiredSeats === 1 ? "" : "s"}`);
      if (purchase.aliases < requiredAliases) parts.push(`${requiredAliases} alias${requiredAliases === 1 ? "" : "es"}`);
      throw new CartError(
        409,
        `The cart needs ${parts.join(" and ")} more than this order buys`,
        "cart_underpaid",
      );
    }
  }

  return { cart, neededSeats, neededAliases, activeMemberPubkeys };
}

/**
 * Insert the cart's members and aliases inside a transaction. Capacity must
 * already have been credited by the caller.
 */
export async function applyWorkspaceCart(
  trx: Db,
  domain: WorkspaceDomainRow,
  cart: WorkspaceCart,
  orderCreditId: number,
): Promise<{ addedPubkeys: string[] }> {
  const addedPubkeys: string[] = [];

  for (const member of cart.members) {
    const existing = await trx("workspace_members")
      .where({ domain_id: domain.id, pubkey: member.pubkey })
      .first("id", "status");
    if (existing) {
      if (existing.status !== "active") {
        await trx("workspace_members")
          .where({ id: existing.id })
          .update({
            role: member.role,
            status: "active",
            order_credit_id: orderCreditId,
            claimed_at: trx.fn.now(),
            revoked_at: null,
            updated_at: trx.fn.now(),
          });
        addedPubkeys.push(member.pubkey);
      }
    } else {
      await trx("workspace_members").insert({
        domain_id: domain.id,
        pubkey: member.pubkey,
        role: member.role,
        status: "active",
        order_credit_id: orderCreditId,
        claimed_at: trx.fn.now(),
      });
      addedPubkeys.push(member.pubkey);
    }
  }

  for (const alias of cart.aliases) {
    const taken = await trx("addresses")
      .where({ local_part: alias.localPart, domain: domain.domain, status: "active" })
      .first("id");
    if (taken) throw new CartError(409, "Address is already taken", "address_taken");

    const [address] = await trx("addresses")
      .insert({
        local_part: alias.localPart,
        domain: domain.domain,
        domain_id: domain.id,
        status: "active",
        order_credit_id: orderCreditId,
      })
      .returning("id");

    for (const [index, pubkey] of alias.holders.entries()) {
      const member = await trx("workspace_members")
        .where({ domain_id: domain.id, pubkey, status: "active" })
        .first("id", "address_id");
      if (!member) throw new CartError(400, "Every holder must be an active member of this domain");
      await trx("address_holders").insert({
        address_id: address.id,
        pubkey,
        member_id: member.id,
        status: "active",
        is_public: index === 0,
        claimed_at: trx.fn.now(),
      });
      if (member.address_id == null && index === 0) {
        await trx("workspace_members")
          .where({ id: member.id })
          .update({ address_id: address.id, updated_at: trx.fn.now() });
      }
    }
  }

  return { addedPubkeys };
}
