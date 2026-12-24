import { useCallback, useEffect, useState } from 'react'
import { nip19 } from 'nostr-tools'
import type { ActiveSigner } from '@formstr/signer'
import { Button } from '@/app/components/ui/Button'
import { PlusIcon } from '@/app/components/ui/icons'
import { Field, inputClass } from '@/app/components/settings/Field'
import {
  addAddressHolder,
  assignMember,
  fetchMembers,
  removeAddressHolder,
  revokeMember,
  revokeMemberAddress,
  type SeatView,
  type WorkspaceDomain,
  type WorkspaceMember,
  type WorkspaceMemberAddress,
} from '@/app/lib/api/workspace'
import { MemberRow } from './memberRow'
import { decodePubkey } from './workspaceUi'

/**
 * Members and their addresses — the Participants tab.
 *
 * An address belongs to an identity (pubkey), and one identity may hold
 * several addresses — the same thing a platform account does with aliases —
 * so this lists addresses under the member rather than assuming one each.
 * Seats are counted per address, so the seat line stays honest as addresses
 * are added and removed.
 */
export function MembersPanel({
  active,
  domain,
  disabled,
  ownPubkey,
  onChanged,
  refreshToken,
  onSeats,
}: {
  active: ActiveSigner
  domain: WorkspaceDomain
  disabled: boolean
  ownPubkey: string | null
  /** Called after any change so the parent can refresh seats/domain state. */
  onChanged: () => Promise<void> | void
  /** Bump to force a refetch (e.g. after a seat purchase). */
  refreshToken?: number
  /** Reports seat usage so the parent's progress trail and billing gate stay accurate. */
  onSeats?: (seats: SeatView) => void
}) {
  const [members, setMembers] = useState<WorkspaceMember[]>([])
  const [seats, setSeats] = useState<SeatView | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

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

  const memberFull = !!seats && seats.available <= 0
  const addressFull = !!seats?.addresses && seats.addresses.used >= seats.addresses.capacity
  const outOfSeats = !disabled && (memberFull || addressFull)

  return (
    <Field
      label="Members"
      hint={
        disabled
          ? 'Verify the domain and start its term before assigning addresses.'
          : seats
            ? outOfSeats
              ? memberFull
                ? `No member seats left on this domain (all ${seats.total} are used). Buy a seat to add a person.`
                : `No address credits left on this domain (${seats.addresses?.used ?? 0} of ${seats.addresses?.capacity ?? 0} used). Remove an address or buy a pack.`
              : `${seats.available} of ${seats.total} member seats available. ` +
                `Addresses use ${seats.addresses?.used ?? 0} of ${seats.addresses?.capacity ?? 0}. ` +
                'Each seat includes two addresses; a shared address uses one.'
            : undefined
      }
    >
      {outOfSeats && (
        <p className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11.5px] leading-relaxed text-amber-700">
          {memberFull
            ? 'Every member seat on this domain is taken, so another person cannot be added until you buy a seat.'
            : 'Every address credit on this domain is in use. Remove an address or buy an address pack before adding another.'}{' '}
          Use <span className="font-medium">Billing</span> to add capacity.
        </p>
      )}

      {members.length > 0 && (
        <div className="mb-2 flex flex-col gap-1.5">
          {members.map((m) => (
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
      )}

      <AddMemberForm
        active={active}
        domain={domain.domain}
        disabled={disabled}
        ownPubkey={ownPubkey}
        onAssigned={async () => {
          await load()
          await onChanged()
        }}
      />
      {message && <p className="mt-1.5 text-[11.5px] text-subtle">{message}</p>}
    </Field>
  )
}

/**
 * Assign an address to an identity.
 *
 * Accepts an npub or a hex pubkey because an admin copying an identity out of a
 * nostr client will almost always have the npub, while the backend takes hex —
 * both are shown, and "Use my identity" fills in the signed-in account so the
 * common case is one tap plus a name.
 */
export function AddMemberForm({
  active,
  domain,
  disabled,
  ownPubkey,
  onAssigned,
}: {
  active: ActiveSigner
  domain: string
  disabled: boolean
  ownPubkey: string | null
  onAssigned: () => Promise<void> | void
}) {
  const [name, setName] = useState('')
  const [pubkey, setPubkey] = useState('')
  const [role, setRole] = useState<'member' | 'admin' | 'owner'>('member')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const ownNpub = ownPubkey ? nip19.npubEncode(ownPubkey) : null

  async function assign() {
    setBusy(true)
    setError(null)
    try {
      const decoded = decodePubkey(pubkey.trim())
      if (!decoded) {
        setError('Enter an npub (starts with npub1…) or a 64-character hex pubkey.')
        return
      }
      const localPart = name.trim().toLowerCase()
      if (!localPart) {
        setError('Enter the address name (the part before @).')
        return
      }
      await assignMember(active, domain, { pubkey: decoded, name: localPart, role })
      setPubkey('')
      setName('')
      await onAssigned()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="address name"
          aria-label="Address name"
          className={inputClass}
          disabled={disabled || busy}
        />
        <input
          value={pubkey}
          onChange={(e) => setPubkey(e.target.value)}
          placeholder="npub1… or hex pubkey"
          aria-label="Identity pubkey"
          className={inputClass}
          disabled={disabled || busy}
        />
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as 'member' | 'admin' | 'owner')}
          aria-label="Role"
          className={`${inputClass} sm:w-28`}
          disabled={disabled || busy}
        >
          <option value="member">Member</option>
          <option value="admin">Admin</option>
          <option value="owner">Owner</option>
        </select>
        <Button
          size="sm"
          onClick={() => void assign()}
          disabled={disabled || busy || !name.trim() || !pubkey.trim()}
        >
          <PlusIcon className="h-3.5 w-3.5" />
          Assign
        </Button>
      </div>

      {ownNpub && (
        <button
          type="button"
          onClick={() => setPubkey(ownNpub)}
          disabled={disabled || busy}
          className="self-start text-[11px] text-subtle underline hover:text-foreground disabled:opacity-50"
        >
          Add my identity
        </button>
      )}

      <p className="text-[10.5px] leading-relaxed text-subtle">
        An npub is a Nostr identity in bech32 form; the hex key is the same key
        in raw form. Either works — paste whichever your Nostr client shows.
        You can add several addresses to the same identity. Each person uses one
        member seat; each seat includes two addresses, and an address can be
        shared by several people.
      </p>

      {error && <p className="text-[11.5px] text-destructive">{error}</p>}
    </div>
  )
}
