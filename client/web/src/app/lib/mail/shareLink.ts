import { nip19 } from 'nostr-tools'

/**
 * A link legacy (email) recipients can open to decrypt/preview a Blossom-
 * hosted attachment, since they have no mailstr client to read an `imeta`
 * tag with — see the plan's "Legacy recipients" section.
 *
 * **Provisional format**, pending `formstr-drive` adding naddr-based share
 * resolution (see the comment on `formstr-hq/formstr-drive#65` — neither
 * `main` nor that PR supports this today, only a custom base64url hash
 * format this module deliberately does not use, per instruction). Isolated
 * to these two functions so the exact param names/route are a one-file
 * change once the drive team confirms them.
 */
const DRIVE_ORIGIN = 'https://drive.formstr.app/'

export interface ShareLinkTarget {
  kind: number
  pubkey: string
  identifier: string
  relays?: string[]
}

export function buildShareLink(target: ShareLinkTarget, decryptionKey: string): string {
  const naddr = nip19.naddrEncode({
    kind: target.kind,
    pubkey: target.pubkey,
    identifier: target.identifier,
    relays: target.relays ?? [],
  })
  const params = new URLSearchParams({ naddr, key: decryptionKey })
  return `${DRIVE_ORIGIN}?${params.toString()}`
}

export interface ParsedShareLink {
  target: ShareLinkTarget
  decryptionKey: string
}

/** The inverse of `buildShareLink`. Never throws — a malformed or foreign
 *  link (this format is not yet standard) is reported as `null`. */
export function parseShareLink(url: string): ParsedShareLink | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const naddr = parsed.searchParams.get('naddr')
  const key = parsed.searchParams.get('key')
  if (!naddr || !key) return null

  try {
    const decoded = nip19.decode(naddr)
    if (decoded.type !== 'naddr') return null
    const { identifier, pubkey, kind, relays } = decoded.data
    return { target: { kind, pubkey, identifier, relays }, decryptionKey: key }
  } catch {
    return null
  }
}
