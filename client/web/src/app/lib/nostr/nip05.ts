import { splitAddress } from '@protocol'
import { apiUrl } from '@/app/lib/api/config'

/**
 * What the sender-proof derivation knows about an address's NIP-05 record.
 *
 * `skipped` means there is nothing to look up (no address-shaped claim, or a
 * `<npub>@…` sender whose ownership is provable from the key itself), so no
 * check is outstanding and none should be implied.
 */
export type Nip05State =
  | { status: 'skipped' }
  | { status: 'resolving' }
  | { status: 'resolved'; pubkey: string | null }

/**
 * An authorization lookup, where "could not check" must never be mistaken for
 * "checked and found nothing". `probeNip05`'s null collapses the two because
 * recipient routing only needs "is this Nostr-native here"; sending needs to
 * tell a liar apart from an outage.
 */
export type Nip05Lookup =
  | { status: 'found'; pubkey: string; pubkeys: string[] }
  | { status: 'not-found' }
  | { status: 'error'; message: string }

const PROBE_TIMEOUT_MS = 1500
// The bridge's own `_smtp` record is on the critical send path and, unlike a
// recipient probe, times out fail-closed (no bridge = cannot send at all). The
// hosted mailstr.app well-known answers in ~1–2s cold, so the recipient budget
// would routinely lose that race and cache a spurious negative for the session.
export const BRIDGE_PROBE_TIMEOUT_MS = 4000
const NEGATIVE_TTL_MS = 24 * 60 * 60_000
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60_000

type Entry = { pubkey: string | null; pubkeys: string[] | null; expires: number }
const cache = new Map<string, Entry>()
const inFlight = new Map<string, Promise<string[] | null>>()

/**
 * How many NIP-05 fetches may be in flight at once.
 *
 * Render-time sender-proof derivation probes every distinct address on screen,
 * and recipient resolution probes every recipient — both can fan out over an
 * arbitrary number of domains at once. The browser would queue the sockets
 * anyway; this bounds the work at the source so the load is explicit, and
 * per-address `inFlight` dedup means repeated callers share one slot.
 */
const MAX_CONCURRENT_PROBES = 4
let activeProbes = 0
const probeWaiters: Array<() => void> = []

function acquireProbeSlot(): Promise<void> {
  if (activeProbes < MAX_CONCURRENT_PROBES) {
    activeProbes += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => probeWaiters.push(resolve))
}

function releaseProbeSlot(): void {
  const next = probeWaiters.shift()
  if (next) {
    // Hand the slot straight to the next waiter — the count stays the same.
    next()
  } else {
    activeProbes -= 1
  }
}

/**
 * Domains known not to serve NIP-05.
 *
 * Seeded into the cache rather than used as a routing rule. A maintained
 * "these are legacy" routing list can only ever cover a handful of the
 * thousands of real mail domains, so the general case pays the probe anyway —
 * and a stale entry would misroute mail permanently. As a cache seed, a stale
 * entry costs exactly one probe.
 */
const KNOWN_LEGACY = [
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'yahoo.com', 'proton.me', 'protonmail.com', 'icloud.com', 'me.com', 'aol.com',
]

/**
 * Is `domain` one of the known-not-Nostr email providers? These never serve a
 * NIP-05 record, so a recipient on one is always delivered through the bridge.
 * Used by the composer's pre-emptive guard to block an npub From only when a
 * recipient is *definitely* legacy — avoiding false positives on NIP-05 names
 * hosted on unfamiliar domains, which resolve directly over Nostr. The
 * authoritative check is in `buildWraps` (via `resolveRecipients`); this is the
 * in-composer preview, so it only fires on the certain case.
 */
export function isKnownLegacyDomain(domain: string): boolean {
  return KNOWN_LEGACY.includes(domain.toLowerCase())
}

function seedNegativeCache(): void {
  for (const domain of KNOWN_LEGACY) {
    cache.set(`__domain__:${domain}`, { pubkey: null, pubkeys: null, expires: Infinity })
  }
}
seedNegativeCache()

/**
 * How long an authorization verdict may be reused.
 *
 * Deliberately far shorter than the routing cache: a long positive lets a
 * former owner keep sending as a transferred name, and a long negative locks a
 * freshly registered alias out of its own mailbox. Errors are never cached at
 * all, so one timeout cannot strand the sender for the rest of the session.
 */
const AUTH_TTL_MS = 60_000
const authCache = new Map<
  string,
  { verdict: Exclude<Nip05Lookup, { status: 'error' }>; expires: number }
>()
const authInFlight = new Map<string, Promise<Nip05Lookup>>()

export function clearProbeCache(): void {
  cache.clear()
  inFlight.clear()
  authCache.clear()
  authInFlight.clear()
  // In-flight fetches keep their slots until they settle (their `finally`
  // releases them and their now-dropped result is discarded), so the slot
  // accounting stays consistent and parked waiters drain normally.
  seedNegativeCache()
}

