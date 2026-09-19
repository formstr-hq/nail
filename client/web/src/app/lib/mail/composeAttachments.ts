import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { bytesToHex } from 'nostr-tools/utils'
import {
  createSharedFileMetadata,
  DEFAULT_CHUNK_SIZE,
  METADATA_KIND,
  type File as DriveFile,
} from '@formstr/drive-sdk'
import { uploadAttachment, MAX_PLAINTEXT_BYTES, type UploadAttachmentFailure } from '@protocol'
import { fetchDmRelays } from '@/app/lib/nostr/relays'
import { getLocalRelay } from '@/app/lib/nostr/localRelay'
import { blossomServersFor } from '@/app/lib/nostr/blossomServers'
import { buildShareLink } from './shareLink'
import { ATTACHMENTS_TXT_FILENAME } from './attachmentsTxt'
import type { InlineAttachmentPart } from './rfc2822'

/** An attachment picked in the composer, read into memory. */
export interface ComposeAttachment {
  filename: string
  mimeType: string
  bytes: Uint8Array
}

export interface PreparedAttachments {
  /** Goes on every rfc2822 body this send produces (Nostr-native AND
   *  legacy) — small enough to just inline. */
  inline: InlineAttachmentPart[]
  /** `imeta` tags for Blossom-hosted attachments — added to the Nostr-bound
   *  rumor(s) (native recipients + the self-copy) only. */
  imetaTags: string[][]
  /** `attachments.txt`, when this send has Blossom-hosted attachments AND
   *  at least one legacy recipient — added only to the legacy-bound body,
   *  in addition to `inline` (never instead of it). */
  legacyExtra: InlineAttachmentPart[]
}

const EMPTY: PreparedAttachments = { inline: [], imetaTags: [], legacyExtra: [] }

/** RFC 2822 headroom this budget check reserves for headers/boundaries
 *  around the body+attachments it's sizing — approximate on purpose (an
 *  exact accounting would have to duplicate `buildRfc2822`'s own
 *  boundary-generation logic); a misjudged edge case fails loudly at the
 *  NIP-44 encrypt step rather than silently, so erring generous here is
 *  safe. */
const RFC2822_OVERHEAD_BYTES = 2000

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).byteLength
}

function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4
}

type UploadAndShareOutcome =
  | { ok: true; imetaTag: string[]; shareLine: string | null }
  | { ok: false; failures: UploadAttachmentFailure[] }

/**
 * Encrypts and uploads one Blossom-hosted attachment, then — only when this
 * send has legacy recipients — publishes a throwaway shared-file metadata
 * event (drive-sdk's NIP-FS "sharing" shape) and builds the naddr-based link
 * a legacy recipient's browser can open. Signs that event with the SAME
 * ephemeral keypair `uploadAttachment` used for the Blossom upload auth —
 * both are equally throwaway, so there's no reason to mint a second one.
 *
 * `ok: false` on total upload failure — the caller falls back to an inline
 * error attachment instead (never blocks the whole send over one
 * attachment). A failure to PUBLISH the share event (relays didn't accept
 * it) is not treated the same way: the blob itself is safely uploaded and
 * has a working `imeta` tag for native recipients, so that still counts as
 * a success — only the legacy share link is silently omitted.
 */
