import type { MailAddress } from '@/app/types/mail'
import { BRIDGE_DOMAIN } from '@/app/lib/nostr/constants'

/** An attachment small enough to travel inside the message itself. */
export interface InlineAttachmentPart {
  filename: string
  contentType: string
  /** Raw file bytes — base64-encoded here, once, at the MIME-building
   *  boundary, so every caller (the size-budget check included) deals in
   *  plain bytes. */
  bytes: Uint8Array
}

/** RFC 2045 §6.8: base64 content SHOULD be wrapped at 76 characters. Not
 *  required for correctness — every real parser accepts one long line — but
 *  cheap to do and keeps the raw RFC 2822 readable/diffable. */
function wrapBase64(base64: string): string {
  const lines: string[] = []
  for (let i = 0; i < base64.length; i += 76) lines.push(base64.slice(i, i + 76))
  return lines.join('\r\n')
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function attachmentPart(attachment: InlineAttachmentPart): string[] {
  return [
    `Content-Type: ${attachment.contentType}; name="${attachment.filename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${attachment.filename}"`,
    '',
    wrapBase64(bytesToBase64(attachment.bytes)),
  ]
}

/**
 * The MIME body block — starting directly with `Content-Type`, through the
 * last closing boundary — with no RFC 2822 header block (`Message-ID`/
 * `Date`/`From`/`To`/`Subject`/`MIME-Version`) in front of it.
 *
 * Split out from `buildRfc2822` so it can also be used as the PGP-encrypted
 * *payload* for a full RFC 3156 send: the outer envelope's headers must stay
 * in the clear (SMTP routing depends on them; PGP/MIME never hides them
 * either), but the body — including every attachment — is what gets
 * encrypted as one unit. Building it once and reusing it both ways is what
 * keeps the plaintext and encrypted paths from silently diverging.
 *
 * Deliberately starts with `Content-Type`, not `MIME-Version` — that's what
 * `usePgpMessage.ts#unwrapMimeEnvelope` checks for to detect that decrypted
 * text is itself a MIME entity to re-parse, and what real PGP/MIME senders
 * (Proton included) produce for the same reason: `MIME-Version` is
 * conventionally an outer-envelope header, not part of the encrypted body.
 */
export function buildMimeBody({
  body,
  bodyHtml,
  attachments,
}: {
  body: string
  bodyHtml?: string
  attachments?: InlineAttachmentPart[]
}): string {
  const lines: string[] = []

  const bodyLines: string[] = []
  if (bodyHtml) {
    const altBoundary = `----=_Part_${crypto.randomUUID().replace(/-/g, '')}`
    bodyLines.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`)
    bodyLines.push('')
    bodyLines.push(`--${altBoundary}`)
    bodyLines.push('Content-Type: text/plain; charset=UTF-8')
    bodyLines.push('')
    bodyLines.push(body)
    bodyLines.push(`--${altBoundary}`)
    bodyLines.push('Content-Type: text/html; charset=UTF-8')
    bodyLines.push('')
    bodyLines.push(bodyHtml)
    bodyLines.push(`--${altBoundary}--`)
  } else {
    bodyLines.push('Content-Type: text/plain; charset=UTF-8')
    bodyLines.push('')
    bodyLines.push(body)
  }

  if (!attachments?.length) {
    return [...lines, ...bodyLines].join('\r\n')
  }

  // multipart/mixed wraps the body (itself possibly multipart/alternative)
  // plus one base64 part per attachment.
  const mixedBoundary = `----=_Part_${crypto.randomUUID().replace(/-/g, '')}`
  lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`)
  lines.push('')
  lines.push(`--${mixedBoundary}`)
  lines.push(...bodyLines)
  for (const attachment of attachments) {
    lines.push(`--${mixedBoundary}`)
    lines.push(...attachmentPart(attachment))
  }
  lines.push(`--${mixedBoundary}--`)

  return lines.join('\r\n')
}

export function buildRfc2822({
  from,
  to,
  cc,
  subject,
  body,
  bodyHtml,
  inReplyTo,
  references,
  messageId,
  attachments,
}: {
  from: MailAddress
  to: MailAddress[]
  cc?: MailAddress[]
  subject: string
  body: string
  bodyHtml?: string
  inReplyTo?: string
  references?: string[]
  messageId?: string
  attachments?: InlineAttachmentPart[]
}): string {
  const id = messageId ?? `<${crypto.randomUUID()}@${BRIDGE_DOMAIN}>`
  const date = new Date().toUTCString()

  const formatAddress = (a: MailAddress) =>
    a.name ? `${a.name} <${a.address}>` : a.address

  const lines: string[] = [
    `Message-ID: ${id}`,
    `Date: ${date}`,
    `From: ${formatAddress(from)}`,
    `To: ${to.map(formatAddress).join(', ')}`,
  ]

  if (cc?.length) lines.push(`CC: ${cc.map(formatAddress).join(', ')}`)
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`)
  if (references?.length) lines.push(`References: ${references.join(' ')}`)

  lines.push(`Subject: ${subject}`)
  lines.push('MIME-Version: 1.0')
  lines.push(buildMimeBody({ body, bodyHtml, attachments }))

  return lines.join('\r\n')
}

/**
 * Takes bytes, not a string, and deliberately so: given a string, postal-mime
 * encodes it to UTF-8 before applying the charset the message declares, so an
 * ISO-8859-1 or Shift-JIS body comes back as mojibake. Handing it the original
 * octets lets it decode per the declared charset. See §4 of ARCHITECTURE.md.
 */
export async function parseRfc2822(raw: Uint8Array) {
  // postal-mime works in browser and Node
  const { default: PostalMime } = await import('postal-mime')
  const parser = new PostalMime()
  return parser.parse(raw)
}
