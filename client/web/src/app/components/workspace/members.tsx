import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import { nip19 } from 'nostr-tools'
import type { ActiveSigner } from '@formstr/signer'
import { Button } from '@/app/components/ui/Button'
import { PlusIcon } from '@/app/components/ui/icons'
import { Field, inputClass } from '@/app/components/settings/Field'
import { PaymentSheet } from '@/components/payments/PaymentSheet'
import { formatSats, formatUsd } from '@/lib/payments/money'
import { fetchWorkspacePricing, type WorkspacePricing } from '@/lib/payments/seatLimits'
import type { PayOrder } from '@/lib/payments/types'
import { withSignerTimeout } from '@/app/lib/nostr/signer'
import {
  addAddressHolder,
  fetchMembers,
  removeAddressHolder,
  revokeMember,
  revokeMemberAddress,
  type AddressHolder,
  type SeatView,
  type WorkspaceDomain,
  type WorkspaceMember,
  type WorkspaceMemberAddress,
} from '@/app/lib/api/workspace'
import { MemberRow } from './memberRow'
import {
  activeAliasLocalParts,
  cartUserOptions,
  computeWorkspaceCart,
  type WorkspaceCartDraft,
} from './cart'
import { decodePubkey, shortPubkey } from './workspaceUi'

const LOCAL_PART_RE = /^[a-z0-9._-]+$/
const STORE_BUILD = import.meta.env.VITE_STORE_BUILD === '1'

interface AliasMapping {
  key: string
  address: string
  isPublic: boolean
  holders: Array<{ pubkey: string; isPublic: boolean }>
}

/** Dedupe active aliases across members and merge their holder mappings. */
function aliasMappings(members: WorkspaceMember[], domain: string): AliasMapping[] {
  const byKey = new Map<string, AliasMapping>()
  for (const member of members) {
    for (const a of member.addresses ?? []) {
      if (a.status !== 'active') continue
      const localPart = a.local_part ?? a.address?.split('@')[0] ?? '?'
      const key = a.address ?? `${localPart}@${domain}`
      const holders: AddressHolder[] =
        a.holders && a.holders.length > 0
          ? a.holders
          : [{ id: a.id, pubkey: member.pubkey, is_public: a.is_public ?? true }]
      const current =
        byKey.get(key) ?? {
          key,
          address: `${localPart}@${domain}`,
          isPublic: false,
          holders: [],
        }
      const seen = new Set(current.holders.map((h) => h.pubkey))
      for (const h of holders) {
        if (!seen.has(h.pubkey)) {
          current.holders.push({ pubkey: h.pubkey, isPublic: h.is_public })
          seen.add(h.pubkey)
        }
        if (h.is_public) current.isPublic = true
      }
      byKey.set(key, current)
    }
  }
  return [...byKey.values()].sort((a, b) => a.address.localeCompare(b.address))
}

/**
 * The Participants tab.
 *
 * The tab itself is a read-only view of the existing users, aliases and which
 * users hold each alias. Management (adding users/aliases, holders, removals,
 * the cart and payment) lives in a modal opened from "Manage users and
 * addresses".
 */