/**
 * The cached outcome for `address`, if one is fresh — no fetch, no side
 * effect. Render-time consumers (sender-proof derivation) use this to answer
 * synchronously on repeat renders and only kick off `probeNip05` on a miss,
 * so a cached negative never flashes "checking" again.
 */
export function peekNip05(address: string): { pubkey: string | null } | null {
  const entry = peekEntry(address)
  return entry ? { pubkey: entry.pubkey } : null
}

/** As `peekNip05`, but every holder of the address. */
export function peekNip05All(address: string): { pubkeys: string[] | null } | null {
  const entry = peekEntry(address)
  return entry ? { pubkeys: entry.pubkeys } : null
}

function peekEntry(address: string): Entry | null {
  const parts = splitAddress(address)
  if (!parts) return null
  const domainEntry = cache.get(`__domain__:${parts.domain}`)
  if (domainEntry && domainEntry.expires > Date.now()) return domainEntry
  const cached = cache.get(`${parts.localpart}@${parts.domain}`)
  if (cached && cached.expires > Date.now()) return cached
  return null
}

/**
 * Resolve `address` for an AUTHORIZATION decision (may this key send as it?).
 *
 * Mirrors `nostr-bridge`'s `lookupNip05` rather than the routing probe above,
 * because the two have different costs for being wrong:
 *
 * - A domain that answers with a usable NIP-05 document but does not list the
 *   name is not the final word. A managed/workspace domain may publish a
 *   well-known for other names while its records live in the backend, and a
 *   just-registered alias can trail a CDN-cached well-known. Ask the backend
 *   resolver, exactly as the bridge does, so the client never refuses mail the
 *   bridge would accept.
 * - A missing or unusable well-known is not "not owned" either. It means the
 *   domain does not serve NIP-05 (the tenant case) or the lookup failed; the
 *   resolver decides, and if it cannot be consulted the result is `error`.
 *
 * Errors are deliberately NOT cached: the send guard surfaces them as a
 * transient "could not verify" and a retry must actually retry.
 */
