import { getLocalRelay } from '@/app/lib/nostr/localRelay'
import { fetchDmRelays } from '@/app/lib/nostr/relays'
import { formatSize } from './attachments'
import { ENCRYPTED_ATTACHMENTS_FILENAME } from './attachmentLinks'
import { splitPlainLinks } from './plainLinks'
import type { UploadedAttachment } from './attachmentUpload'

/**
 * Attachment links for recipients outside Mailstr.
 *
 * An ordinary mail client cannot read `imeta` tags or decrypt a Blossom blob,
 * and inlining the file would blow the single-wrap size limit. So external
 * recipients get a Formstr Drive share link per file, in the body and in a
 * small Markdown attachment whose name says why the file is not simply attached.
 *
 * The link is a bearer token: whoever holds it can open the file, just as
 * whoever holds an ordinary email can open its attachments.
 */
export { ENCRYPTED_ATTACHMENTS_FILENAME }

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

const INTRO = 'Encrypted attachments. Open a link to download the file:'

/**
 * Contents of `encrypted_attachments.md`. Plain enough to read as raw text,
 * since many mail clients do not render Markdown. Mailstr readers turn the
 * links back into attachment chips (`parseEncryptedAttachmentsMd`).
 */
export function encryptedAttachmentsMarkdown(files: readonly SharedAttachment[]): string {
  const items = files.map(
    (f) => `- [${f.filename.replace(/[\\[\]]/g, '\\$&')}](${f.url}) (${formatSize(f.size)})`,
  )
  return [
    '# Encrypted attachments',
    '',
    'The files sent with this email are encrypted by Mailstr, so they are linked here instead of being attached directly.',
    '',
    ...items,
    '',
    'Open a link in your browser to decrypt and download the file. No account is needed.',
    '',
    '**Anyone with a link can open its file, so share it with care.**',
    '',
  ].join('\n')
}

/** The same links as clickable lines at the end of the message body. */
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

/** The message with a list of download links. Inline styles only: Gmail and
 *  others strip stylesheets, and no images, which clients block by default. */
export function htmlWithLinks(html: string, files: readonly SharedAttachment[]): string {
  const items = files.map(
    (f) =>
      `<p style="margin:0 0 8px"><a href="${escapeHtml(f.url)}"><b>${escapeHtml(f.filename)}</b></a> ` +
      `(${formatSize(f.size)})</p>`,
  )
  return [
    html,
    '<br>',
    '<table role="presentation" cellpadding="12" cellspacing="0" style="border:1px solid #cccccc"><tr><td>',
    '<p style="margin:0 0 8px"><b>Encrypted attachments</b></p>',
    ...items,
    '<p style="margin:0;font-size:12px">These files are encrypted by Mailstr. ' +
      'Open a link to decrypt and download the file. No account is needed, ' +
      'and anyone with a link can open its file.</p>',
    '</td></tr></table>',
  ].join('\n')
}
