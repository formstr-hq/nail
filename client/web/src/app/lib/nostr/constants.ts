import { config } from '@/lib/config'

// Outbound bridge domain, resolved from runtime config, then VITE_BRIDGE_DOMAIN
// (e.g. stg.mailstr.app for staging). The well-known _smtp record must be
// served there with a CORS-open Access-Control-Allow-Origin header.
export const BRIDGE_DOMAIN = config.bridgeDomain
export const BRIDGE_NIP05_NAME = '_smtp'

export const KIND_MAIL = 1301
export const KIND_GIFTWRAP = 1059
export const KIND_DM_RELAYS = 10050
export const KIND_NIP65_RELAYS = 10002
export const KIND_BLOSSOM_SERVERS = 10063
export const KIND_LABEL = 1985
export const KIND_SETTINGS = 30078

// NIP-Metadata (kind 34578, addressable): per-entity metadata whose content is
// NIP-44 ciphertext to the author's own key. We use one event per mail to hold
// its read state and filed folder. The `d` tag is a keyed HMAC of the gift-wrap
// id (see mailMeta.ts) so the coordinate never reveals which mail it refers to,
// and we deliberately omit the optional `["t", …]` sub-type tag so these events
// are indistinguishable from any other kind-34578 metadata on the relay.
export const KIND_MAIL_META = 34578

export const LABEL_NAMESPACE = 'mail'

// The recommended default servers. Formstr's own servers are on by default for
// everyone; users can turn them off (which is stored in encrypted settings) or
// add their own servers.
//
// VITE_DEFAULT_RELAYS / VITE_DEFAULT_BLOSSOM_SERVERS let the e2e suite point
// the whole app at local mocks instead of the public network.
const DEFAULT_RELAYS_RAW: string =
  (import.meta.env.VITE_DEFAULT_RELAYS as string | undefined) ??
  'wss://relay.formstr.app'

export const DEFAULT_RELAYS: string[] = DEFAULT_RELAYS_RAW.split(',')
  .map((r) => r.trim())
  .filter(Boolean)

export const FORMSTR_RELAY_URL = DEFAULT_RELAYS[0] ?? 'wss://relay.formstr.app'

const DEFAULT_BLOSSOM_RAW: string =
  (import.meta.env.VITE_DEFAULT_BLOSSOM_SERVERS as string | undefined) ??
  'https://blossom.formstr.app'

export const DEFAULT_BLOSSOM_SERVERS: string[] = DEFAULT_BLOSSOM_RAW.split(',')
  .map((s) => s.trim())
  .filter(Boolean)

export const FORMSTR_BLOSSOM_URL =
  DEFAULT_BLOSSOM_SERVERS[0] ?? 'https://blossom.formstr.app'

// NIP-44 / NIP-59 plaintext size limit
export const BLOSSOM_THRESHOLD_BYTES = 60_000
