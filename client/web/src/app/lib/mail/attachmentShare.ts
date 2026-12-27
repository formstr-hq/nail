import { getLocalRelay } from '@/app/lib/nostr/localRelay'
import { fetchDmRelays } from '@/app/lib/nostr/relays'
import { isNativeApp } from '@/lib/platform'
import { formatSize } from './attachments'
import { splitPlainLinks } from './plainLinks'
import type { UploadedAttachment } from './attachmentUpload'

/**
 * Attachment links for recipients outside Mailstr.
 *
 * An ordinary mail client cannot read `imeta` tags or decrypt a Blossom blob,
 * and inlining the file would blow the single-wrap size limit. So external
 * recipients get a Formstr Drive share link per file at the end of the body.
 *
 * The link is a bearer token: whoever holds it can open the file, just as
 * whoever holds an ordinary email can open its attachments.
 */
const DRIVE_SHARE_BASE_URL = 'https://drive.formstr.app/'

export interface SharedAttachment {
  filename: string
  size: number
  url: string
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Names go into line-based text, so a newline in one must not forge a line. */
function singleLine(name: string): string {
  return name.replace(/[\r\n]+/g, ' ').trim() || 'attachment'
}

/**
 * Publish one share event per uploaded file and return its link. Each event is
 * signed by a throwaway key, so the public link does not identify the sender.
 * Throws when no server stored the event: the link would be dead on arrival.
 */
export async function shareAttachments(
  files: readonly UploadedAttachment[],
  options: { senderPubkey: string; signal?: AbortSignal },
): Promise<SharedAttachment[]> {
  const [{ buildEvent, deriveBlobKey, encodeShareLink }, { generateSecretKey, getPublicKey }] =
    await Promise.all([import('@formstr/drive-sdk'), import('nostr-tools/pure')])
  const relays = await fetchDmRelays(options.senderPubkey)

  const shared: SharedAttachment[] = []
  for (const file of files) {
    options.signal?.throwIfAborted()
    const filename = singleLine(file.filename)
    const secretKeyHex = toHex(generateSecretKey())
    const signingKey = generateSecretKey()
    const d = `s-${toHex(crypto.getRandomValues(new Uint8Array(8)))}`
    const event = buildEvent({
      subtype: 'shared-file',
      d,
      payload: {
        id: toHex(crypto.getRandomValues(new Uint8Array(4))),
        name: filename,
        type: file.contentType,
        parent: '',
        folder: '',
        uploadedAt: Date.now(),
        servers: file.servers,
        server: file.servers[0],
        encryptionKey: file.encryptionKey,
        encryptionAlgorithm: 'aes-gcm',
        blobHash: file.blobHash,
        unencryptedFileHash: file.unencryptedFileHash,
        size: file.size,
        chunkSize: file.chunkSize,
      },
      conversationKey: deriveBlobKey(secretKeyHex),
      signingKey,
      client: 'mailstr',
    })
    const outcomes = await getLocalRelay().publish(event, { relays })
    const accepted = outcomes.filter((o) => o.status === 'accepted').map((o) => o.relay)
    if (!accepted.length) {
      const reason = outcomes.find((o) => o.message)?.message ?? 'no mail server accepted it'
      throw new Error(`Could not create a download link for "${filename}": ${reason}`)
    }
    shared.push({
      filename,
      size: file.size,
      url: encodeShareLink({
        pubkey: getPublicKey(signingKey),
        d,
        relays: accepted,
        secretKeyHex,
        baseUrl: DRIVE_SHARE_BASE_URL,
      }),
    })
  }
  return shared
}

/** Links as long as the real ones, without publishing anything. */
export async function placeholderShares(
  files: readonly UploadedAttachment[],
  senderPubkey: string,
): Promise<SharedAttachment[]> {
  const { encodeShareLink } = await import('@formstr/drive-sdk')
  const url = encodeShareLink({
    pubkey: '0'.repeat(64),
    d: `s-${'0'.repeat(16)}`,
    relays: await fetchDmRelays(senderPubkey),
    secretKeyHex: '0'.repeat(64),
    baseUrl: DRIVE_SHARE_BASE_URL,
  })
  return files.map((f) => ({ filename: singleLine(f.filename), size: f.size, url }))
}

const INTRO = 'Encrypted attachments. Open a link to download the file:'

/** The plain-text body with the links as lines at the end. */
export function bodyWithLinks(body: string, files: readonly SharedAttachment[]): string {
  const lines = files.map((f) => `${f.filename} (${formatSize(f.size)}):\n${f.url}`)
  return `${body.trimEnd()}\n\n${INTRO}\n\n${lines.join('\n\n')}\n`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * The composer's plain text as simple HTML. `<br>` and `&nbsp;` rather than
 * `white-space: pre-wrap`, which Outlook's Word-based renderer ignores.
 */
export function plainTextToHtml(text: string): string {
  const html = (run: string) =>
    escapeHtml(run)
      .replace(/ {2,}/g, (spaces) => `${'&nbsp;'.repeat(spaces.length - 1)} `)
      .replace(/\r?\n/g, '<br>\n')
  const inner = splitPlainLinks(text)
    .map((s) => (s.href ? `<a href="${escapeHtml(s.href)}">${escapeHtml(s.text)}</a>` : html(s.text)))
    .join('')
  return `<div>${inner}</div>`
}

const PUBLIC_SITE = 'https://mailstr.app'

/**
 * Where recipients load the logo from: the site this message is sent from, so
 * staging uses its own copy. The phone app and local development run on an
 * address nobody else can reach, so they use the public site. The file is made
 * by scripts/render-app-icon.py.
 */
function logoUrl(): string {
  const { protocol, hostname, origin } = window.location
  const reachable = protocol === 'https:' && hostname !== 'localhost' && !isNativeApp()
  return `${reachable ? origin : PUBLIC_SITE}/email-logo.png`
}

/**
 * The message with a Mailstr-branded box of download links. Tables, `bgcolor`
 * and inline styles only, because mail clients strip stylesheets. The name is
 * text, so the box still says Mailstr when a client blocks the logo. Each URL
 * appears once: it is long, and the whole message has to fit in one event.
 */
export function htmlWithLinks(html: string, files: readonly SharedAttachment[]): string {
  const table = 'table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"'
  const items = files.map(
    (f) =>
      '<tr><td style="padding:0 20px 10px">' +
      `<${table} bgcolor="#f4f4f3" style="border:1px solid #c9c7c2;border-radius:8px"><tr><td style="padding:2px">` +
      // The padding is on the link, so the whole card is clickable.
      `<a href="${escapeHtml(f.url)}" style="display:block;padding:11px 14px;color:#0b0b0c;text-decoration:none;word-break:break-word">` +
      '<span style="float:right;padding-left:12px;font-size:26px;line-height:40px;color:#c62a2f">&rsaquo;</span>' +
      `<b style="color:#c62a2f;text-decoration:underline">${escapeHtml(f.filename)}</b><br>` +
      `<span style="font-size:13px;color:#66645f">${formatSize(f.size)}</span></a>` +
      '</td></tr></table></td></tr>',
  )
  const box = [
    '<br>',
    `<${table} bgcolor="#ffffff" style="max-width:520px;border:1px solid #dddcd9;border-radius:12px;` +
      'font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.45;color:#0b0b0c">',
    '<tr><td style="padding:18px 20px 14px">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>' +
      `<td width="40"><img src="${logoUrl()}" width="40" height="40" alt="" style="display:block;border:0"></td>` +
      '<td style="padding-left:12px"><b style="font-size:17px">Mailstr</b><br>' +
      '<span style="font-size:13px;color:#66645f">Encrypted attachments</span></td>' +
      '</tr></table></td></tr>',
    ...items,
    '<tr><td style="padding:8px 20px 18px;font-size:12px;color:#66645f">' +
      'Sent with <a href="https://mailstr.app/" style="color:#0b0b0c">Mailstr</a>, which encrypts attachments. ' +
      'Download links open <b>drive.formstr.app</b>, where the file is decrypted. ' +
      'You never need an account or a password. Anyone with a link can open its file.</td></tr>',
    '</table>',
  ].join('\n')
  // Inside the document when the message is a complete one, else at the end.
  const end = html.toLowerCase().lastIndexOf('</body>')
  return end === -1 ? `${html}\n${box}` : `${html.slice(0, end)}${box}\n${html.slice(end)}`
}