export function MembersPanel({
  active,
  domain,
  disabled,
  purchasesPaused = false,
  ownPubkey,
  onChanged,
  refreshToken,
  onSeats,
  draft: draftProp,
  setDraft: setDraftProp,
}: {
  active: ActiveSigner
  domain: WorkspaceDomain
  disabled: boolean
  purchasesPaused?: boolean
  ownPubkey: string | null
  /** Called after any change so the parent can refresh seats/domain state. */
  onChanged: () => Promise<void> | void
  /** Bump to force a refetch (e.g. after a purchase). */
  refreshToken?: number
  /** Reports seat usage so the parent's progress trail stays accurate. */
  onSeats?: (seats: SeatView) => void
  /** Optional lifted cart state so switching tabs preserves the draft. */
  draft?: WorkspaceCartDraft
  setDraft?: Dispatch<SetStateAction<WorkspaceCartDraft>>
}) {
  const [members, setMembers] = useState<WorkspaceMember[]>([])
  const [seats, setSeats] = useState<SeatView | null>(null)
  const [pricing, setPricing] = useState<WorkspacePricing | null>(null)
  const [localDraft, setLocalDraft] = useState<WorkspaceCartDraft>({ members: [], aliases: [] })
  const draft = draftProp ?? localDraft
  const setDraft = setDraftProp ?? setLocalDraft
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [paying, setPaying] = useState<PayOrder | null>(null)
  const [manageOpen, setManageOpen] = useState(false)

  const signer = useMemo(
    () => ({
      signEvent: (event: Parameters<ActiveSigner['signEvent']>[0]) =>
        withSignerTimeout('signEvent', () => active.signEvent(event)),
    }),
    [active],
  )

  const load = useCallback(async () => {
    try {
      const res = await fetchMembers(active, domain.domain)
      setMembers(res.members)
      setSeats(res.seats)
      onSeats?.(res.seats)
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    }
  }, [active, domain.domain, onSeats])

  useEffect(() => {
    // Deferred a microtask — see WorkspacePage's loadDns effect for why.
    let alive = true
    queueMicrotask(() => {
      if (alive) void load()
    })
    return () => {
      alive = false
    }
  }, [load, refreshToken])

  useEffect(() => {
    void fetchWorkspacePricing().then(setPricing)
  }, [])

  useEffect(() => {
    if (!manageOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !paying) setManageOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [manageOpen, paying])

  const activeMembers = useMemo(
    () => members.filter((m) => m.status === 'active'),
    [members],
  )
  const aliases = useMemo(
    () => aliasMappings(activeMembers, domain.domain),
    [activeMembers, domain.domain],
  )
  const total = seats ? computeWorkspaceCart(seats, draft, pricing) : null

  const activeMembersSet = useMemo(
    () => new Set(activeMembers.map((m) => m.pubkey)),
    [activeMembers],
  )
  const activeAliases = useMemo(() => activeAliasLocalParts(members), [members])

  function addDraftUser(pubkey: string, role: 'member' | 'admin' | 'owner') {
    if (activeMembersSet.has(pubkey)) {
      setMessage('That identity is already a member of this domain.')
      return false
    }
    if (draft.members.some((m) => m.pubkey === pubkey)) {
      setMessage('That identity is already in the cart.')
      return false
    }
    setMessage(null)
    setDraft((d) => ({ ...d, members: [...d.members, { pubkey, role }] }))
    return true
  }

  function addDraftAlias(localPart: string, holders: string[]) {
    const name = localPart.trim().toLowerCase()
    if (!LOCAL_PART_RE.test(name)) {
      setMessage('A valid local part (a-z, 0-9, . _ -) is required.')
      return false
    }
    if (activeAliases.has(name) || draft.aliases.some((a) => a.localPart === name)) {
      setMessage(`${name}@${domain.domain} is already assigned or in the cart.`)
      return false
    }
    if (holders.length === 0) {
      setMessage('Choose at least one user for this alias.')
      return false
    }
    setMessage(null)
    setDraft((d) => ({ ...d, aliases: [...d.aliases, { localPart: name, holders }] }))
    return true
  }

  function removeDraftMember(pubkey: string) {
    setDraft((d) => ({
      members: d.members.filter((m) => m.pubkey !== pubkey),
      aliases: d.aliases
        .map((a) => ({ ...a, holders: a.holders.filter((h) => h !== pubkey) }))
        .filter((a) => a.holders.length > 0),
    }))
  }

  function removeDraftAlias(localPart: string) {
    setDraft((d) => ({ ...d, aliases: d.aliases.filter((a) => a.localPart !== localPart) }))
  }

  async function revokeAddress(address: WorkspaceMemberAddress) {
    setBusy(true)
    setMessage(null)
    try {
      const res = await revokeMemberAddress(active, domain.domain, address.nip05_id)
      setSeats(res.seats)
      await load()
      await onChanged()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function addHolder(address: WorkspaceMemberAddress, rawPubkey: string) {
    const decoded = decodePubkey(rawPubkey)
    if (!decoded) {
      setMessage('Enter an npub (starts with npub1…) or a 64-character hex pubkey.')
      throw new Error('invalid pubkey')
    }
    setBusy(true)
    setMessage(null)
    try {
      await addAddressHolder(active, domain.domain, address.nip05_id, decoded)
      await load()
      await onChanged()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
      throw e
    } finally {
      setBusy(false)
    }
  }

  async function removeHolder(address: WorkspaceMemberAddress, pubkey: string) {
    setBusy(true)
    setMessage(null)
    try {
      await removeAddressHolder(active, domain.domain, address.nip05_id, pubkey)
      await load()
      await onChanged()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function removeMember(member: WorkspaceMember) {
    setBusy(true)
    setMessage(null)
    try {
      const res = await revokeMember(active, domain.domain, member.pubkey)
      setSeats(res.seats)
      await load()
      await onChanged()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function paid() {
    setPaying(null)
    setDraft({ members: [], aliases: [] })
    await load()
    await onChanged()
  }

  const userOptions = cartUserOptions(members, draft, shortPubkey)

  const summary = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11.5px] leading-relaxed text-subtle">
          {disabled
            ? 'Verify the domain before managing users and aliases.'
            : activeMembers.length === 0
              ? 'No users or aliases yet.'
              : `${activeMembers.length} user${activeMembers.length === 1 ? '' : 's'} · ${aliases.length} alias${aliases.length === 1 ? '' : 'es'}`}
        </p>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setMessage(null)
            setManageOpen(true)
          }}
          disabled={disabled}
        >
          Manage users and addresses
        </Button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="min-w-0">
          <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-subtle">
            Users
          </h3>
          {activeMembers.length === 0 ? (
            <p className="rounded-md border border-dashed border-input p-3 text-[11.5px] text-subtle">
              No users on this domain yet.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {activeMembers.map((member) => {
                const held = aliases.filter((a) =>
                  a.holders.some((h) => h.pubkey === member.pubkey),
                )
                return (
                  <div key={member.id} className="min-w-0 rounded-md border border-input px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[11px]"
                        title={member.pubkey}
                      >
                        {shortPubkey(member.pubkey)}
                      </span>
                      <span className="flex-none text-[10px] uppercase text-subtle">
                        {member.role}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {held.length === 0 ? (
                        <span className="text-[10.5px] text-subtle">No aliases</span>
                      ) : (
                        held.map((a) => (
                          <span
                            key={a.key}
                            className="max-w-full truncate rounded-full border border-input bg-muted/40 px-2 py-0.5 font-mono text-[10px]"
                          >
                            {a.address}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="min-w-0">
          <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-subtle">
            Aliases
          </h3>
          {aliases.length === 0 ? (
            <p className="rounded-md border border-dashed border-input p-3 text-[11.5px] text-subtle">
              No aliases on this domain yet.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {aliases.map((alias) => (
                <div key={alias.key} className="min-w-0 rounded-md border border-input px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                      {alias.address}
                    </span>
                    {alias.isPublic && (
                      <span className="flex-none rounded bg-muted px-1 py-0.5 text-[9px] uppercase text-subtle">
                        public
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {alias.holders.map((h) => (
                      <span
                        key={h.pubkey}
                        className="rounded-full border border-input bg-background px-2 py-0.5 font-mono text-[10px]"
                        title={h.pubkey}
                      >
                        {shortPubkey(h.pubkey)}
                        {h.isPublic && <span className="text-subtle"> · public</span>}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {!manageOpen && message && <p className="text-[11.5px] text-subtle">{message}</p>}
    </div>
  )

  const dialog =
    manageOpen &&
    createPortal(
      <div
        className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-3 sm:p-6"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !paying) setManageOpen(false)
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Manage users and addresses"
          className="my-auto w-full max-w-4xl rounded-lg border border-border bg-background p-4 shadow-xl"
        >
          <div className="mb-3 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold">Manage users and addresses</h2>
              <p className="mt-0.5 text-[11px] leading-relaxed text-subtle">
                Add users and aliases, adjust holders, then pay the cart to apply
                your changes.
              </p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setManageOpen(false)}
              disabled={Boolean(paying)}
              className="flex-none"
            >
              Close
            </Button>
          </div>

          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_17rem]">
            <div className="min-w-0">
              <div className="mb-3 flex flex-col gap-1.5">
                {activeMembers.length === 0 && (
                  <p className="text-[11.5px] text-subtle">No users on this domain yet.</p>
                )}
                {activeMembers.map((m) => (
                  <MemberRow
                    key={m.id}
                    member={m}
                    domain={domain.domain}
                    busy={busy}
                    onRevokeAddress={(a) => void revokeAddress(a)}
                    onAddHolder={(a, p) => addHolder(a, p)}
                    onRemoveHolder={(a, p) => void removeHolder(a, p)}
                    onRemove={() => void removeMember(m)}
                  />
                ))}
              </div>

              {draft.members.length > 0 && (
                <div className="mb-2 flex flex-col gap-1.5">
                  {draft.members.map((m) => (
                    <div
                      key={m.pubkey}
                      className="flex items-center gap-2 rounded-md border border-dashed border-primary/50 bg-primary/5 px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px]" title={m.pubkey}>
                          {shortPubkey(m.pubkey)}
                        </div>
                        <div className="text-[10px] uppercase text-subtle">
                          pending {m.role ?? 'member'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeDraftMember(m.pubkey)}
                        disabled={busy}
                        className="flex-none text-[11px] text-subtle underline hover:text-destructive"
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {draft.aliases.length > 0 && (
                <div className="mb-2 flex flex-col gap-1.5">
                  {draft.aliases.map((a) => (
                    <div
                      key={a.localPart}
                      className="flex items-center gap-2 rounded-md border border-dashed border-primary/50 bg-primary/5 px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px]">
                          {a.localPart}@{domain.domain}
                        </div>
                        <div className="text-[10px] text-subtle">
                          pending alias · {a.holders.map(shortPubkey).join(', ')}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeDraftAlias(a.localPart)}
                        disabled={busy}
                        className="flex-none text-[11px] text-subtle underline hover:text-destructive"
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex min-w-0 flex-col gap-3">
                <AddUserForm
                  domain={domain.domain}
                  disabled={disabled || busy}
                  ownPubkey={ownPubkey}
                  onAdd={addDraftUser}
                />
                <AddAliasForm
                  domain={domain.domain}
                  disabled={disabled || busy}
                  options={userOptions}
                  onAdd={addDraftAlias}
                />
              </div>
              {message && <p className="mt-1.5 text-[11.5px] text-subtle">{message}</p>}
            </div>

            <aside className="min-w-0">
              <div className="rounded-lg border border-border bg-card p-3 md:sticky md:top-2">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-[12px] font-semibold">Cart</h3>
                  {total?.hasChanges && (
                    <button
                      type="button"
                      onClick={() => setDraft({ members: [], aliases: [] })}
                      disabled={busy}
                      className="text-[10.5px] text-subtle underline hover:text-foreground"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {seats && (
                  <div className="mb-3 space-y-0.5 font-mono text-[10.5px] text-subtle">
                    <div>
                      User seats: {seats.member_seats?.used ?? seats.used} used /{' '}
                      {seats.member_seats?.total ?? seats.total} total
                    </div>
                    <div>
                      Aliases: {seats.aliases?.used ?? seats.domain_used ?? 0} used /{' '}
                      {seats.aliases?.total ?? 0} total
                    </div>
                  </div>
                )}

                {!total?.hasChanges ? (
                  <p className="text-[11px] leading-relaxed text-subtle">
                    {total?.firstPurchase
                      ? 'Your first cart needs at least one user seat and one alias. Add them here to see the price breakup.'
                      : 'Add a user or an alias to see the price breakup here. Nothing is applied until you pay.'}
                  </p>
                ) : paying ? (
                  <div>
                    <PaymentSheet
                      order={paying}
                      signer={signer}
                      priceUsd={
                        paying && 'priceUsd' in paying ? (paying.priceUsd ?? null) : null
                      }
                      onPaid={() => void paid()}
                    />
                    <button
                      type="button"
                      onClick={() => setPaying(null)}
                      className="mt-2 text-[11px] text-subtle underline"
                    >
                      Cancel payment
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="space-y-1.5 text-[11.5px]">
                      {total.seatLine && (
                        <div className="flex items-baseline justify-between gap-2">
                          <span>
                            {total.seatLine.count} × user seat
                            {total.seatLine.unitUsdCents != null && (
                              <span className="text-subtle">
                                {' '}
                                ({formatUsd(total.seatLine.unitUsdCents)})
                              </span>
                            )}
                          </span>
                          <span className="flex-none font-mono">
                            {total.seatLine.totalUsdCents != null
                              ? formatUsd(total.seatLine.totalUsdCents)
                              : total.seatLine.totalSats != null
                                ? formatSats(total.seatLine.totalSats, 'sats')
                                : '…'}
                          </span>
                        </div>
                      )}
                      {total.aliasLine && (
                        <div className="flex items-baseline justify-between gap-2">
                          <span>
                            {total.aliasLine.count} × alias
                            {total.aliasLine.unitUsdCents != null && (
                              <span className="text-subtle">
                                {' '}
                                ({formatUsd(total.aliasLine.unitUsdCents)})
                              </span>
                            )}
                          </span>
                          <span className="flex-none font-mono">
                            {total.aliasLine.totalUsdCents != null
                              ? formatUsd(total.aliasLine.totalUsdCents)
                              : total.aliasLine.totalSats != null
                                ? formatSats(total.aliasLine.totalSats, 'sats')
                                : '…'}
                          </span>
                        </div>
                      )}
                      {total.firstPurchase && total.neededSeats > 0 && (
                        <p className="text-[10.5px] text-subtle">
                          First purchase includes your own user seat.
                        </p>
                      )}
                    </div>

                    <div className="mt-2 flex items-baseline justify-between border-t border-border pt-2 text-[12.5px] font-semibold">
                      <span>Total</span>
                      <span className="font-mono">
                        {total.totalUsdCents != null
                          ? formatUsd(total.totalUsdCents)
                          : total.totalSats != null
                            ? formatSats(total.totalSats, 'sats')
                            : '…'}
                      </span>
                    </div>
                    {total.totalSats != null && total.totalUsdCents != null && (
                      <div className="text-right font-mono text-[10px] text-subtle">
                        {formatSats(total.totalSats, 'sats')}
                      </div>
                    )}
                    {total.needsFirstAlias ? (
                      <p className="mt-2 text-[10.5px] leading-relaxed text-amber-700">
                        Your first cart needs at least one user seat and one alias.
                        Add an alias to continue.
                      </p>
                    ) : purchasesPaused ? (
                      <p className="mt-2 text-[10.5px] leading-relaxed text-amber-700">
                        Purchases are temporarily paused. Your cart is saved here
                        until buying is available again.
                      </p>
                    ) : STORE_BUILD ? (
                      <p className="mt-2 text-[10.5px] leading-relaxed text-subtle">
                        Workspace purchases are not available in the app yet. Use the
                        web app to buy seats and aliases.
                      </p>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        className="mt-2 w-full justify-center"
                        disabled={
                          busy || !pricing || total.totalSats == null || !total.canCheckout
                        }
                        onClick={() =>
                          pricing &&
                          setPaying({
                            product: 'workspace',
                            domain: domain.domain,
                            seats: total.neededSeats,
                            aliases: total.neededAliases,
                            cart: draft,
                            priceSats: total.totalSats ?? undefined,
                            priceUsd: total.totalUsdCents ?? undefined,
                          })
                        }
                      >
                        Generate invoice
                      </Button>
                    )}
                  </>
                )}
              </div>
            </aside>
          </div>
        </div>
      </div>,
      document.body,
    )

  return (
    <Field
      label="Users and aliases"
      hint="Existing users on this domain and which users hold each alias."
    >
      {summary}
      {dialog}
    </Field>
  )
}

/** Stage a new user (identity + role) in the cart. */
export function AddUserForm({
  domain,
  disabled,
  ownPubkey,
  onAdd,
}: {
  domain: string
  disabled: boolean
  ownPubkey: string | null
  onAdd: (pubkey: string, role: 'member' | 'admin' | 'owner') => boolean
}) {
  const [pubkey, setPubkey] = useState('')
  const [role, setRole] = useState<'member' | 'admin' | 'owner'>('member')
  const [error, setError] = useState<string | null>(null)

  const ownNpub = ownPubkey ? nip19.npubEncode(ownPubkey) : null

  function add() {
    const decoded = decodePubkey(pubkey.trim())
    if (!decoded) {
      setError('Enter an npub (starts with npub1…) or a 64-character hex pubkey.')
      return
    }
    setError(null)
    if (onAdd(decoded, role)) {
      setPubkey('')
      setRole('member')
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-md border border-input p-2.5">
      <div className="text-[11px] font-medium">Add user</div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_auto]">
        <input
          value={pubkey}
          onChange={(e) => setPubkey(e.target.value)}
          placeholder="npub1… or hex pubkey"
          aria-label="Identity pubkey"
          className={`${inputClass} min-w-0`}
          disabled={disabled}
        />
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as 'member' | 'admin' | 'owner')}
          aria-label="Role"
          className={`${inputClass} min-w-0`}
          disabled={disabled}
        >
          <option value="member">Member</option>
          <option value="admin">Admin</option>
          <option value="owner">Owner</option>
        </select>
        <Button
          size="sm"
          onClick={add}
          disabled={disabled || !pubkey.trim()}
          className="w-full whitespace-nowrap sm:w-auto"
        >
          <PlusIcon className="h-3.5 w-3.5" />
          Add to cart
        </Button>
      </div>
      {ownNpub && (
        <button
          type="button"
          onClick={() => setPubkey(ownNpub)}
          disabled={disabled}
          className="self-start text-[11px] text-subtle underline hover:text-foreground disabled:opacity-50"
        >
          Add my identity
        </button>
      )}
      <p className="text-[10.5px] leading-relaxed text-subtle">
        An npub is a Nostr identity in bech32 form; the hex key is the same key
        in raw form. Either works. You will assign aliases on {domain} to this
        user below.
      </p>
      {error && <p className="text-[11.5px] text-destructive">{error}</p>}
    </div>
  )
}

/** Stage a new alias assigned to one or more users (active or pending). */
export function AddAliasForm({
  domain,
  disabled,
  options,
  onAdd,
}: {
  domain: string
  disabled: boolean
  options: Array<{ pubkey: string; label: string; pending: boolean }>
  onAdd: (localPart: string, holders: string[]) => boolean
}) {
  const [localPart, setLocalPart] = useState('')
  const [holders, setHolders] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  function toggle(pubkey: string) {
    setHolders((current) =>
      current.includes(pubkey) ? current.filter((p) => p !== pubkey) : [...current, pubkey],
    )
  }

  function add() {
    if (!LOCAL_PART_RE.test(localPart.trim().toLowerCase())) {
      setError('Enter the alias name (the part before @).')
      return
    }
    if (holders.length === 0) {
      setError('Choose at least one user for this alias.')
      return
    }
    setError(null)
    if (onAdd(localPart, holders)) {
      setLocalPart('')
      setHolders([])
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-md border border-input p-2.5">
      <div className="text-[11px] font-medium">Assign alias</div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-1 rounded border border-input bg-background px-2">
          <input
            value={localPart}
            onChange={(e) => setLocalPart(e.target.value)}
            placeholder="alias"
            aria-label="Alias name"
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[12px] outline-none"
            disabled={disabled}
          />
          <span className="flex-none font-mono text-[11px] text-subtle">@{domain}</span>
        </div>
        <Button
          size="sm"
          onClick={add}
          disabled={disabled || !localPart.trim() || holders.length === 0}
          className="w-full whitespace-nowrap sm:w-auto"
        >
          <PlusIcon className="h-3.5 w-3.5" />
          Add to cart
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Alias users">
        {options.map((o) => {
          const checked = holders.includes(o.pubkey)
          return (
            <label
              key={o.pubkey}
              className={[
                'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px]',
                checked
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-input text-subtle hover:text-foreground',
              ].join(' ')}
            >
              <input
                type="checkbox"
                className="h-3 w-3 accent-primary"
                checked={checked}
                onChange={() => toggle(o.pubkey)}
                disabled={disabled}
              />
              {o.label}
            </label>
          )
        })}
      </div>
      <p className="text-[10.5px] leading-relaxed text-subtle">
        Choose the users who should receive mail at this alias. One alias costs
        the same however many users share it.
      </p>
      {error && <p className="text-[11.5px] text-destructive">{error}</p>}
    </div>
  )
}
