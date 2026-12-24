import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import type { ActiveSigner } from '@formstr/signer'
import { Button } from '@/app/components/ui/Button'
import { Field, inputClass } from '@/app/components/settings/Field'
import { PaymentSheet } from '@/components/payments/PaymentSheet'
import { PriceTag } from '@/components/payments/PriceTag'
import {
  fetchSeatLimits,
  fetchWorkspacePricing,
  type SeatLimits,
  type WorkspacePricing,
} from '@/lib/payments/seatLimits'
import type { PayOrder } from '@/lib/payments/types'
import { withSignerTimeout } from '@/app/lib/nostr/signer'
import type { SeatView, WorkspaceDomain } from '@/app/lib/api/workspace'

// Store builds sell fixed packs, not a free quantity. Chosen at build time so
// the open build never contains the pack picker (and vice versa).
const StoreSeatPacks =
  import.meta.env.VITE_STORE_BUILD === '1' ? lazy(() => import('@/components/payments/StoreSeatPacks')) : null
const StoreAddressPacks =
  import.meta.env.VITE_STORE_BUILD === '1' ? lazy(() => import('@/components/payments/StoreAddressPacks')) : null

/** Clamp a raw input string to an optional non-negative integer. */
function parseInt0(value: string): number | null {
  const n = Number(value.trim())
  return Number.isInteger(n) && n >= 0 ? n : null
}

/** USD cents for one member seat over the remaining term (one-month minimum). */
function memberUnitUsd(pricing: WorkspacePricing | null, term: SeatView['term']): number | null {
  const annual = pricing?.memberSeat.priceUsdCents
  if (annual == null) return null
  return Math.ceil((annual * chargedDays(pricing, term)) / (pricing?.memberSeat.termDays ?? 365))
}

/** Sats for one member seat over the remaining term (one-month minimum). */
function memberUnitSats(pricing: WorkspacePricing | null, term: SeatView['term']): number | null {
  if (!pricing) return null
  return Math.ceil((pricing.memberSeat.priceSats * chargedDays(pricing, term)) / pricing.memberSeat.termDays)
}

/** The days charged for a member seat: the whole term, or the pro-rata remainder. */
function chargedDays(pricing: WorkspacePricing | null, term: SeatView['term']): number {
  const termDays = pricing?.memberSeat.termDays ?? 365
  const expires = term?.active ? term.expires_at : null
  if (!expires) return termDays
  const remaining = (new Date(expires).getTime() - Date.now()) / 86_400_000
  return Math.min(termDays, Math.max(30, Math.ceil(remaining)))
}

/**
 * Billing for one domain.
 *
 * Two products are sold here:
 * - member seats, for the domain's one-year term. A seat added mid-term is
 *   charged for the days left (one-month minimum); the first payment starts
 *   the term.
 * - address packs, which are permanent and add address credits to this domain.
 *
 * The displayed total and the order carry the same numbers, so the payment
 * sheet and the server cannot disagree about the amount.
 */
