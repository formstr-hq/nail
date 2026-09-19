import type { ShareLinkTarget } from '@/app/lib/mail/shareLink'

export interface MailAddress {
  name?: string
  address: string
}

export interface Attachment {
  filename: string
  contentType: string
  /** Known for inline attachments and drive-sdk-format hosted ones (carried
   *  in `imeta`). Undefined for the legacy hosted format and for files
   *  hosted unencrypted, whose size isn't known until fetched. */
  size?: number
  // Inline MIME part: the bytes travelled inside the message itself.
  data?: Uint8Array
  // Blossom-hosted: fetched on demand. Key is absent when the sender hosted
  // the file unencrypted, which `imeta` permits.
  blossomUrl?: string
  blossomKey?: string
  // Legacy one-shot-AES-GCM format only (see attachmentUpload.ts). Absent on
  // the current drive-sdk format and on unencrypted hosting.
  blossomNonce?: string
  // Drive-sdk format only — required alongside blossomKey/size to decrypt
  // via decryptAttachmentBlob. Absent on the legacy format and on
  // unencrypted hosting.
  blossomBlobHash?: string
  blossomFileHash?: string
  // Share-link-based (see lib/mail/shareLink.ts): a naddr-addressed drive-sdk
  // "shared-file" event, plus its decryption key. Resolved transparently by
  // resolveAttachment — the reader never sees this as a distinct kind of
  // attachment, just one that takes a relay round trip before its bytes are
  // available. Produced when decrypting a PGP mail whose sender used the
  // attachments.txt route (see usePgpMessage.ts's unwrapMimeEnvelope) rather
  // than parsed directly off any rumor tag.
  shareLinkTarget?: ShareLinkTarget
  shareLinkKey?: string
}

/**
 * What backs the sender shown on a message.
 *
 * An RFC 2822 `From:` header is just text the sender chose, so displaying it
 * is only honest when something actually vouches for it. Each value names one
 * check that was performed — there is deliberately no generic "verified",
 * because "the bridge vouched for this" and "this address's NIP-05 record
 * resolves to the sealing key" are different claims and the UI says which.
 *
 * This is DERIVED AT RENDER TIME, never stored on the decoded email: bridge
 * resolution is asynchronous, so a proof computed during decode would freeze
 * whatever happened to be known then — and a message decoded before the
 * bridge key landed would show as unverified forever (see lib/mail/
 * senderProof.ts). The email carries the raw header; the proof is a function
 * of it, the sealing key, and the current resolution state.
 *
 *  - `bridge-seal`         — a configured bridge sealed it. The bridge refuses
 *                            to relay a `From` the sending key does not own,
 *                            so the header is backed. Also means the message
 *                            came from the SMTP side rather than peer-to-peer.
 *  - `own-seal`            — we sealed it. Our own outgoing copy.
 *  - `nip05`               — the address's NIP-05 record resolves to the
 *                            sealing key.
 *  - `checking`            — a check that could still back the header (a
 *                            bridge resolution or an in-flight NIP-05 probe)
 *                            has not finished, so no verdict is available yet.
 *  - `bridge-unavailable`  — every configured bridge failed to resolve, so the
 *                            bridge check could not be performed at all. This
 *                            is distinct from `none`: the header is not shown,
 *                            but the reason is our own resolver's failure, not
 *                            evidence about the sender.
 *  - `none`                — nothing backs the header, so the sealing key is
 *                            shown instead and the header is not displayed as
 *                            the sender.
 */
export type SenderProof =
  | 'bridge-seal'
  | 'own-seal'
  | 'nip05'
  | 'checking'
  | 'bridge-unavailable'
  | 'none'

/**
 * The decoded inner rumor, kept for the reader's debug disclosure. Lets you see
 * exactly what arrived on the wire — kind, sender key, tags, raw content —
 * which is the ground truth when a message renders in a way that looks wrong
 * (e.g. an empty body: is it really empty, or did parsing drop it?).
 */
export interface RumorDebug {
  sealPubkey: string
  rumor: {
    id: string
    kind: number
    pubkey: string
    created_at: number
    tags: string[][]
    content: string
  }
}

export interface Email {
  id: string               // Kind 1059 gift-wrap event ID
  messageId?: string       // RFC 2822 Message-ID header
  inReplyTo?: string       // RFC 2822 In-Reply-To header
  references?: string[]    // RFC 2822 References header
  /**
   * The RFC 2822 `From:` header exactly as it arrived — claimed, not trusted.
   * Whether it may be shown is decided at render time (lib/mail/senderProof.ts)
   * from the sealing key plus the current bridge/NIP-05 resolution state.
   */
  fromHeader: MailAddress
  to: MailAddress[]
  cc?: MailAddress[]
  subject: string
  body: string
  bodyHtml?: string
  attachments: Attachment[]
  timestamp: number        // unix seconds
  senderPubkey: string     // hex pubkey of sender
  read: boolean
  labelEventIds: string[]  // Kind 1985 event IDs managing this email's labels
  labels: string[]         // e.g. ['trash', 'flag:starred', 'state:read']
  debug?: RumorDebug       // raw decoded rumor, for the reader's debug view
}

export type EmailFolder = 'inbox' | 'sent' | 'trash' | 'archive' | 'spam'

/**
 * Per-mail state synced across devices as a kind-34578 metadata event, keyed by
 * gift-wrap id. `updatedAt` (unix seconds) is the event's `created_at` — used to
 * resolve which of two versions of the same mail's state is newer, so a stale
 * relay replay never clobbers a fresh local or cross-device change.
 *
 * `spam` is deliberately absent: spam is reported to and held by the server, not
 * expressed as a client-side metadata event.
 */
export interface MailFlags {
  read?: boolean
  archived?: boolean
  trashed?: boolean
  /**
   * Permanently deleted. The kind-5 deletion is a separate, best-effort purge
   * of the wrap from relays (see lib/nostr/delete.ts); THIS flag is the
   * cross-device record that the mail is gone, so it stays hidden even on
   * relays that ignored the deletion and keep serving the wrap.
   */
  deleted?: boolean
  updatedAt: number
}

export interface Thread {
  id: string               // root Message-ID
  emails: Email[]
  subject: string
  lastTimestamp: number
  participants: MailAddress[]
  hasUnread: boolean
}
