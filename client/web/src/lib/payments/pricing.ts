import { getMailTiers } from '@/lib/api'
import { fetchSeatLimits, fetchWorkspacePricing } from './seatLimits'

/** Re-read a mail tier's fixed USD price from the tiers endpoint. */
export async function currentMailPriceUsd(tierId: string): Promise<number | null> {
  const tiers = await getMailTiers()
  return tiers.find((tier) => tier.id === tierId)?.priceUsd ?? null
}

/** Re-read the fixed per-seat USD price and turn it into an order total. */
export async function currentSeatTotalUsd(seats: number): Promise<number | null> {
  const limits = await fetchSeatLimits()
  return limits.seatPriceUsd === null ? null : limits.seatPriceUsd * seats
}

/** Re-read the seat/alias USD prices and turn them into a cart total. */
export async function currentWorkspaceTotalUsd(seats: number, aliases: number): Promise<number | null> {
  const pricing = await fetchWorkspacePricing()
  if (!pricing) return null
  if (seats > 0 && pricing.seat.priceUsdCents == null) return null
  if (aliases > 0 && pricing.alias.priceUsdCents == null) return null
  return seats * (pricing.seat.priceUsdCents ?? 0) + aliases * (pricing.alias.priceUsdCents ?? 0)
}