export async function lookupNip05ForAuth(
  address: string,
  timeoutMs: number = BRIDGE_PROBE_TIMEOUT_MS,
  preferResolver = false,
): Promise<Nip05Lookup> {
  const parts = splitAddress(address)
  if (!parts) return { status: 'error', message: `malformed address: ${address}` }

  const key = `${parts.localpart}@${parts.domain}${preferResolver ? '#holders' : ''}`
  const cached = authCache.get(key)
  if (cached && cached.expires > Date.now()) return cached.verdict

  const pending = authInFlight.get(key)
  if (pending) return pending

  const query = (async (): Promise<Nip05Lookup> => {
    // A local/workspace address may have several holders. The backend resolver
    // is the authority; a single-valued well-known would hide the co-holders.
    if (preferResolver) {
      const viaResolver = await probeResolver(address, timeoutMs)
      if (viaResolver === null) return { status: 'not-found' }
      if (viaResolver === undefined) {
        return { status: 'error', message: `NIP-05 lookup failed for ${address}` }
      }
      return { status: 'found', pubkey: viaResolver[0], pubkeys: viaResolver }
    }

    // "answered" carries a usable document; "absent" is a 404; "unusable" is
    // no usable answer at all (network failure, non-2xx, non-JSON body).
    let wellKnown:
      | { kind: 'found'; pubkeys: string[] }
      | { kind: 'answered'; names?: Record<string, string> }
      | { kind: 'absent' }
      | { kind: 'unusable' }

    try {
      const res = await fetch(
        `https://${parts.domain}/.well-known/nostr.json?name=${encodeURIComponent(parts.localpart)}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      )
      if (res.status === 404) {
        wellKnown = { kind: 'absent' }
      } else if (!res.ok) {
        wellKnown = { kind: 'unusable' }
      } else {
        try {
          const json = (await res.json()) as { names?: Record<string, string> }
          const pubkey = json.names?.[parts.localpart]
          wellKnown = pubkey
            ? { kind: 'found', pubkeys: [pubkey] }
            : { kind: 'answered', names: json.names }
        } catch {
          // An SPA answering 200 for every path lands here, not in "absent".
          wellKnown = { kind: 'unusable' }
        }
      }
    } catch {
      wellKnown = { kind: 'unusable' }
    }

    if (wellKnown.kind === 'found') {
      return { status: 'found', pubkey: wellKnown.pubkeys[0], pubkeys: wellKnown.pubkeys }
    }

    const viaResolver = await probeResolver(address, timeoutMs)
    if (viaResolver) return { status: 'found', pubkey: viaResolver[0], pubkeys: viaResolver }

    // A document did answer and simply lacks this name: normally its final
    // answer. No usable document at all + resolver unreachable is a genuine
    // "could not check", never a permanent negative. The bridge treats a
    // resolver error here as not-found; the client must not, because that
    // would print "you do not own this" for a lookup that never completed.
    if (viaResolver === undefined) {
      return { status: 'error', message: `NIP-05 lookup failed for ${address}` }
    }
    return { status: 'not-found' }
  })()
    .then((verdict) => {
      if (verdict.status !== 'error') {
        authCache.set(key, { verdict, expires: Date.now() + AUTH_TTL_MS })
      }
      return verdict
    })
    .finally(() => authInFlight.delete(key))

  authInFlight.set(key, query)
  return query
}

/**
 * The backend resolver, for addresses whose own domain serves no well-known.
 *
 * A workspace (tenant) domain has no web presence at all, so the direct probe
 * above can never succeed for it. The backend already holds those records and
 * exposes them at `/api/nip-05/resolve` — the same endpoint the bridge uses.
 *
 * Returns `undefined` when the fallback could not be consulted (network error,
 * non-OK status), which callers must treat as "unknown", NOT as "not Nostr".
 * The distinction matters on the routing path: a negative here sends mail
 * through the legacy bridge instead of Nostr-direct.
 */
async function probeResolver(address: string, timeoutMs: number): Promise<string[] | null | undefined> {
  try {
    const res = await fetch(
      apiUrl(`/api/nip-05/resolve?address=${encodeURIComponent(address)}`),
      { signal: AbortSignal.timeout(timeoutMs) },
    )
    if (res.status === 404) return null
    if (!res.ok) return undefined
    const json = (await res.json()) as { pubkey?: string; pubkeys?: unknown }
    const list = Array.isArray(json.pubkeys)
      ? [...new Set(json.pubkeys.filter((p): p is string => typeof p === 'string' && p.length > 0))]
      : []
    if (list.length === 0 && typeof json.pubkey === 'string' && json.pubkey) list.push(json.pubkey)
    return list.length > 0 ? list : null
  } catch {
    return undefined
  }
}

/**
 * Look up every holder of an address via NIP-05, bounded and cached.
 *
 * The timeout is fail-safe rather than fail-open: on timeout this resolves to
 * null and the caller routes to the bridge, so the worst case is a detour
 * through legacy email instead of a hung compose window.
 *
 * CORS failure, 404 and `{"names":{}}` are all "not Nostr-native here" for
 * routing purposes, so they share a return value — but only negatives get the
 * short TTL, so a transient network blip cannot mark a domain legacy forever.
 *
 * A NIP-05 document is single-valued, so a well-known hit is one holder. A
 * workspace address may have several; the backend resolver returns them all.
 */
export async function probeNip05All(
  address: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
  preferResolver = false,
): Promise<string[] | null> {
  const parts = splitAddress(address)
  if (!parts) return null

  const key = `${parts.localpart}@${parts.domain}`
  if (!preferResolver) {
    const domainEntry = cache.get(`__domain__:${parts.domain}`)
    if (domainEntry && domainEntry.expires > Date.now()) return null

    const cached = cache.get(key)
    if (cached && cached.expires > Date.now()) return cached.pubkeys

    const pending = inFlight.get(key)
    if (pending) return pending
  }

  const query = (async (): Promise<string[] | null> => {
    await acquireProbeSlot()
    try {
      // A local/workspace address may be held by several npubs. The backend
      // resolver knows all of them; a NIP-05 document only knows one.
      if (!preferResolver) {
        // A domain that serves a usable NIP-05 document is authoritative: a hit
        // resolves, a miss is a definitive no. Deliberately no resolver call
        // here — it would leak every typed recipient to our backend, and a
        // domain that answers does not need it.
        try {
          const res = await fetch(
            `https://${parts.domain}/.well-known/nostr.json?name=${encodeURIComponent(parts.localpart)}`,
            { signal: AbortSignal.timeout(timeoutMs) },
          )
          if (res.ok) {
            const json = (await res.json()) as { names?: Record<string, string> }
            const pubkey = json.names?.[parts.localpart]
            return pubkey ? [pubkey] : null
          }
        } catch {
          // Unreachable: fall through to the resolver — this is the tenant case.
        }
      }
      // No usable well-known. The backend resolver is the only other source,
      // and it is the one that knows workspace addresses.
      return (await probeResolver(address, timeoutMs)) ?? null
    } finally {
      releaseProbeSlot()
    }
  })()
    .then((pubkeys) => {
      cache.set(key, {
        pubkey: pubkeys?.[0] ?? null,
        pubkeys,
        expires: Date.now() + (pubkeys ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
      })
      return pubkeys
    })
    .finally(() => inFlight.delete(key))

  inFlight.set(key, query)
  return query
}

/**
 * The first holder, for callers that need one pubkey (the bridge alias, the
 * sender-proof preview). Routing uses `probeNip05All`.
 */
export async function probeNip05(
  address: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<string | null> {
  const all = await probeNip05All(address, timeoutMs)
  return all?.[0] ?? null
}
