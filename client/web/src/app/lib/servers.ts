/**
 * Mail-server (relay) and attachment-server (Blossom) choices.
 *
 * The UI deliberately talks about "servers" rather than protocol names: a user
 * is choosing where their encrypted mail and attachments live. Formstr's
 * servers are on by default for everyone; turning one off is an explicit
 * preference stored in the encrypted settings blob.
 */

export const RELAY_PUBLIC_INDEX_URL = 'https://nostr.watch/relays/'
export const BLOSSOM_PUBLIC_INDEX_URL = 'https://blossomservers.com/'

export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function serverKey(raw: string): string {
  return normalizeServerUrl(raw).toLowerCase()
}

/** Validate a mail-server address (a websocket URL). */
export function normalizeMailServer(raw: string): string | null {
  const trimmed = normalizeServerUrl(raw)
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null
    return trimmed
  } catch {
    return null
  }
}

/** Validate an attachment-server address (an HTTP(S) URL). */
export function normalizeAttachmentServer(raw: string): string | null {
  const trimmed = normalizeServerUrl(raw)
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:') return null
    return trimmed
  } catch {
    return null
  }
}

/** The servers actually used for an account: default (when on) + extras. */
export function effectiveServers(
  defaultEnabled: boolean,
  defaultServer: string,
  extras: readonly string[],
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const normalized = normalizeServerUrl(raw)
    const key = serverKey(normalized)
    if (!normalized || !key || seen.has(key)) return
    seen.add(key)
    out.push(normalized)
  }
  if (defaultEnabled) add(defaultServer)
  for (const server of extras) add(server)
  return out
}

/** True when a choice has at least one server to store the data. */
export function hasUsableServer(defaultEnabled: boolean, extras: readonly string[]): boolean {
  return defaultEnabled || extras.some((s) => Boolean(normalizeServerUrl(s)))
}

/**
 * Split a stored server list into "does it include the default?" and the
 * user's extra servers.
 */
export function splitServerList(
  servers: readonly string[],
  defaultServer: string,
): { includesDefault: boolean; extras: string[] } {
  const defaultKey = serverKey(defaultServer)
  let includesDefault = false
  const extras: string[] = []
  const seen = new Set<string>()
  for (const raw of servers) {
    const normalized = normalizeServerUrl(raw)
    const key = serverKey(normalized)
    if (!normalized || !key) continue
    if (key === defaultKey) {
      includesDefault = true
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    extras.push(normalized)
  }
  return { includesDefault, extras }
}

/**
 * What to show for an account's server choice, and what is in effect now.
 *
 * A published list is the single source of truth: mail is routed by it, so the
 * Formstr toggle must say what the list says. The synced preference (absent
 * means on) only decides when there is no list yet. Without a list, `servers`
 * holds the app's lookup fallbacks, which the user never chose, so they are not
 * shown as extras (saving would publish them as the user's own).
 */
export function resolveServerChoice(
  list: { servers: readonly string[]; hasList: boolean },
  defaultServer: string,
  preference: boolean | undefined,
): { defaultOn: boolean; extras: string[]; current: string[] } {
  const { includesDefault, extras } = splitServerList(
    list.hasList ? list.servers : [],
    defaultServer,
  )
  const defaultOn = list.hasList ? includesDefault : preference !== false
  return { defaultOn, extras, current: effectiveServers(defaultOn, defaultServer, extras) }
}
