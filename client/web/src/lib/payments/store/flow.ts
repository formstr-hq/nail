import type { Nip98Signer } from '@/lib/nip98'
import { ApiError } from '../http'
import { holdName, releaseHold, verifyPurchase, type VerifyBody, type VerifyResult } from './api'
import { forgetIntent, recallIntent, rememberIntent, type PurchaseIntent } from './intents'
import { buy, currentPlatform, drainPending, restore, type PendingPurchase } from './iap'

/** The outcome the sheet shows. */
export type PurchaseOutcome =
  | { status: 'cancelled' }
  /** Nothing was charged: the name could not be held (taken, or try again). */
  | { status: 'unavailable'; reason: string }
  | { status: 'paid' }
  | { status: 'needs_attention'; reason?: string }

function bodyFor(purchase: PendingPurchase, intent: PurchaseIntent | undefined): VerifyBody {
  return {
    platform: purchase.platform,
    productId: purchase.productId,
    receipt: purchase.receipt,
    ...intent,
  }
}

/**
 * Hand a charged purchase to the backend and, only once it has been recorded,
 * tell the store we're done. A consumable that is never finished is re-sent on
 * the next start, which is safe: the backend answers `already_provisioned`.
 * A purchase the backend could not provision is NOT finished, so the store can
 * refund it instead of treating it as delivered.
 */
export async function completePurchase(
  signer: Nip98Signer,
  purchase: PendingPurchase,
  intent: PurchaseIntent | undefined = recallIntent(purchase.productId),
): Promise<PurchaseOutcome> {
  const result: VerifyResult = await verifyPurchase(signer, bodyFor(purchase, intent))
  if (result.status === 'needs_attention') {
    return { status: 'needs_attention', reason: result.reason }
  }
  await purchase.finish()
  forgetIntent(purchase.productId)
  return { status: 'paid' }
}

/** Buy a SKU through the store's sheet and confirm it with the backend. */
export async function purchase(
  signer: Nip98Signer,
  productId: string,
  intent: PurchaseIntent,
): Promise<PurchaseOutcome> {
  // A mailbox name is held before the store can charge, so a paid name is
  // never one someone else got first.
  let held = intent
  if (intent.nip05) {
    try {
      const { holdId } = await holdName(signer, { platform: currentPlatform(), productId, nip05: intent.nip05 })
      if (holdId !== null) held = { ...intent, holdId }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        return { status: 'unavailable', reason: 'That address was just taken. Pick another one to continue.' }
      }
      // A backend without holds answers 404: carry on as before.
      if (!(err instanceof ApiError && err.status === 404)) {
        return { status: 'unavailable', reason: "We couldn't reserve this address right now. Try again in a minute." }
      }
    }
  }

  rememberIntent(productId, held)
  const bought = await buy(productId)
  if (!bought) {
    forgetIntent(productId)
    if (held.holdId !== undefined) void releaseHold(signer, held.holdId).catch(() => {})
    return { status: 'cancelled' }
  }
  return completePurchase(signer, bought, held)
}

/** Verify every purchase that was charged but never confirmed (run at app start). */
export async function sweepPending(signer: Nip98Signer): Promise<PurchaseOutcome[]> {
  const outcomes: PurchaseOutcome[] = []
  for (const pending of drainPending()) {
    try {
      outcomes.push(await completePurchase(signer, pending))
    } catch (err) {
      console.warn('pending purchase could not be verified yet:', err)
    }
  }
  return outcomes
}

/** "Restore purchases": re-verify past transactions. Returns whether any granted access. */
export async function restorePurchases(signer: Nip98Signer, intent: PurchaseIntent): Promise<boolean> {
  const restored = await restore()
  let any = false
  for (const item of restored) {
    const outcome = await completePurchase(signer, item, recallIntent(item.productId) ?? intent)
    if (outcome.status === 'paid') any = true
  }
  return any
}
