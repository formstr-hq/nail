// Lightning payments: invoice requests, the settlement socket and everything
// that reads a price in sats. Nothing outside the Lightning method may import
// this (store bundles must not contain it); lib/payments/methods.ts loads it.
import { config } from '@/lib/config'
import type { MailTier } from '@/lib/api'
import type { Nip98Signer } from '@/lib/nip98'
import { apiUrl } from '@/app/lib/api/config'
import type { PayOrder } from '../types'
import { request } from '../http'
import { fetchWorkspacePricing } from '../seatLimits'

export interface LightningInvoice {
  invoice: string
  paymentHash: string
  amount: number
}

export interface SeatInvoice extends LightningInvoice {
  seats: number
  pricePerSeatSats: number
  kind?: 'member_seat' | 'address_pack' | 'term'
  quantity?: number
}

/** Ask the backend for a Lightning invoice that, once paid, provisions the mailbox. */
export function generateMailInvoice(
  signer: Nip98Signer,
  body: { pubkey: string; nip05: string; tierId: string },
): Promise<LightningInvoice> {
  return request<LightningInvoice>('/api/generate-invoice/mail', { body, signer })
}

/** Start a seat purchase; the caller watches the payment socket on `paymentHash`. */
export function createSeatInvoice(
  signer: Nip98Signer,
  domain: string,
  seats: number,
  kind?: 'member_seat' | 'address_pack' | 'term',
): Promise<SeatInvoice> {
  return request<SeatInvoice>('/api/workspace/generate-invoice', {
    body: { domain, seats, ...(kind ? { kind } : {}) },
    signer,
  })
}

/** WebSocket that fires { status: "paid" } once the invoice settles. */
export function paymentSocket(paymentHash: string): WebSocket {
  return new WebSocket(`${config.wsBaseUrl}/ws?hash=${paymentHash}`)
}

/** The tier's price in sats, or null when the backend sent none. */
export function tierSats(tier: MailTier): { amount: number; unit: string } | null {
  const amount = tier.pricing.priceSats
  if (typeof amount !== 'number') return null
  return { amount, unit: typeof tier.pricing.unit === 'string' ? tier.pricing.unit : 'sats' }
}

/** The sats price of an order, or null when the backend sent none. */
export async function orderSats(
  order: PayOrder,
  tier?: MailTier | null,
): Promise<{ amount: number; unit: string } | null> {
  if (order.product === 'mail') return tier ? tierSats(tier) : null
  if ('priceSats' in order && typeof order.priceSats === 'number') {
    return { amount: order.priceSats, unit: 'sats' }
  }
  if (!('seats' in order)) return null
  if (order.kind === 'address_pack' || order.kind === 'term') {
    const pricing = await fetchWorkspacePricing()
    if (!pricing) return null
    const unit =
      order.kind === 'address_pack'
        ? pricing.addressPack.priceSats
        : pricing.memberSeat.priceSats
    return { amount: unit * order.seats, unit: 'sats' }
  }
  const { pricePerSeatSats } = await fetchSeatPricing()
  return { amount: pricePerSeatSats * order.seats, unit: 'sats' }
}

/** The flat per-seat price and the allowed purchase range (public). */
export interface SeatPricing {
  pricePerSeatSats: number
  minSeats: number
  maxSeats: number
}

export async function fetchSeatPricing(): Promise<SeatPricing> {
  const res = await fetch(apiUrl('/api/workspace/seat-price'))
  if (!res.ok) throw new Error(`Could not load the seat price (${res.status})`)
  return (await res.json()) as SeatPricing
}
