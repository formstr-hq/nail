import { useState } from 'react'
import { Button } from '@/app/components/ui/Button'
import { PlusIcon } from '@/app/components/ui/icons'
import type { AddressHolder, WorkspaceMember, WorkspaceMemberAddress } from '@/app/lib/api/workspace'
import { decodePubkey, shortPubkey } from './workspaceUi'

/** One member, with every address they hold and each address's holders. */
export function MemberRow({
  member,
  domain,
  busy,
  onRevokeAddress,
  onAddHolder,
  onRemoveHolder,
  onRemove,
}: {
  member: WorkspaceMember
  domain: string
  busy: boolean
  onRevokeAddress: (address: WorkspaceMemberAddress) => void
  onAddHolder: (address: WorkspaceMemberAddress, pubkey: string) => Promise<void>
  onRemoveHolder: (address: WorkspaceMemberAddress, pubkey: string) => void
  onRemove: () => void
}) {
  const [adding, setAdding] = useState<number | null>(null)
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)

  // Fall back to the legacy single-address shape for responses without the
  // address set (older backend), so the row never renders empty.
  const addresses: WorkspaceMemberAddress[] =
    member.addresses && member.addresses.length > 0
      ? member.addresses
      : member.nip05_id != null
        ? [
            {
              id: 0,
              member_id: member.id,
              nip05_id: member.nip05_id,
              status: 'active',
              address: member.address ?? null,
              local_part: member.local_part ?? null,
              is_public: true,
            },
          ]
        : []

  async function add(address: WorkspaceMemberAddress) {
    const decoded = decodePubkey(input.trim())
    if (!decoded) {
      setError('Enter an npub (starts with npub1…) or a 64-character hex pubkey.')
      return
    }
    setError(null)
    try {
      await onAddHolder(address, decoded)
      setInput('')
      setAdding(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="rounded-md border border-input px-3 py-2">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[11px]">
            {addresses.length === 0 && <span className="text-subtle">no alias yet</span>}
            {addresses.length > 0 &&
              `${addresses.length} alias${addresses.length === 1 ? '' : 'es'}`}
          </div>
          <div className="truncate font-mono text-[10px] text-subtle" title={member.pubkey}>
            {shortPubkey(member.pubkey)}
          </div>
        </div>
        <span className="flex-none text-[10px] uppercase text-subtle">{member.role}</span>
        {member.role !== 'owner' && (
          <Button size="sm" variant="ghost" onClick={onRemove} disabled={busy}>
            Remove
          </Button>
        )}
      </div>

      {addresses.length > 0 && (
        <div className="mt-1.5 flex flex-col gap-1.5">
          {addresses.map((a) => {
            const holders: AddressHolder[] =
              a.holders && a.holders.length > 0
                ? a.holders
                : [{ id: a.id, pubkey: member.pubkey, is_public: a.is_public ?? true }]
            return (
              <div key={`${a.id}-${a.nip05_id}`} className="rounded border border-input bg-muted/40 px-2 py-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                    {a.address ?? `${a.local_part ?? '?'}@${domain}`}
                  </span>
                  {a.is_public && (
                    <span className="flex-none rounded bg-background px-1 py-0.5 text-[9px] uppercase text-subtle">
                      public
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={`Revoke ${a.address ?? a.local_part}`}
                    title="Revoke this address for every holder"
                    onClick={() => onRevokeAddress(a)}
                    disabled={busy}
                    className="flex h-4 w-4 flex-none items-center justify-center rounded-full text-subtle hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                  >
                    ×
                  </button>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  {holders.map((h) => (
                    <span
                      key={h.pubkey}
                      className="inline-flex items-center gap-1 rounded-full border border-input bg-background py-0.5 pl-2 pr-1 font-mono text-[10px]"
                      title={h.pubkey}
                    >
                      {shortPubkey(h.pubkey)}
                      {h.is_public && <span className="text-[9px] text-subtle">public</span>}
                      <button
                        type="button"
                        aria-label={`Remove ${shortPubkey(h.pubkey)} from ${a.address ?? a.local_part}`}
                        title="Remove this person from the address"
                        onClick={() => onRemoveHolder(a, h.pubkey)}
                        disabled={busy}
                        className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-subtle hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      setAdding(adding === a.id ? null : a.id)
                      setError(null)
                    }}
                    disabled={busy}
                    className="inline-flex items-center gap-0.5 rounded-full border border-dashed border-input px-2 py-0.5 text-[10px] text-subtle hover:text-foreground disabled:opacity-50"
                  >
                    <PlusIcon className="h-3 w-3" /> person
                  </button>
                </div>

                {adding === a.id && (
                  <div className="mt-1.5 flex flex-col gap-1">
                    <div className="flex gap-1">
                      <input
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        placeholder="npub1… or hex pubkey"
                        aria-label={`Add a holder to ${a.address ?? a.local_part}`}
                        className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 font-mono text-[10.5px]"
                        disabled={busy}
                      />
                      <Button size="sm" onClick={() => void add(a)} disabled={busy || !input.trim()}>
                        Add
                      </Button>
                    </div>
                    {error && <p className="text-[10.5px] text-destructive">{error}</p>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
