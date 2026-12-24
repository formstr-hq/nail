// In-app purchases: the backend side. Nothing outside the store method may
// import this; lib/payments/methods.ts loads it in store builds only.
import type { Nip98Signer } from '@/lib/nip98'
import { request } from '../http'

export type StorePlatform = 'apple' | 'google'

export interface StoreReceiptBody {
  transactionId?: string
  purchaseToken?: string
  orderId?: string
}

export interface VerifyBody {
  platform: StorePlatform
  productId: string
  receipt: StoreReceiptBody
  /** Mailbox purchases. */
  nip05?: string
  tierId?: string
  pubkey?: string
  /** Seat packs. The seat count is never sent: the store catalog decides it. */
  domain?: string
  /** The name hold made before the store sheet opened (mailboxes). */
  holdId?: number
}

export type VerifyResult =
  | {
      status: 'provisioned' | 'already_provisioned'
      address?: string
      seats?: number
      addresses?: number
      kind?: 'member_seat' | 'address_pack'
    }
  | { status: 'needs_attention'; reason?: string }

export function verifyPurchase(signer: Nip98Signer, body: VerifyBody): Promise<VerifyResult> {
  return request<VerifyResult>('/api/store/verify', { body, signer })
}

/**
 * Hold a mailbox name before the store sheet opens, so the charge always finds
 * its name. `holdId` is null when the backend has nothing to hold.
 */
export function holdName(
  signer: Nip98Signer,
  body: { platform: StorePlatform; productId: string; nip05: string },
): Promise<{ holdId: number | null }> {
  return request<{ holdId: number | null }>('/api/store/hold', { body, signer })
}

/** The sheet was closed without buying: let the held name go. */
export function releaseHold(signer: Nip98Signer, holdId: number): Promise<unknown> {
  return request('/api/store/hold/release', { body: { holdId }, signer })
}

export interface SeatPack {
  seats: number
  apple: string | null
  google: string | null
}

export interface AddressPack {
  packs: number
  addresses: number
  apple: string | null
  google: string | null
}

/** The fixed seat packs the stores sell, with their SKU ids. */
export async function fetchSeatPacks(): Promise<SeatPack[]> {
  const tiers = await request<Array<{ storePacks?: SeatPack[] }>>('/api/tiers/workspace')
  return tiers.flatMap((t) => t.storePacks ?? [])
}

/** The fixed address packs the stores sell. */
export async function fetchAddressPacks(): Promise<AddressPack[]> {
  const tiers = await request<Array<{ addressPacks?: AddressPack[] }>>('/api/tiers/workspace')
  return tiers.flatMap((t) => t.addressPacks ?? [])
}