async function uploadAndMaybeShare(
  attachment: ComposeAttachment,
  servers: string[],
  senderPubkey: string,
  needsShareLink: boolean,
): Promise<UploadAndShareOutcome> {
  const result = await uploadAttachment({
    bytes: attachment.bytes,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    servers,
  })
  if (!result.ok) return { ok: false, failures: result.failures }

  if (!needsShareLink) return { ok: true, imetaTag: result.imetaTag, shareLine: null }

  const file: DriveFile = {
    name: attachment.filename,
    type: attachment.mimeType,
    parent: '',
    uploadedAt: Date.now(),
    servers: [result.server],
    encryptionKey: result.imeta.encryptionKey!,
    encryptionAlgorithm: 'aes-gcm',
    blobHash: result.imeta.blobHash!,
    unencryptedFileHash: result.imeta.unencryptedFileHash!,
    size: result.imeta.size!,
    chunkSize: DEFAULT_CHUNK_SIZE,
  }
  const shared = createSharedFileMetadata(file, { d: `s-${bytesToHex(generateSecretKey()).slice(0, 16)}` })
  const signed = finalizeEvent(shared.event, result.ephemeralSecretKey)

  const relays = await fetchDmRelays(senderPubkey)
  const outcomes = await getLocalRelay().publish(signed, { relays })
  const publishedOk = outcomes.some((o) => o.status === 'accepted')
  if (!publishedOk) return { ok: true, imetaTag: result.imetaTag, shareLine: null }

  const link = buildShareLink(
    { kind: METADATA_KIND, pubkey: signed.pubkey, identifier: shared.d, relays },
    shared.sharingKey,
  )
  return { ok: true, imetaTag: result.imetaTag, shareLine: `${attachment.filename}: ${link}` }
}

function errorAttachment(attachment: ComposeAttachment, reasons: string[]): InlineAttachmentPart {
  const message =
    `Could not deliver the attachment "${attachment.filename}" ` +
    `(${attachment.bytes.byteLength} bytes) to any configured Blossom server.\n\n` +
    reasons.join('\n') +
    '\n'
  return {
    filename: `${attachment.filename}.error.txt`,
    contentType: 'text/plain',
    bytes: new TextEncoder().encode(message),
  }
}

/**
 * Classifies each attachment as inline (small enough to fit under the NIP-44
 * plaintext ceiling alongside the body) or Blossom-hosted, uploads the
 * hosted ones, and builds everything the send path needs to embed them.
 *
 * `bodyEstimate` should already account for both the plaintext and (if any)
 * HTML body — the caller knows which of those it's building.
 */
export async function prepareAttachments(
  attachments: ComposeAttachment[] | undefined,
  bodyText: string,
  bodyHtml: string | undefined,
  senderPubkey: string,
  hasLegacyRecipients: boolean,
): Promise<PreparedAttachments> {
  if (!attachments?.length) return EMPTY

  const inline: InlineAttachmentPart[] = []
  const hosted: ComposeAttachment[] = []
  let runningBytes =
    utf8Length(bodyText) + utf8Length(bodyHtml ?? '') + RFC2822_OVERHEAD_BYTES

  for (const attachment of attachments) {
    const cost = base64Length(attachment.bytes.byteLength)
    if (runningBytes + cost <= MAX_PLAINTEXT_BYTES) {
      inline.push({
        filename: attachment.filename,
        contentType: attachment.mimeType,
        bytes: attachment.bytes,
      })
      runningBytes += cost
    } else {
      hosted.push(attachment)
    }
  }

  if (!hosted.length) return { inline, imetaTags: [], legacyExtra: [] }

  const servers = await blossomServersFor(senderPubkey)
  const imetaTags: string[][] = []
  const shareLines: string[] = []

  for (const attachment of hosted) {
    const outcome = await uploadAndMaybeShare(attachment, servers, senderPubkey, hasLegacyRecipients)
    if (!outcome.ok) {
      inline.push(errorAttachment(attachment, outcome.failures.map((f) => `- ${f.server}: ${f.error}`)))
      continue
    }
    imetaTags.push(outcome.imetaTag)
    if (outcome.shareLine) shareLines.push(outcome.shareLine)
  }

  const legacyExtra: InlineAttachmentPart[] = shareLines.length
    ? [
        {
          filename: ATTACHMENTS_TXT_FILENAME,
          contentType: 'text/plain',
          bytes: new TextEncoder().encode(shareLines.join('\n') + '\n'),
        },
      ]
    : []

  return { inline, imetaTags, legacyExtra }
}
