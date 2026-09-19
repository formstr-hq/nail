import { parseShareLink } from './shareLink'
import type { Attachment } from '@/app/types/mail'

/** The filename `composeAttachments.ts` gives the share-link list — special-
 *  cased on receive so it's never shown as a raw text file to open. */
export const ATTACHMENTS_TXT_FILENAME = 'attachments.txt'

/**
 * Parses the `filename: <share-link>` lines `composeAttachments.ts` writes
 * into `attachments.txt` back into ordinary-looking `Attachment` entries —
 * resolved transparently by `resolveAttachment` (see `shareLinkResolve.ts`),
 * never shown as the literal text file it travels as. This is what makes the
 * route "seamless": the reader sees real attachment names, not a link list.
 *
 * A line that isn't a valid `name: link` pair (or whose link doesn't parse)
 * is skipped rather than failing the whole file — a partially-garbled list
 * should still surface the attachments it can.
 */
export function parseAttachmentsTxt(text: string): Attachment[] {
  const out: Attachment[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const sepIdx = line.indexOf(': ')
    if (sepIdx === -1) continue
    const filename = line.slice(0, sepIdx).trim()
    const link = line.slice(sepIdx + 2).trim()
    if (!filename) continue
    const parsed = parseShareLink(link)
    if (!parsed) continue
    out.push({
      filename,
      contentType: 'application/octet-stream',
      shareLinkTarget: parsed.target,
      shareLinkKey: parsed.decryptionKey,
    })
  }
  return out
}
