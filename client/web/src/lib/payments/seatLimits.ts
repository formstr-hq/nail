import { apiUrl } from '@/app/lib/api/config'

/** How many seats one purchase may cover, and the fixed per-seat card price. */
export interface SeatLimits {
  minSeats: number
  maxSeats: number
  /** Fixed USD cents per seat, or null when card pricing is not configured. */
  seatPriceUsd: number | null
}

/** The two workspace products and their bounds. */
export interface WorkspacePricing {
  memberSeat: {
    priceSats: number
    priceUsdCents: number | null
    termDays: number
    minSeats: number
    maxSeats: number
  }
  addressPack: {
    priceSats: number
    priceUsdCents: number | null
    addressesPerPack: number
    minPacks: number
    maxPacks: number
  }
}

const FALLBACK: SeatLimits = { minSeats: 1, maxSeats: 1000, seatPriceUsd: null }

/** The allowed seat range and USD price, or the documented defaults when unreadable. */
export async function fetchSeatLimits(): Promise<SeatLimits> {
  try {
    const res = await fetch(apiUrl('/api/workspace/seat-price'))
    if (!res.ok) return FALLBACK
    const body = (await res.json()) as Partial<SeatLimits>
    return {
      minSeats: typeof body.minSeats === 'number' ? body.minSeats : FALLBACK.minSeats,
      maxSeats: typeof body.maxSeats === 'number' ? body.maxSeats : FALLBACK.maxSeats,
      seatPriceUsd:
        typeof body.seatPriceUsd === 'number' && body.seatPriceUsd > 0 ? body.seatPriceUsd : null,
    }
  } catch {
    return FALLBACK
  }
}

/** Member-seat and address-pack prices. Null when the server does not report them. */
export async function fetchWorkspacePricing(): Promise<WorkspacePricing | null> {
  try {
    const res = await fetch(apiUrl('/api/workspace/pricing'))
    if (!res.ok) return null
    const body = (await res.json()) as Partial<WorkspacePricing>
    if (!body.memberSeat || !body.addressPack) return null
    return body as WorkspacePricing
  } catch {
    return null
  }
}
