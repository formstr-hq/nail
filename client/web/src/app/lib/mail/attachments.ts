import { decryptAttachmentBlob, type ImetaAttachment } from '@protocol'
import { resolveSharedFileAttachment } from './shareLinkResolve'
import type { Attachment } from '@/app/types/mail'

/**
 * Blossom-hosted attachments, fetched and decrypted client-side.
 *
 * Every input here comes from the sender: the URL, filename, and key material
 * all arrive in an `imeta` tag on a message anyone may have written. Each is
 * validated before use rather than trusted.
 *
 * The actual decryption (both the current drive-sdk format and the legacy
 * one-shot-AES-GCM format) lives in `@protocol`'s `attachmentUpload.ts` —
 * shared with the bridge and with whatever sent the message, so there is
 * exactly one implementation to keep in sync (AGENTS.md rule 2). This module
 * owns only what's specific to being a browser reader: fetching the URL and
 * turning network failures into messages a person can act on.
 */

/**
 * Only https, and only when the URL parses.
 *
 * A sender picks this host, so fetching it reveals the reader's IP — that is
 * inherent to downloading, and acceptable because a download is an explicit
 * action. What is not acceptable is following a `javascript:` or `file:` URL,
 * or letting a plain-http host see the request.
 */
function assertFetchableUrl(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Attachment link is not a valid URL')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Attachment link is not https, so it was not opened')
  }
}

/**
 * A filename safe to hand a download. Lives with the save-to-disk machinery in
 * `lib/saveFile.ts` — re-exported here for the attachment callers and tests.
 *
 * The sender chooses this string. Path separators would let it escape the
 * downloads directory on clients that honour them, and a leading dot hides
 * the file. Everything questionable is replaced rather than rejected, so a
 * hostile name still downloads under a harmless one.
 */
export { safeFilename } from '@/app/lib/saveFile'

/** Human-readable size. Returns null when the size is not yet known. */
export function formatSize(bytes: number | undefined): string | null {
  if (bytes === undefined || bytes < 0) return null
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * The attachment's bytes, wherever they live.
 *
 * Inline MIME parts already carry their bytes. Blossom-hosted ones are fetched
 * on demand, and decrypted when the sender supplied a key — `parseImetaTags`
 * allows attachments hosted in the clear, so an absent key is legitimate
 * rather than an error.
 */
export async function resolveAttachment(attachment: Attachment): Promise<Uint8Array> {
  if (attachment.data) return attachment.data

  // Seamless: a share-link attachment (see shareLinkResolve.ts) looks like
  // any other attachment to the reader — the naddr lookup + decrypt happens
  // here rather than showing them a raw attachments.txt to click through.
  if (attachment.shareLinkTarget && attachment.shareLinkKey) {
    return resolveSharedFileAttachment(attachment.shareLinkTarget, attachment.shareLinkKey)
  }

  if (!attachment.blossomUrl) {
    throw new Error('This attachment has no contents and no link to fetch')
  }
  assertFetchableUrl(attachment.blossomUrl)

  // fetch rejects rather than resolving when the host is unreachable, DNS
  // fails, or the server sends no CORS header — all of which surface as a
  // bare "Failed to fetch". Name the host instead, since that is the only
  // part the reader can act on.
  const host = new URL(attachment.blossomUrl).host
  let res: Response
  try {
    res = await fetch(attachment.blossomUrl, { referrerPolicy: 'no-referrer' })
  } catch {
    throw new Error(`Could not reach ${host}. The file may have been removed, or the host may be blocking downloads from the browser.`)
  }
  if (!res.ok) {
    throw new Error(`${host} refused the download (${res.status}).`)
  }
  const blob = new Uint8Array(await res.arrayBuffer())

  if (!attachment.blossomKey) return blob
  const imeta: ImetaAttachment = {
    url: attachment.blossomUrl,
    filename: attachment.filename,
    mimeType: attachment.contentType,
    encryptionKey: attachment.blossomKey,
    decryptionNonce: attachment.blossomNonce,
    blobHash: attachment.blossomBlobHash,
    unencryptedFileHash: attachment.blossomFileHash,
    size: attachment.size,
  }
  return decryptAttachmentBlob(blob, imeta)
}

/** Hand bytes to the user as a file — browser download on the web, the native
 * share sheet inside the Capacitor app (where an anchor download does
 * nothing). Shared with the PGP key export and the account key backup. */
export { saveToDisk } from '@/app/lib/saveFile'
