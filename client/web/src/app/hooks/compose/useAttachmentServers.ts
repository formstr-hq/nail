import { useEffect, useState } from 'react'
import { fetchBlossomServerList } from '@/app/lib/nostr/blossom'
import { DEFAULT_BLOSSOM_SERVERS, FORMSTR_BLOSSOM_URL } from '@/app/lib/nostr/constants'
import { resolveServerChoice } from '@/app/lib/servers'
import type { MailSettings } from '@/app/lib/nostr/settings'

async function loadServers(pubkey: string, settings: MailSettings): Promise<string[]> {
  const list = await fetchBlossomServerList(pubkey).catch(() => ({
    servers: DEFAULT_BLOSSOM_SERVERS,
    hasList: false,
  }))
  return resolveServerChoice(list, FORMSTR_BLOSSOM_URL, settings.formstrBlossomEnabled).current
}

/**
 * Which of the user's attachment servers this message's files go to.
 *
 * All of them unless some are unticked, so a file survives one server going
 * away. The choice lasts for this message; the list itself lives in Settings.
 */
export function useAttachmentServers({
  pubkey,
  settings,
  enabled,
}: {
  pubkey: string | undefined
  settings: MailSettings
  /** Only look the list up once there is something to upload. */
  enabled: boolean
}) {
  const [servers, setServers] = useState<string[] | null>(null)
  const [unticked, setUnticked] = useState<string[]>([])

  // Saving Settings replaces `settings`, so an edited list is picked up here.
  useEffect(() => {
    if (!enabled || !pubkey) return
    let alive = true
    void loadServers(pubkey, settings).then((next) => {
      if (alive) setServers(next)
    })
    return () => {
      alive = false
    }
  }, [enabled, pubkey, settings])

  const pick = (all: string[]) => all.filter((server) => !unticked.includes(server))

  return {
    /** The user's servers; null while loading. */
    servers,
    selected: pick(servers ?? []),
    toggle: (server: string) =>
      setUnticked((current) =>
        current.includes(server) ? current.filter((s) => s !== server) : [...current, server],
      ),
    /** The servers to upload to, waiting for the list if it is still loading. */
    resolveSelected: async () =>
      pick(servers ?? (pubkey ? await loadServers(pubkey, settings) : [])),
  }
}
