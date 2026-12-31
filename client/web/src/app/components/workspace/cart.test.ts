import { describe, it, expect } from 'vitest'
import { computeWorkspaceCart } from './cart'
import type { SeatView } from '@/app/lib/api/workspace'
import type { WorkspacePricing } from '@/lib/payments/seatLimits'

const pricing: WorkspacePricing = {
  seat: { priceSats: 50, priceUsdCents: 99, maxQuantity: 1000 },
  alias: { priceSats: 20, priceUsdCents: 49, maxQuantity: 1000 },
}

const seats = (
  memberTotal: number,
  memberUsed: number,
  aliasTotal: number,
  aliasUsed: number,
  firstPurchase = memberTotal === 0 && aliasTotal === 0,
): SeatView => ({
  total: memberTotal,
  used: memberUsed,
  available: Math.max(0, memberTotal - memberUsed),
  domain_used: aliasUsed,
  member_seats: { total: memberTotal, used: memberUsed, available: Math.max(0, memberTotal - memberUsed) },
  aliases: { total: aliasTotal, used: aliasUsed, available: Math.max(0, aliasTotal - aliasUsed) },
  first_purchase: firstPurchase,
})

describe('computeWorkspaceCart', () => {
  it('prices the new unique seats and aliases with a breakup', () => {
    const total = computeWorkspaceCart(
      seats(3, 1, 2, 1, false),
      {
        members: [
          { pubkey: 'b'.repeat(64), role: 'member' },
          { pubkey: 'c'.repeat(64), role: 'member' },
        ],
        aliases: [{ localPart: 'team', holders: ['b'.repeat(64)] }],
      },
      pricing,
    )
    expect(total.neededSeats).toBe(2)
    expect(total.neededAliases).toBe(1)
    expect(total.seatLine).toMatchObject({ count: 2, unitSats: 50, unitUsdCents: 99, totalSats: 100, totalUsdCents: 198 })
    expect(total.aliasLine).toMatchObject({ count: 1, unitSats: 20, unitUsdCents: 49, totalSats: 20, totalUsdCents: 49 })
    expect(total.totalSats).toBe(120)
    expect(total.totalUsdCents).toBe(247)
    expect(total.canCheckout).toBe(true)
  })

  it('charges every new unique addition even when unused capacity remains', () => {
    const total = computeWorkspaceCart(
      seats(5, 1, 5, 0, false),
      {
        members: [{ pubkey: 'b'.repeat(64), role: 'member' }],
        aliases: [{ localPart: 'team', holders: ['b'.repeat(64)] }],
      },
      pricing,
    )
    expect(total.neededSeats).toBe(1)
    expect(total.neededAliases).toBe(1)
    expect(total.totalSats).toBe(70)
    expect(total.needsPayment).toBe(true)
    expect(total.canCheckout).toBe(true)
  })

  it('allows alias-only additions after the first purchase', () => {
    const total = computeWorkspaceCart(
      seats(2, 2, 2, 1, false),
      { members: [], aliases: [{ localPart: 'sales', holders: ['a'.repeat(64)] }] },
      pricing,
    )
    expect(total.neededSeats).toBe(0)
    expect(total.neededAliases).toBe(1)
    expect(total.seatLine).toBeNull()
    expect(total.aliasLine).toMatchObject({ count: 1, totalUsdCents: 49 })
    expect(total.canCheckout).toBe(true)
  })

  it('requires a first cart with an alias and includes the owner seat', () => {
    const fresh = seats(0, 1, 0, 0, true)
    // No draft yet: no checkout, and the first-cart requirement is shown.
    const empty = computeWorkspaceCart(fresh, { members: [], aliases: [] }, pricing)
    expect(empty.firstPurchase).toBe(true)
    expect(empty.hasChanges).toBe(false)
    expect(empty.canCheckout).toBe(false)
    expect(empty.neededSeats).toBe(1)

    // A user without an alias cannot be checked out first time.
    const userOnly = computeWorkspaceCart(
      fresh,
      { members: [{ pubkey: 'b'.repeat(64), role: 'member' }], aliases: [] },
      pricing,
    )
    expect(userOnly.needsFirstAlias).toBe(true)
    expect(userOnly.neededSeats).toBe(2)
    expect(userOnly.canCheckout).toBe(false)

    // An alias assigned to the owner makes the first cart valid: owner seat + alias.
    const withAlias = computeWorkspaceCart(
      fresh,
      { members: [], aliases: [{ localPart: 'hello', holders: ['a'.repeat(64)] }] },
      pricing,
    )
    expect(withAlias.needsFirstAlias).toBe(false)
    expect(withAlias.neededSeats).toBe(1)
    expect(withAlias.neededAliases).toBe(1)
    expect(withAlias.totalSats).toBe(70)
    expect(withAlias.canCheckout).toBe(true)
  })
})
