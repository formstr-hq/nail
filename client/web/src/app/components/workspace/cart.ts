import type { SeatView, WorkspaceMember } from '@/app/lib/api/workspace'
import type { WorkspacePricing } from '@/lib/payments/seatLimits'
import type { WorkspaceCart } from '@/lib/payments/types'

/** Assignment draft held by the workspace UI until the invoice is fulfilled. */
export interface WorkspaceCartDraft {
  members: NonNullable<WorkspaceCart['members']>
  aliases: NonNullable<WorkspaceCart['aliases']>
}

export interface CartLine {
  count: number
  unitSats: number | null
  unitUsdCents: number | null
  totalSats: number | null
  totalUsdCents: number | null
}

export interface WorkspaceCartTotals {
  activeSeatsUsed: number
  activeSeatsTotal: number
  activeAliasesUsed: number
  activeAliasesTotal: number
  firstPurchase: boolean
  /** True when the first cart still needs an alias to satisfy the minimum. */
  needsFirstAlias: boolean
  neededSeats: number
  neededAliases: number
  seatLine: CartLine | null
  aliasLine: CartLine | null
  totalSats: number | null
  totalUsdCents: number | null
  hasChanges: boolean
  canCheckout: boolean
  needsPayment: boolean
}

function line(
  count: number,
  unitSats: number | undefined,
  unitUsdCents: number | null | undefined,
): CartLine | null {
  if (count <= 0) return null
  const s = unitSats == null ? null : unitSats
  const u = unitUsdCents == null ? null : unitUsdCents
  return {
    count,
    unitSats: s,
    unitUsdCents: u,
    totalSats: s == null ? null : s * count,
    totalUsdCents: u == null ? null : u * count,
  }
}

/**
 * Price a draft cart.
 *
 * Every cart entry is a new unique user or alias, and is charged in full:
 * - a fresh domain's first cart also includes the owner's own user seat and
 *   must contain at least one alias;
 * - later carts, and carts on domains migrated with existing seats/aliases,
 *   can add any number of users or aliases (one kind or both) and are charged
 *   for each new entry added.
 * Unused or freed capacity is not treated as free credit: adding a new unique
 * user or alias always requires an invoice.
 */
export function computeWorkspaceCart(
  seats: SeatView,
  draft: WorkspaceCartDraft,
  pricing: WorkspacePricing | null,
): WorkspaceCartTotals {
  const activeSeatsUsed = seats.member_seats?.used ?? seats.used ?? 0
  const activeSeatsTotal = seats.member_seats?.total ?? seats.total ?? 0
  const activeAliasesUsed = seats.aliases?.used ?? seats.domain_used ?? 0
  const activeAliasesTotal = seats.aliases?.total ?? 0
  const firstPurchase =
    seats.first_purchase ??
    (activeSeatsTotal === 0 && activeAliasesTotal === 0 && activeAliasesUsed === 0)

  const ownerSeat = firstPurchase && activeSeatsUsed > 0 ? 1 : 0
  const neededSeats = draft.members.length + ownerSeat
  const neededAliases = draft.aliases.length

  const seatLine = line(neededSeats, pricing?.seat.priceSats, pricing?.seat.priceUsdCents)
  const aliasLine = line(neededAliases, pricing?.alias.priceSats, pricing?.alias.priceUsdCents)
  const lines = [seatLine, aliasLine].filter((l): l is CartLine => l != null)
  const totalSats =
    lines.length === 0
      ? 0
      : lines.some((l) => l.totalSats == null)
        ? null
        : lines.reduce((sum, l) => sum + (l.totalSats ?? 0), 0)
  const totalUsdCents =
    lines.length === 0
      ? 0
      : lines.some((l) => l.totalUsdCents == null)
        ? null
        : lines.reduce((sum, l) => sum + (l.totalUsdCents ?? 0), 0)

  const hasChanges = draft.members.length > 0 || draft.aliases.length > 0
  const needsFirstAlias = firstPurchase && draft.aliases.length === 0
  const needsPayment = neededSeats + neededAliases > 0

  return {
    activeSeatsUsed,
    activeSeatsTotal,
    activeAliasesUsed,
    activeAliasesTotal,
    firstPurchase,
    needsFirstAlias,
    neededSeats,
    neededAliases,
    seatLine,
    aliasLine,
    totalSats,
    totalUsdCents,
    hasChanges,
    canCheckout: hasChanges && needsPayment && !needsFirstAlias,
    needsPayment,
  }
}

/** The names shown when choosing who holds an alias (active + pending users). */
export interface CartUserOption {
  pubkey: string
  label: string
  pending: boolean
}

export function cartUserOptions(
  members: WorkspaceMember[],
  draft: WorkspaceCartDraft,
  shortPubkey: (pubkey: string) => string,
): CartUserOption[] {
  const active = members
    .filter((m) => m.status === 'active')
    .map((m) => ({
      pubkey: m.pubkey,
      label: `${shortPubkey(m.pubkey)} · ${m.role}`,
      pending: false,
    }))
  const pending = draft.members.map((m) => ({
    pubkey: m.pubkey,
    label: `${shortPubkey(m.pubkey)} · new ${m.role ?? 'member'}`,
    pending: true,
  }))
  return [...active, ...pending]
}

/** All active alias local parts, deduped across shared holders. */
export function activeAliasLocalParts(members: WorkspaceMember[]): Set<string> {
  const parts = new Set<string>()
  for (const m of members) {
    for (const a of m.addresses ?? []) {
      if (a.status === 'active' && a.local_part) parts.add(a.local_part)
    }
  }
  return parts
}
