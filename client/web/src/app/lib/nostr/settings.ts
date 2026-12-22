import type { Event } from 'nostr-tools'
import type { ActiveSigner } from '@formstr/signer'
import type { FolderEntry, LabelEntry } from '@/app/types/mail'
import { fetchDmRelays } from './relays'
import { getLocalRelay, queryLocal } from './localRelay'
import { withSignerTimeout } from './signer'
import { BRIDGE_DOMAIN, KIND_SETTINGS } from './constants'

const SETTINGS_D_TAG = 'mail-settings'

/**
 * Time each stage of a settings round-trip and name the one that stalls.
 *
 * Settings cross three very different components — the signer (which may be a
 * browser extension or a NIP-46 bunker on the far side of a relay), the relay
 * query, and the publish. Only the last two have timeouts, so a signer that
 * never answers leaves the UI on "Saving…" forever with nothing in the console.
 * Traces are dev-only; a real failure still logs in production.
 */
async function stage<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now()
  let stall: ReturnType<typeof setTimeout> | undefined
  if (import.meta.env.DEV) {
    stall = setTimeout(
      () => console.warn(`[settings] "${label}" still pending after 5s — the stall is here`),
      5000,
    )
  }
  try {
    const result = await fn()
    if (import.meta.env.DEV) {
      console.debug(`[settings] ${label}: ok in ${Math.round(performance.now() - t0)}ms`)
    }
    return result
  } catch (e) {
    console.error(`[settings] ${label}: FAILED after ${Math.round(performance.now() - t0)}ms`, e)
    throw e
  } finally {
    clearTimeout(stall)
  }
}

export interface MailSettings {
  senderAddress?: string   // e.g. alice@mailstr.app
  signature?: string       // appended to outgoing emails
  bridgeDomains?: string[] // preferred bridge domains
  /**
   * Whether Formstr's default mail server is enabled. Absent means on for
   * everyone; only an explicit `false` turns it off (the UI requires another
   * configured server before allowing that).
   */
  formstrRelayEnabled?: boolean
  /**
   * Whether Formstr's default attachment server is enabled. Same rule as
   * `formstrRelayEnabled`: absent means on, `false` means explicitly off.
   */
  formstrBlossomEnabled?: boolean
  onboardedAt?: number     // ms epoch the user finished relay onboarding; its
                           // presence is the "seen once, any device" flag —
                           // this event is NIP-44 synced across devices
  /**
   * Addresses pinned to the top of the sidebar Inboxes list, lowercased.
   * Absent means the user has not pinned anything; the sidebar then shows only
   * the current address and the full searchable address picker.
   */
  pinnedInboxes?: string[]
  /**
   * Folder definitions (NIP-XX § Folders). Absent means the client's defaults
   * (Inbox, Sent, Archive, Spam with `match: { spam: true }`, Trash). The
   * per-message folder lives in kind-34578, keyed by gift-wrap id.
   */
  folders?: FolderEntry[]
  /** Label definitions (§ Labels). Unlike folders, a message may carry many. */
  labels?: LabelEntry[]
  mailIndexKey?: string    // 32-byte hex secret keying the HMAC that obfuscates
                           // per-mail metadata coordinates (see mailMeta.ts).
                           // Generated once, then synced here so every device
                           // derives the same opaque `d` tags. Never leaves the
                           // encrypted settings blob.

  // ── OpenPGP (see lib/pgp/). Content-level encryption on top of the gift-wrap
  // transport, for interop with the outside email world. ──
  //
  // Keys are PER ALIAS, not one per account. Binding every alias to a single key
  // (as user IDs, and by publishing them together to a keyserver) would link
  // those addresses publicly and permanently — the exact privacy leak aliases
  // exist to prevent. So each address gets its own distinct keypair, and nothing
  // cryptographically ties one alias to another.
  //
  // Each alias carries a DUAL set — a v4-packet (GnuPG-compatible) pair plus a
  // v6-format pair — because some mail services cannot yet parse v6 keys. Both
  // public halves are published to WKD concatenated, and outbound mail is
  // encrypted to both.
  pgpKeys?: Record<string, PgpKeypair> // Own keypairs, keyed by lowercased
                           // address. Private keys ride inside this NIP-44-
                           // encrypted settings blob (like mailIndexKey) — synced
                           // across devices, never on a server in the clear.
  pgpKeyring?: Record<string, string> // Correspondents' ARMORED PUBLIC keys,
                           // keyed by lowercased email address. Public keys only —
                           // safe to sync. Populated by manual import and by
                           // keyserver discovery.
}

/**
 * One of the user's own alias key slots. A single `PgpKeypair` (the pre-dual
 * shape) is still understood — `v4`/`v6` are optional until migrated, and
 * helpers fall back to treating the top-level pair as whichever version it is.
 */
