import type { MailAddress } from '@/app/types/mail'
import { BRIDGE_DOMAIN } from '@/app/lib/nostr/constants'

function bytesToBase64(data: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function foldBase64(base64: string): string[] {
  const lines: string[] = []
  for (let i = 0; i < base64.length; i += 76) lines.push(base64.slice(i, i + 76))
  return lines
}

function appendTextBody(lines: string[], body: string, bodyHtml?: string) {
  if (bodyHtml) {
    const boundary = `----=_Part_${crypto.randomUUID().replace(/-/g, '')}`
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    lines.push('')
    lines.push(`--${boundary}`)
    lines.push('Content-Type: text/plain; charset=UTF-8')
    lines.push('')
    lines.push(body)
    lines.push(`--${boundary}`)
    lines.push('Content-Type: text/html; charset=UTF-8')
    // Encoded so no mail server on the way re-wraps a long line mid-tag or
    // mid-link (SMTP caps lines at 998 bytes).
    lines.push('Content-Transfer-Encoding: base64')
    lines.push('')
    lines.push(...foldBase64(bytesToBase64(new TextEncoder().encode(bodyHtml))))
    lines.push(`--${boundary}--`)
  } else {
    lines.push('Content-Type: text/plain; charset=UTF-8')
    lines.push('')
    lines.push(body)
  }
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

  appendTextBody(lines, body, bodyHtml)

  return lines.join('\r\n')
}

/**
 * Takes bytes, not a string, and deliberately so: given a string, postal-mime
 * encodes it to UTF-8 before applying the declared charset, so an
 * ISO-8859-1 or Shift-JIS body comes back as mojibake. Handing it the original
 * octets lets it decode per the declared charset. See §4 of ARCHITECTURE.md.
 */
export async function parseRfc2822(raw: Uint8Array) {
  // postal-mime works in browser and Node
  const { default: PostalMime } = await import('postal-mime')
  const parser = new PostalMime()
  return parser.parse(raw)
}