export function SeatsPanel({
  active,
  domain,
  seatPool,
  disabled = false,
  onPurchased,
}: {
  active: ActiveSigner
  domain: WorkspaceDomain
  /** The domain's member seats and address credits. */
  seatPool: SeatView
  /** False when the backend has paused workspace purchases. */
  disabled?: boolean
  onPurchased: () => Promise<void>
}) {
  const [limits, setLimits] = useState<SeatLimits | null>(null)
  const [pricing, setPricing] = useState<WorkspacePricing | null>(null)
  const [seats, setSeats] = useState('1')
  const [packs, setPacks] = useState('1')
  const [paying, setPaying] = useState<PayOrder | null>(null)

  useEffect(() => {
    if (StoreSeatPacks || disabled) return
    void fetchSeatLimits().then(setLimits)
    void fetchWorkspacePricing().then(setPricing)
  }, [disabled])

  // The signer's own calls can hang on a locked remote signer: bound them.
  const signer = useMemo(
    () => ({ signEvent: (event: Parameters<ActiveSigner['signEvent']>[0]) => withSignerTimeout('signEvent', () => active.signEvent(event)) }),
    [active],
  )

  const min = limits?.minSeats ?? pricing?.memberSeat.minSeats ?? 1
  const max = limits?.maxSeats ?? pricing?.memberSeat.maxSeats ?? 1000
  const parsed = parseInt0(seats)
  const inRange = parsed != null && parsed >= min && parsed <= max
  const unitUsd = memberUnitUsd(pricing, seatPool.term)
  const unitSats = memberUnitSats(pricing, seatPool.term)
  const totalUsd = parsed != null && unitUsd != null ? unitUsd * parsed : null
  const totalSats = parsed != null && unitSats != null ? unitSats * parsed : null
  const termStarted = seatPool.term?.started_at != null
  const termEnded = termStarted && seatPool.term?.active === false

  const renewable = Math.max(1, seatPool.members_to_renew ?? seatPool.total)
  const pack = parseInt0(packs)
  const packMin = pricing?.addressPack.minPacks ?? 1
  const packMax = pricing?.addressPack.maxPacks ?? 1000
  const packsInRange = pack != null && pack >= packMin && pack <= packMax
  const packUsd =
    pack != null && pricing?.addressPack.priceUsdCents != null
      ? pricing.addressPack.priceUsdCents * pack
      : null
  const packSats =
    pack != null && pricing?.addressPack.priceSats != null
      ? pricing.addressPack.priceSats * pack
      : null
  const packAddresses = pack != null ? pack * (pricing?.addressPack.addressesPerPack ?? 5) : 0

  async function paid() {
    setPaying(null)
    await onPurchased()
  }

  if (paying) {
    return (
      <Field label="Pay for workspace">
        <PaymentSheet
          order={paying}
          signer={signer}
          priceUsd={paying && 'priceUsd' in paying ? (paying.priceUsd ?? null) : null}
          onPaid={() => void paid()}
        />
        <button
          type="button"
          onClick={() => setPaying(null)}
          className="mt-2 text-[11.5px] text-subtle underline"
        >
          Cancel
        </button>
      </Field>
    )
  }

  return (
    <>
      <Field
        label="Member seats"
        hint="One seat per person on this domain. Each seat includes 500 MB of storage and two address credits. A seat added mid-term is charged for the days left."
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono text-[13px]">
          <span>{seatPool.used} used</span>
          <span className="text-subtle">·</span>
          <span>{seatPool.total} total</span>
          <span className="text-subtle">·</span>
          <span className={seatPool.available > 0 ? 'text-foreground' : 'text-destructive'}>
            {seatPool.available} available
          </span>
        </div>
        {seatPool.addresses && (
          <p className="mt-1 text-[11px] text-subtle">
            Addresses: {seatPool.addresses.used} used of {seatPool.addresses.capacity} (
            {seatPool.addresses.included} included with seats, {seatPool.addresses.bought} from packs).
          </p>
        )}
        {seatPool.term && (
          <p className="mt-1 text-[11px] text-subtle">
            Term{' '}
            {termStarted ? (seatPool.term.active ? 'active' : 'expired') : 'not started'}
            {seatPool.term.expires_at
              ? ` · ends ${new Date(seatPool.term.expires_at).toLocaleDateString()}`
              : ''}
            . Address packs do not expire.
          </p>
        )}
      </Field>

      {disabled ? (
        <Field label="Buy member seats" hint="Seat purchases are temporarily paused.">
          <p className="text-[11.5px] leading-relaxed text-subtle">
            Your existing seats keep working, and you can still assign addresses
            while this domain has member seats and address credits.
          </p>
        </Field>
      ) : StoreSeatPacks ? (
        <Field label="Buy member seats" hint="One-time purchase. Seats are added to this domain and last for its one-year term.">
          <Suspense fallback={null}>
            <StoreSeatPacks
              onPick={(packSeats) =>
                setPaying({ product: 'workspace', domain: domain.domain, packSeats, kind: 'member_seat' })
              }
            />
          </Suspense>
        </Field>
      ) : (
        <Field
          label="Buy member seats"
          hint={
            termEnded
              ? 'The term has ended. Extend it below before adding seats or people.'
              : 'Pay with Bitcoin or your local currency. Seats are added to this domain and last for its one-year term.'
          }
        >
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-subtle">Seats to buy</span>
              <input
                type="number"
                inputMode="numeric"
                min={min}
                max={max}
                step={1}
                value={seats}
                onChange={(e) => setSeats(e.target.value)}
                aria-label="Seats to buy"
                className={`${inputClass} w-24`}
                disabled={termEnded}
              />
            </label>
            <div className="pb-1.5 text-[13px]">
              {inRange ? (
                <>
                  <span className="text-subtle">Total </span>
                  <span className="font-mono font-medium">
                    <PriceTag subject={{ kind: 'seats', seats: parsed, priceUsd: totalUsd }} />
                  </span>
                  {seatPool.term?.active && (
                    <span className="ml-1 text-[10.5px] text-subtle">
                      (pro rata for {chargedDays(pricing, seatPool.term)} days)
                    </span>
                  )}
                </>
              ) : (
                <span className="text-subtle">
                  Enter {min}–{max} seats
                </span>
              )}
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={!inRange || termEnded || !pricing}
              onClick={() =>
                inRange &&
                pricing &&
                setPaying({
                  product: 'workspace',
                  domain: domain.domain,
                  seats: parsed,
                  kind: 'member_seat',
                  priceUsd: totalUsd ?? undefined,
                  priceSats: totalSats ?? undefined,
                })
              }
            >
              Buy seats
            </Button>
          </div>
        </Field>
      )}

      <Field
        label="Address packs"
        hint={`One pack adds ${pricing?.addressPack.addressesPerPack ?? 5} permanent address credits to this domain. Addresses can be assigned to any member.`}
      >
        {StoreAddressPacks ? (
          <Suspense fallback={null}>
            <StoreAddressPacks
              onPick={(packs) =>
                setPaying({ product: 'workspace', domain: domain.domain, packSeats: packs, kind: 'address_pack' })
              }
            />
          </Suspense>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-subtle">Packs to buy</span>
              <input
                type="number"
                inputMode="numeric"
                min={packMin}
                max={packMax}
                step={1}
                value={packs}
                onChange={(e) => setPacks(e.target.value)}
                aria-label="Address packs to buy"
                className={`${inputClass} w-24`}
                disabled={disabled || !pricing}
              />
            </label>
            <div className="pb-1.5 text-[13px]">
              {packsInRange ? (
                <>
                  <span className="text-subtle">Adds {packAddresses} addresses · Total </span>
                  <span className="font-mono font-medium">
                    <PriceTag subject={{ kind: 'seats', seats: pack ?? 0, priceUsd: packUsd }} />
                  </span>
                </>
              ) : (
                <span className="text-subtle">
                  Enter {packMin}–{packMax} packs
                </span>
              )}
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled || !packsInRange || !pricing}
              onClick={() =>
                packsInRange &&
                pricing &&
                setPaying({
                  product: 'workspace',
                  domain: domain.domain,
                  seats: pack!,
                  kind: 'address_pack',
                  priceUsd: packUsd ?? undefined,
                  priceSats: packSats ?? undefined,
                })
              }
            >
              Buy address pack
            </Button>
          </div>
        )}
      </Field>

      <Field
        label="Renew the term"
        hint="A renewal charges the annual member price for every active member, starting when the current term ends."
      >
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || !pricing}
          onClick={() =>
            pricing &&
            setPaying({
              product: 'workspace',
              domain: domain.domain,
              seats: renewable,
              kind: 'term',
              priceUsd:
                pricing.memberSeat.priceUsdCents != null
                  ? pricing.memberSeat.priceUsdCents * renewable
                  : undefined,
              priceSats: pricing.memberSeat.priceSats * renewable,
            })
          }
        >
          Extend one year ({renewable} members)
        </Button>
      </Field>
    </>
  )
}