export interface PgpKeypair {
  publicKey: string        // armored public key — safe to publish
  privateKey: string       // armored private key — secret; stored UNLOCKED by
                           // Mailstr policy, passphrase-locked only on legacy
                           // entries (passphraseProtected true) and exported
                           // copies
  fingerprint: string      // this key's fingerprint, for session-passphrase keying
  passphraseProtected?: boolean // true when privateKey is passphrase-locked
  /** The v4-packet (GnuPG-compatible) half of the dual set, when generated. */
  v4?: KeyHalf
  /** The v6-format half of the dual set, when generated. */
  v6?: KeyHalf
}

/** One half of a dual key set. */
export interface KeyHalf {
  publicKey: string
  privateKey: string
  fingerprint: string
}

export async function saveSettings(
  settings: MailSettings,
  pubkey: string,
  active: ActiveSigner,
): Promise<void> {
  // Private settings are NIP-44 encrypted to self
  const encrypted = await stage('signer.nip44Encrypt', () =>
    withSignerTimeout('nip44Encrypt', () =>
      active.nip44Encrypt(pubkey, JSON.stringify(settings)),
    ),
  )

  const event = await stage('signer.signEvent', () =>
    withSignerTimeout('signEvent', () =>
      active.signEvent({
        kind: KIND_SETTINGS,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['d', SETTINGS_D_TAG]],
        content: encrypted,
      }),
    ),
  )

  // Settings live on the user's DM relays (that's where loadSettings reads them),
  // so hint the worker toward them; the durable outbox re-delivers to any that
  // don't accept immediately.
  const relays = await stage('fetchDmRelays', () => fetchDmRelays(pubkey))
  if (import.meta.env.DEV) console.debug('[settings] publishing to', relays)

  const outcomes = await stage('publish', () =>
    getLocalRelay().publish(event, { relays }),
  )
  const accepted = outcomes.filter((o) => o.status === 'accepted').map((o) => o.relay)
  if (import.meta.env.DEV) console.debug('[settings] accepted by', accepted)

  if (!accepted.length) {
    const reason = outcomes.find((o) => o.message)?.message ?? 'no relay accepted the event'
    throw new Error(`Could not save settings: ${reason}`)
  }
}

/**
 * The outcome of a settings load, rich enough to write back safely.
 *
 * `settings` is null both when nothing was ever saved AND when an event exists
 * but couldn't be decrypted — indistinguishable from the settings alone. That
 * gap is dangerous for anything that then SAVES (like minting the mail index
 * key): overwriting a present-but-unreadable event would silently drop whatever
 * it held. So this also reports whether an event was actually seen on the relays
 * and its `version` (the newest event's `created_at`), letting a writer refuse
 * to clobber an event it couldn't read.
 */
export interface SettingsLoad {
  settings: MailSettings | null
  /** An event was found on the relays, whatever the decrypt outcome. */
  eventExists: boolean
  /** `created_at` of the newest settings event seen, if any. */
  version?: number
}

export async function loadSettingsDetailed(
  pubkey: string,
  active: ActiveSigner,
): Promise<SettingsLoad> {
  const relays = await stage('load/fetchDmRelays', () => fetchDmRelays(pubkey))

  const events = await stage('load/query', () =>
    queryLocal([{ kinds: [KIND_SETTINGS], authors: [pubkey], '#d': [SETTINGS_D_TAG] }], {
      relays,
    }),
  )

  if (!events.length) {
    if (import.meta.env.DEV) console.warn('[settings] no kind-30078 event found on', relays, '— nothing was ever saved')
    return { settings: null, eventExists: false }
  }

  const latest = events.sort((a: Event, b: Event) => b.created_at - a.created_at)[0]

  try {
    const plaintext = await stage('load/signer.nip44Decrypt', () =>
      withSignerTimeout('nip44Decrypt', () => active.nip44Decrypt(pubkey, latest.content)),
    )
    const settings = JSON.parse(plaintext) as MailSettings

    // Heal a senderAddress persisted as a bare localpart (an early build let
    // the Settings picker save just `abhay` instead of `abhay@mailstr.app`).
    // Left bare, it fails the `splitAddress`-based ownership check in send.ts
    // and blocks sending entirely. The only domain names are registered on is
    // BRIDGE_DOMAIN, so that's the correct qualification.
    if (settings.senderAddress && !settings.senderAddress.includes('@')) {
      settings.senderAddress = `${settings.senderAddress}@${BRIDGE_DOMAIN}`
    }

    return { settings, eventExists: true, version: latest.created_at }
  } catch (e) {
    // Was silently swallowed, which makes a stored-but-undecryptable settings
    // event look identical to never having saved: both render an empty form.
    // The `eventExists` flag is how a writer avoids overwriting it anyway.
    console.error('[settings] found a saved event but could not decrypt it', e)
    return { settings: null, eventExists: true, version: latest.created_at }
  }
}

export async function loadSettings(
  pubkey: string,
  active: ActiveSigner,
): Promise<MailSettings | null> {
  return (await loadSettingsDetailed(pubkey, active)).settings
}
