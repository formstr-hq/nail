import type { ActiveSigner } from '@formstr/signer'
import { BLOSSOM_SERVERS_D_TAG } from '@protocol'
import { fetchDmRelays } from './relays'
import { getLocalRelay, queryLocal } from './localRelay'
import { withSignerTimeout } from './signer'
import { KIND_SETTINGS } from './constants'

/**
 * Where the user's preferred Blossom server(s) for mail attachments live.
 *
 * Deliberately NOT the standard BUD-03 kind-10063 "User Server List": a user
 * may want a different server for mail attachments than for their
 * formstr-drive files. And deliberately NOT inside the NIP-44-encrypted
 * `mail-settings` blob (`lib/nostr/settings.ts`) either — the bridge needs to
 * read this without a signer, to pick a server when offloading an inbound
 * SMTP attachment for this user (§ "Inbound" in nostr-bridge). So this is a
 * second, unencrypted event under the same kind/NIP as mail settings
 * (NIP-78 arbitrary app data), distinguished only by its `d` tag — `server`
 * tags directly on the event, exactly BUD-03's tag shape, just not its kind.
 *
 * Queried/published against the account's own kind-10050 DM relays, same as
 * `lib/nostr/settings.ts` — not general outbox routing, so a publish and the
 * read right after it are guaranteed to agree.
 */
export const DEFAULT_BLOSSOM_SERVER = 'https://nostr.download/'

export interface BlossomServerList {
  servers: string[]
  /** True when the account has published this event at all — lets callers
   *  (onboarding) distinguish "no server chosen yet" from "chose the default
   *  on purpose", the same distinction `fetchDmRelayList`'s `hasList` makes
   *  for relays. */
  hasList: boolean
}

export async function fetchBlossomServers(pubkey: string): Promise<BlossomServerList> {
  const relays = await fetchDmRelays(pubkey)
  const events = await queryLocal(
    [{ kinds: [KIND_SETTINGS], authors: [pubkey], '#d': [BLOSSOM_SERVERS_D_TAG], limit: 1 }],
    { relays },
  )

  if (!events.length) return { servers: [DEFAULT_BLOSSOM_SERVER], hasList: false }

  const latest = events.sort((a, b) => b.created_at - a.created_at)[0]
  const servers = latest.tags
    .filter((t) => t[0] === 'server')
    .map((t) => t[1])
    .filter(Boolean) as string[]

  return servers.length
    ? { servers, hasList: true }
    : { servers: [DEFAULT_BLOSSOM_SERVER], hasList: false }
}

/** Plain convenience over `fetchBlossomServers` for send-path callers that
 *  only need the list, not whether it was explicitly chosen. */
export async function blossomServersFor(pubkey: string): Promise<string[]> {
  return (await fetchBlossomServers(pubkey)).servers
}

export async function publishBlossomServers(
  servers: string[],
  pubkey: string,
  active: ActiveSigner,
): Promise<void> {
  const clean = [...new Set(servers.map((s) => s.trim()).filter(Boolean))]
  if (!clean.length) throw new Error('Add at least one Blossom server')

  const event = await withSignerTimeout('signEvent', () =>
    active.signEvent({
      kind: KIND_SETTINGS,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', BLOSSOM_SERVERS_D_TAG], ...clean.map((url) => ['server', url])],
      content: '',
    }),
  )

  const relays = await fetchDmRelays(pubkey)
  const outcomes = await getLocalRelay().publish(event, { relays })
  const accepted = outcomes.filter((o) => o.status === 'accepted')

  if (!accepted.length) {
    const reason = outcomes.find((o) => o.message)?.message ?? 'no relay accepted the event'
    throw new Error(`Could not save Blossom servers: ${reason}`)
  }
}
