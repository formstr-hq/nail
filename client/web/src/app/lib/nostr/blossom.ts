import type { ActiveSigner } from '@formstr/signer'
import type { Event } from 'nostr-tools'
import { getLocalRelay, queryLocal } from './localRelay'
import { withSignerTimeout } from './signer'
import { fetchDmRelays } from './relays'
import {
  DEFAULT_BLOSSOM_SERVERS,
  DEFAULT_RELAYS,
  KIND_BLOSSOM_SERVERS,
} from './constants'

/**
 * The account's attachment servers (BUD-03 kind 10063 list).
 *
 * The bridge reads this public list to decide where to put attachments for a
 * recipient; our client publishes it whenever the user changes their
 * attachment-server choice in onboarding or Settings.
 */
const BLOSSOM_SERVER_TTL_MS = 5 * 60_000
const blossomServerCache = new Map<string, { servers: string[]; expires: number }>()
const blossomServerInFlight = new Map<string, Promise<string[]>>()

export function clearBlossomServerCache(pubkey?: string): void {
  if (pubkey) blossomServerCache.delete(pubkey)
  else blossomServerCache.clear()
}

export async function fetchBlossomServers(pubkey: string): Promise<string[]> {
  const cached = blossomServerCache.get(pubkey)
  if (cached && cached.expires > Date.now()) return cached.servers

  const pending = blossomServerInFlight.get(pubkey)
  if (pending) return pending

  const query = queryBlossomServers(pubkey)
    .then((servers) => {
      blossomServerCache.set(pubkey, { servers, expires: Date.now() + BLOSSOM_SERVER_TTL_MS })
      return servers
    })
    .finally(() => blossomServerInFlight.delete(pubkey))

  blossomServerInFlight.set(pubkey, query)
  return query
}

async function queryBlossomServers(pubkey: string): Promise<string[]> {
  const events = await queryLocal([
    { kinds: [KIND_BLOSSOM_SERVERS], authors: [pubkey], limit: 1 },
  ])
  if (!events.length) return DEFAULT_BLOSSOM_SERVERS

  const latest = events.sort((a: Event, b: Event) => b.created_at - a.created_at)[0]
  const servers = latest.tags
    .filter((t) => t[0] === 'server' && typeof t[1] === 'string')
    .map((t) => t[1].trim())
    .filter(Boolean)
  return servers.length ? servers : DEFAULT_BLOSSOM_SERVERS
}

/**
 * Like fetchDmRelayList: keep "no list yet" distinct from "this is your list"
 * so onboarding can show the recommended Formstr server as a fresh default.
 */
export async function fetchBlossomServerList(
  pubkey: string,
): Promise<{ servers: string[]; hasList: boolean }> {
  const events = await queryLocal([
    { kinds: [KIND_BLOSSOM_SERVERS], authors: [pubkey], limit: 1 },
  ])
  if (!events.length) return { servers: DEFAULT_BLOSSOM_SERVERS, hasList: false }

  const latest = events.sort((a: Event, b: Event) => b.created_at - a.created_at)[0]
  const servers = latest.tags
    .filter((t) => t[0] === 'server' && typeof t[1] === 'string')
    .map((t) => t[1].trim())
    .filter(Boolean)

  return servers.length
    ? { servers, hasList: true }
    : { servers: DEFAULT_BLOSSOM_SERVERS, hasList: false }
}

export async function publishBlossomServers(
  servers: string[],
  pubkey: string,
  active: ActiveSigner,
): Promise<void> {
  const clean = [...new Set(servers.map((s) => s.trim()).filter(Boolean))]
  if (!clean.length) throw new Error('Add at least one attachment server')

  const event = await withSignerTimeout('signEvent', () =>
    active.signEvent({
      kind: KIND_BLOSSOM_SERVERS,
      created_at: Math.floor(Date.now() / 1000),
      tags: clean.map((url) => ['server', url]),
      content: '',
    }),
  )

  const dmRelays = await fetchDmRelays(pubkey).catch(() => DEFAULT_RELAYS)
  // Always broadcast to the defaults too, like the mail-server list, so the
  // bridge and other clients can find it.
  const targets = [...new Set([...dmRelays, ...DEFAULT_RELAYS])]
  const outcomes = await getLocalRelay().publish(event, { relays: targets })
  const accepted = outcomes.filter((o) => o.status === 'accepted')

  if (!accepted.length) {
    const reason = outcomes.find((o) => o.message)?.message ?? 'no server accepted the update'
    throw new Error(`Could not save attachment server: ${reason}`)
  }

  clearBlossomServerCache(pubkey)
}
