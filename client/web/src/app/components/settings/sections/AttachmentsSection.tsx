import { useEffect, useState } from 'react'
import { useAccountStore } from '@/app/store/account'
import { Field } from '@/app/components/settings/Field'
import { BlossomServerSetup } from '@/app/components/settings/BlossomServerSetup'
import { fetchBlossomServers, DEFAULT_BLOSSOM_SERVER } from '@/app/lib/nostr/blossomServers'

export function AttachmentsSection() {
  const { account, active } = useAccountStore()
  const [servers, setServers] = useState<string[] | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!account) return
    let alive = true
    fetchBlossomServers(account.pubkey)
      .then((res) => {
        if (alive) setServers(res.servers)
      })
      .catch(() => {
        if (alive) setServers([DEFAULT_BLOSSOM_SERVER])
      })
    return () => {
      alive = false
    }
  }, [account])

  return (
    <Field
      label="Blossom server"
      hint="Where large attachments you send are encrypted and uploaded. Received attachments are fetched from whatever server the sender used."
    >
      {!account || !active || servers === null ? (
        <p className="text-[11.5px] text-subtle">Loading your Blossom servers…</p>
      ) : (
        <BlossomServerSetup
          initialServers={servers}
          pubkey={account.pubkey}
          active={active}
          onSaved={(next) => {
            setServers(next)
            setSaved(true)
          }}
        />
      )}
      {saved && <p className="text-[11.5px] text-emerald-600 dark:text-emerald-500">Saved.</p>}
    </Field>
  )
}
