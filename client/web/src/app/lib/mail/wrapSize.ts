import { v2 as nip44 } from 'nostr-tools/nip44'
import { KIND_GIFTWRAP, KIND_SEAL, type Rumor } from '@protocol'

/**
 * Largest gift wrap to attempt when a message has attachments. Relays differ
 * (relay.formstr.app takes 100 KiB, nos.lol 64 KiB) and a rejection only shows
 * up after the files are uploaded, so plan for the strictest one we use.
 */
export const MAX_WRAP_EVENT_BYTES = 64 * 1024

/** Length of the base64 NIP-44 payload for a plaintext of this many bytes. */
function nip44PayloadLength(plaintextBytes: number): number {
  const lengthPrefix = plaintextBytes > 65_535 ? 6 : 2
  // version + nonce + padded plaintext + MAC
  const raw = 1 + 32 + lengthPrefix + nip44.utils.calcPaddedLen(plaintextBytes) + 32
  return Math.ceil(raw / 3) * 4
}

function eventSize(kind: number, tags: string[][], contentLength: number): number {
  const shell = JSON.stringify({
    kind,
    created_at: 1_700_000_000,
    tags,
    pubkey: '0'.repeat(64),
    id: '0'.repeat(64),
    sig: '0'.repeat(128),
    content: '',
  })
  return shell.length + contentLength
}

/**
 * Size in bytes of the event `sealAndWrap` would produce for this rumor.
 * Computed, not built: sealing for real would ask the user's signer.
 */
export function wrapEventSize(rumor: Rumor, recipientPubkey: string): number {
  const rumorBytes = new TextEncoder().encode(JSON.stringify(rumor)).length
  const sealBytes = eventSize(KIND_SEAL, [], nip44PayloadLength(rumorBytes))
  return eventSize(
    KIND_GIFTWRAP,
    [['p', recipientPubkey], ['k', String(rumor.kind)]],
    nip44PayloadLength(sealBytes),
  )
}
