import { nip19 } from 'nostr-tools'
import { generateSecretKey } from 'nostr-tools/pure'
import type { Event } from 'nostr-tools'
import type { ActiveSigner } from '@formstr/signer'
import {
  buildMailRumor,
  sealAndWrap,
  bytesToMessageString,
  isNpub,
  splitAddress,
  type ProtocolSigner,
} from '@protocol'
import { deliverWraps } from './deliver'
import { BRIDGE_DOMAIN } from '@/app/lib/nostr/constants'
import { lookupNip05ForAuth } from '@/app/lib/nostr/nip05'
import { buildRfc2822 } from './rfc2822'
import {
  attachmentLimitError,
  buildImetaTag,
  deleteUploadedBlobs,
  placeholderUpload,
  uploadMailAttachments,
  type UploadedAttachment,
  type AttachmentUploadProgress,
  type PendingAttachment,
} from './attachmentUpload'
import {
  bodyWithLinks,
  htmlWithLinks,
  placeholderShares,
  plainTextToHtml,
  shareAttachments,
  type SharedAttachment,
} from './attachmentShare'
import { MAX_WRAP_EVENT_BYTES, wrapEventSize } from './wrapSize'
import { resolveRecipients, type ResolveContext } from './resolve'
import type { MailAddress } from '@/app/types/mail'
import type { PgpSettings } from '@/app/lib/pgp/keyring'
import { keyForAddress } from '@/app/lib/pgp/keyring'

/**
 * Does the signing key actually own the address it wants to send as?
 *
 * This is the ownership check for the *direct* (Nostr-native) path: a From the
 * key does not own would display as unverified to Nostr recipients, which is
 * confusing rather than informative. The npub shortcut is intentional here —
 * an npub address IS the key, so ownership is provable without a lookup, and
 * the npub is a legitimate sender for internal mail.
 *
 * It is deliberately NOT the bridge authorization. The bridge rejects any From
 * that is not a registered NIP-05 alias, including the npub, so mirroring it
 * here would forbid the legal npub-to-internal case. The bridge path has its
 * own guard in `buildWraps` (see the `legacy.length` branch), which replays
 * `authorizeSender` exactly — no npub shortcut — and only when there are
 * external recipients that actually require the bridge.
 *
 * `unknown` is a first-class outcome: a lookup that could not be completed is
 * not evidence of non-ownership. Collapsing it into `not-owned` (the old
 * behaviour) told users they did not own a correct alias whenever the NIP-05
 * probe timed out, and the shared routing cache then kept that false verdict
 * for 24 hours.
 *
 * UX guard, not the security boundary. The bridge enforces against
 * `seal.pubkey`, the only version an attacker cannot route around; a modified
 * client can skip this entirely.
 */
type Ownership = 'owned' | 'not-owned' | 'unknown'

function isOwnedAlias(from: string, ownedAliases: string[] | undefined): boolean {
  const target = from.trim().toLowerCase()
  return (ownedAliases ?? []).some((a) => a.trim().toLowerCase() === target)
}

/** Look the address up and compare it to the signing key. */
async function nip05OwnsFrom(from: string, senderPubkey: string): Promise<Ownership> {
  const verdict = await lookupNip05ForAuth(from)
  if (verdict.status === 'error') return 'unknown'
  if (verdict.status === 'not-found') return 'not-owned'
  return verdict.pubkeys.includes(senderPubkey) ? 'owned' : 'not-owned'
}

async function senderOwnsFromAddress(
  from: string,
  senderPubkey: string,
  ownedAliases: string[] | undefined,
): Promise<Ownership> {
  const parts = splitAddress(from)
  if (!parts) return 'not-owned'

  // `<npub>@<domain>` is derived from the key itself, so ownership is provable
  // locally — no lookup, and it works before any name has been registered.
  if (isNpub(parts.localpart)) {
    try {
      return (nip19.decode(parts.localpart).data as string) === senderPubkey
        ? 'owned'
        : 'not-owned'
    } catch {
      return 'not-owned'
    }
  }

  // The backend's owned-address list is the authority the composer itself was
  // built from (`/api/nip-05/get-nip05`, NIP-98 authenticated). If an alias is
  // in it, a stale public well-known or a transient probe failure must not
  // override that: the alias may have just been bought, or its CDN copy may
  // still be a version behind.
  if (isOwnedAlias(from, ownedAliases)) return 'owned'

  return nip05OwnsFrom(from, senderPubkey)
}

// The bridge relays outbound legacy mail only for a registered NIP-05 alias
// sender, never a bare npub. The message and its matcher live together so the
// composer can recognize *this* failure among all send errors and offer the
// fix — switch to an owned alias, or buy one — instead of just printing the
// sentence. Keep the shared phrase in both so copy edits stay in step.
const UNREGISTERED_SENDER_PHRASE = 'registered alias senders'

export function unregisteredSenderError(fromAddress: string, domains: string[]): string {
  return (
    `External recipients are delivered through the bridge, which only accepts ` +
    `${UNREGISTERED_SENDER_PHRASE} on ${domains.join('/')}. ` +
    `"${fromAddress}" is not one, so the bridge would bounce this message. ` +
    `Use a registered alias as the From, or remove the external recipients.`
  )
}

/**
 * The lookup needed to prove ownership could not be completed. This is NOT
 * "you do not own it" — the address may be perfectly valid — so the copy says
 * what actually happened and makes retrying the obvious next step.
 */
export function unverifiedSenderError(fromAddress: string): string {
  return (
    `Could not verify that you own "${fromAddress}" — the NIP-05 lookup failed. ` +
    `Try again in a moment.`
  )
}

/** True when a send error is the unregistered-sender bounce above — the one
 *  case the composer can offer a one-click fix for. */
export function isUnregisteredSenderError(message: string): boolean {
  return message.includes(UNREGISTERED_SENDER_PHRASE)
}

export interface SendMailParams {
  from: MailAddress
  senderPubkey: string
  to: string[]
  cc?: string[]
  subject: string
  body: string
  bodyHtml?: string
  inReplyTo?: string
  references?: string[]
  ctx: ResolveContext
  signer: ProtocolSigner
  /**
   * The aliases the backend says this account owns (`get-nip05`). Authoritative
   * for the client-side guard: the composer's From picker is built from this
   * list, so a stale public well-known must not make one of its entries
   * unsendable.
   */
  ownedAliases?: string[]
  /**
   * The active signer, used to NIP-98 authorize the bridge send-wrap API. A
   * `ProtocolSigner` cannot stand in: NIP-98 signs an unsigned template (no
   * pubkey), which `ActiveSigner.signEvent` accepts and `ProtocolSigner` does
   * not.
   */
  active: ActiveSigner
  /** PGP key maps, when the user wants encryption considered for legacy mail. */
  pgp?: PgpSettings
  /**
   * The composer lock state: true when the user wants this message PGP
   * encrypted. Encryption itself happens here, not in the composer — see the
   * single-encryption note in `buildWraps`.
   */
  encrypt?: boolean
  /** Session passphrase for the From alias's key, when it is passphrase-locked. */
  pgpPassphrase?: string
  /** Files to upload to the user's attachment servers and reference via imeta. */
  attachments?: PendingAttachment[]
  /** Effective attachment servers chosen by the user (default + extras). */
  attachmentServers?: string[]
  /** Live attachment encryption/upload progress for the composer UI. */
  onAttachmentProgress?: (progress: AttachmentUploadProgress) => void
  /** Cancels the send. Only honoured until delivery starts. */
  signal?: AbortSignal
  /** Called once the message is about to go out and can no longer be cancelled. */
  onDelivering?: () => void
}

/**
 * Everything `buildWraps` needs — `SendMailParams` minus the active signer,
 * which only the delivery half (`deliverWraps`) consumes.
 */
export type BuildWrapsParams = Omit<SendMailParams, 'active' | 'onDelivering'>

/**
 * Build every gift wrap this message needs.
 *
 * Split out from sendMail so the wire format is testable without relays.
 *
 * One wrap per Nostr recipient; ONE wrap per legacy delivery MODE to the bridge
 * (see the mixed-encryption note at `buildLegacyWraps`); one wrap to self,
 * which becomes the Sent entry.
 */
export async function buildWraps(
  params: BuildWrapsParams,
): Promise<{ wraps: Event[]; targets: string[]; errors: string[] }> {
  const { from, senderPubkey, to, cc = [], ctx, signer } = params

  // Refuse before anything is published. Sending as an address you do not own
  // would be rejected by the bridge anyway, but only after a round trip — and
  // for Nostr-native recipients it would simply display as unverified, which
  // is confusing rather than informative. A lookup that could not be completed
  // is reported as such, never as non-ownership.
  const ownership = await senderOwnsFromAddress(
    from.address,
    senderPubkey,
    params.ownedAliases,
  )
  if (ownership !== 'owned') {
    return {
      wraps: [],
      targets: [],
      errors: [
        ownership === 'unknown'
          ? unverifiedSenderError(from.address)
          : `You do not own "${from.address}", so it cannot be used as the From address. ` +
            `Pick one of your own addresses in Settings.`,
      ],
    }
  }

  const toOut = await resolveRecipients(to, ctx)
  const ccOut = await resolveRecipients(cc, ctx)
  const errors = [...toOut.errors, ...ccOut.errors]
  if (errors.length) return { wraps: [], targets: [], errors }

  // Dedup on resolved routing, not input text: the same mailbox can arrive as
  // an npub and a hex key, and a To+Cc overlap lists the same person twice.
  // Without this the recipient gets two identical wraps (one delivery each).
  const seenNostr = new Set<string>()
  const nostrTargets = [...toOut.nostr, ...ccOut.nostr].filter((r) => {
    if (seenNostr.has(r.pubkey)) return false
    seenNostr.add(r.pubkey)
    return true
  })
  const seenLegacy = new Set<string>()
  const legacy = [...toOut.legacy, ...ccOut.legacy].filter((address) => {
    const key = address.trim().toLowerCase()
    if (seenLegacy.has(key)) return false
    seenLegacy.add(key)
    return true
  })

  // Every check that can refuse the message runs before the upload, so a
  // refusal never leaves files behind on the user's attachment servers.
  //
  // External recipients get share links (see attachmentShare.ts). A link opens
  // the file for whoever holds it, so under PGP the links go inside the
  // encrypted body and nowhere else.
  const attachmentList = params.attachments ?? []
  const attachmentServers = params.attachmentServers ?? []
  if (attachmentList.length) {
    const refusal = attachmentServers.length
      ? attachmentLimitError(attachmentList.map((a) => a.data.byteLength))
      : 'Choose an attachment server in Settings before sending attachments.'
    if (refusal) return { wraps: [], targets: [], errors: [refusal] }
  }

  // Headers must match the deduped routing: a recipient present in both To and
  // Cc appears once in the wrap, so it must appear once in the document too (To
  // wins). Otherwise the reader sees a duplicate address with no second copy.
  const inHeaders = new Set<string>()
  const headerFor = (address: string) => {
    const key = address.trim().toLowerCase()
    if (inHeaders.has(key)) return false
    inHeaders.add(key)
    return true
  }
  const headerList = (o: typeof toOut) =>
    [...o.nostr.map((r) => r.headerAddress), ...o.legacy]
      .filter(headerFor)
      .map((address) => ({ address }))

  const fullTo = headerList(toOut)
  const ccHeaders = cc.length ? headerList(ccOut) : []
  // Undefined rather than empty: a Cc header listing nobody (every address was
  // already in To) should not be emitted at all.
  const fullCc = ccHeaders.length ? ccHeaders : undefined

  const rfcParams = {
    from,
    to: fullTo,
    cc: fullCc,
    subject: params.subject,
    body: params.body,
    bodyHtml: params.bodyHtml,
    inReplyTo: params.inReplyTo,
    references: params.references,
    // Shared by the Sent copy and the external copy, so replies thread.
    messageId: `<${crypto.randomUUID()}@${BRIDGE_DOMAIN}>`,
  }
  const rfc2822 = buildRfc2822(rfcParams)
  // §4 "Content is a byte string": the rumor carries the message as one code
  // unit per octet, so the far side can recover the exact bytes. We compose in
  // UTF-8 and declare that charset, so encode here rather than shipping the
  // JS string, whose non-ASCII characters are multi-byte.
  const content = bytesToMessageString(new TextEncoder().encode(rfc2822))

  const wraps: Event[] = []
  const targets: string[] = []
  let attachmentTags: string[][] = []

  const rumorFor = (
    recipientPubkey: string,
    wrapSecret: Uint8Array,
    deliverTo?: string[],
    rfcOverride?: string,
  ) =>
    buildMailRumor({
      senderPubkey,
      recipientPubkey,
      rfc2822: rfcOverride ?? content,
      deliverTo,
      wrapSecret,
      // The bridge delivers links, so it has no use for the file keys.
      extraTags: deliverTo ? [] : attachmentTags,
    })

  const add = async (recipientPubkey: string, deliverTo?: string[], rfcOverride?: string) => {
    // One ephemeral key per wrap, generated first and shared between the rumor
    // (WRAP_KEY_TAG — what makes the recipient's "delete forever" real) and the
    // wrap signature. Splitting them hands the recipient a useless key.
    const ephemeralSk = generateSecretKey()
    const rumor = rumorFor(recipientPubkey, ephemeralSk, deliverTo, rfcOverride)
    wraps.push(await sealAndWrap(rumor, recipientPubkey, signer, { ephemeralSk }))
    targets.push(recipientPubkey)
  }

  // PGP is applied HERE and only here, once, to the PLAINTEXT body. The
  // composer never hands us an already-armored body — it passes its lock state
  // (`encrypt`) and the passphrase for the From alias's key. Encrypting in
  // both places nested two layers (decrypting the outer yielded a second
  // armored block), which Proton cannot render. See ADR-006.
  //
  // Every recipient we hold a key for — Nostr-direct and legacy alike — shares
  // one encrypted document; recipients without a key get the plaintext one
  // (mixed delivery). The From alias's own halves are always among the
  // recipients (encryptBody adds them), so the Sent self-copy stays readable.
  const pgp = params.encrypt ? params.pgp : undefined
  const keyed = (address: string) => !!pgp && !!keyForAddress(pgp, address)
  const pgpTolist = [...nostrTargets.map((r) => r.headerAddress), ...legacy]
  const pgpRecipients = pgpTolist.filter(keyed)
  let pgpRfc: string | undefined
  let encryptToRfc: ((body: string) => Promise<string>) | undefined
  if (params.encrypt) {
    // Fail closed when the lock is on but the key state cannot back it: a
    // missing map or a missing From key is a caller/settings divergence, and
    // sending plaintext anyway is exactly the silent downgrade this fixes.
    if (!pgp) {
      return {
        wraps: [],
        targets: [],
        errors: ['Could not encrypt this message: no PGP settings were provided.'],
      }
    }
    if (!keyed(from.address)) {
      return {
        wraps: [],
        targets: [],
        errors: [`Could not encrypt this message: no PGP key for ${from.address}.`],
      }
    }
    // A keyless recipient's copy is plaintext, and so would its links be.
    const keyless = legacy.filter((address) => !keyed(address))
    if (attachmentList.length && keyless.length) {
      return {
        wraps: [],
        targets: [],
        errors: [
          `Attachments cannot be encrypted for ${keyless.join(', ')}: no PGP key. ` +
            `Turn off encryption for this message, or send to them separately.`,
        ],
      }
    }
    encryptToRfc = async (body) => {
      const { encryptBody } = await import('@/app/lib/pgp/compose')
      const armored = await encryptBody({
        body,
        fromAddress: from.address,
        recipients: pgpRecipients,
        settings: pgp,
        passphrase: params.pgpPassphrase,
      })
      // Deliberately no bodyHtml: the HTML part would carry the plaintext the
      // PGP layer exists to protect.
      return bytesToMessageString(
        new TextEncoder().encode(
          buildRfc2822({
            from,
            to: fullTo,
            cc: fullCc,
            subject: params.subject,
            body: armored,
            inReplyTo: params.inReplyTo,
            references: params.references,
            messageId: rfcParams.messageId,
          }),
        ),
      )
    }
    try {
      pgpRfc = await encryptToRfc(params.body)
    } catch (e) {
      // Fail closed. The user asked for encryption; silently falling back to
      // plaintext (the old behaviour) is how a locked key turned an encrypted
      // send into a cleartext one with no signal anywhere (AGENTS rule 10).
      return {
        wraps: [],
        targets: [],
        errors: [
          `Could not encrypt this message: ${e instanceof Error ? e.message : String(e)}`,
        ],
      }
    }
  }
  const pgpKeyed = new Set(pgpRecipients.map((a) => a.trim().toLowerCase()))

  if (legacy.length) {
    if (!ctx.bridgePubkey) {
      return {
        wraps: [],
        targets: [],
        errors: ['No bridge configured — set your outbound bridge in Settings'],
      }
    }
    // Replay the bridge's authorizeSender (outbound.ts) before publishing: the
    // From domain must be one this bridge serves, and the address must resolve
    // over NIP-05 to the sender's key. An npub From is provably *owned* by this
    // key (see senderOwnsFromAddress above) but is not a NIP-05 name the bridge
    // resolves, so mail to external recipients from an npub From is silently
    // bounced with a postmaster "does not exist" reply. Catch it here so the
    // user gets a clear message instead. No npub shortcut on this path: it
    // must match the bridge exactly. Mail to local (Nostr-direct) recipients
    // never reaches this branch, so an npub From stays legal for internal mail.
    const fromParts = splitAddress(from.address)
    const bridgeOwnership: Ownership =
      !fromParts ||
      !ctx.localDomains.includes(fromParts.domain) ||
      isNpub(fromParts.localpart)
        ? 'not-owned'
        : isOwnedAlias(from.address, params.ownedAliases)
          ? 'owned'
          : await nip05OwnsFrom(from.address, senderPubkey)
    if (bridgeOwnership === 'unknown') {
      return { wraps: [], targets: [], errors: [unverifiedSenderError(from.address)] }
    }
    if (bridgeOwnership !== 'owned') {
      return {
        wraps: [],
        targets: [],
        errors: [unregisteredSenderError(from.address, ctx.localDomains)],
      }
    }
  }

  const pgpRfcFor = (address: string) =>
    pgpKeyed.has(address.trim().toLowerCase()) ? pgpRfc : undefined

  /** The external copy of a message with attachments: links in the body. */
  const linkedRfc = async (shared: SharedAttachment[]): Promise<string> => {
    const linkedBody = bodyWithLinks(params.body, shared)
    if (encryptToRfc) return encryptToRfc(linkedBody)
    return bytesToMessageString(
      new TextEncoder().encode(
        buildRfc2822({
          ...rfcParams,
          body: linkedBody,
          bodyHtml: htmlWithLinks(params.bodyHtml ?? plainTextToHtml(params.body), shared),
        }),
      ),
    )
  }

  // Attachments make every copy bigger: tags for Nostr recipients, links (and
  // the text a second time, as HTML) for external ones. Relays refuse events
  // over a size cap, so measure each copy with stand-ins of the right length
  // before uploading.
  if (attachmentList.length) {
    const standIns = attachmentList.map((a) => placeholderUpload(a, attachmentServers))
    attachmentTags = standIns.map(buildImetaTag)
    const wrapSecret = generateSecretKey()
    const sizes = [
      ...nostrTargets.map((r) =>
        wrapEventSize(
          rumorFor(r.pubkey, wrapSecret, undefined, pgpRfcFor(r.headerAddress)),
          r.pubkey,
        ),
      ),
      wrapEventSize(rumorFor(senderPubkey, wrapSecret, undefined, pgpRfc), senderPubkey),
    ]
    if (legacy.length && ctx.bridgePubkey) {
      const rfc = await linkedRfc(await placeholderShares(standIns, senderPubkey))
      sizes.push(
        wrapEventSize(rumorFor(ctx.bridgePubkey, wrapSecret, legacy, rfc), ctx.bridgePubkey),
      )
    }
    if (Math.max(...sizes) > MAX_WRAP_EVENT_BYTES) {
      return {
        wraps: [],
        targets: [],
        errors: [
          'This message is too long to send with its attachments. ' +
            'Shorten the text (including any quoted reply), attach fewer files, ' +
            'or send the files in a separate message.',
        ],
      }
    }
  }

  let uploaded: UploadedAttachment[] = []
  try {
    if (attachmentList.length) {
      uploaded = await uploadMailAttachments(attachmentList, {
        servers: attachmentServers,
        signer,
        signal: params.signal,
        onProgress: params.onAttachmentProgress,
      })
      attachmentTags = uploaded.map(buildImetaTag)
    }

    for (const r of nostrTargets) {
      await add(r.pubkey, undefined, pgpRfcFor(r.headerAddress))
    }

    if (legacy.length && ctx.bridgePubkey) {
      let linkedContent: string | undefined
      let linkedPgpRfc = pgpRfc
      if (uploaded.length) {
        const shared = await shareAttachments(uploaded, { senderPubkey, signal: params.signal })
        const rfc = await linkedRfc(shared)
        if (encryptToRfc) linkedPgpRfc = rfc
        else linkedContent = rfc
      }

      // MIXED encryption for legacy recipients: those we hold a key for ride the
      // encrypted document; the rest go out as plaintext. Each mode gets its own
      // bridge wrap (one wrap per mode, NOT per recipient — the bridge expands
      // `deliver` tags), and each document carries the FULL To/Cc header lists
      // so every recipient sees the complete audience, including those who
      // received it in the other form — the standard "you were BCC'd by
      // encryption" transparency a mixed send must preserve.
      if (linkedPgpRfc) {
        const encryptable = legacy.filter((a) => pgpKeyed.has(a.trim().toLowerCase()))
        const plaintext = legacy.filter((a) => !pgpKeyed.has(a.trim().toLowerCase()))
        if (encryptable.length) await add(ctx.bridgePubkey, encryptable, linkedPgpRfc)
        if (plaintext.length) await add(ctx.bridgePubkey, plaintext)
      } else {
        await add(ctx.bridgePubkey, legacy, linkedContent)
      }
    }

    await add(senderPubkey, undefined, pgpRfc)
    params.signal?.throwIfAborted()
  } catch (e) {
    // Nothing has been delivered yet, so no recipient can be holding a link.
    void deleteUploadedBlobs(
      uploaded.map((u) => u.blobHash),
      { servers: attachmentServers, signer },
    )
    throw e
  }

  return { wraps, targets, errors: [] }
}

export async function sendMail(params: SendMailParams): Promise<void> {
  const { wraps, targets, errors } = await buildWraps(params)
  if (errors.length) throw new Error(errors.join('; '))

  // From here a timeout can hide a delivery that succeeded, so uploaded files
  // are kept even on failure: an orphaned blob beats a recipient's dead link.
  params.onDelivering?.()

  // Bridge-bound wraps ride the backend's send-wrap API first (discovered via
  // the well-known document) and only fall back to the relay publish when that
  // is unavailable; Nostr-direct wraps and the self-copy always relay. See
  // deliver.ts for the routing rule and the fallback.
  await deliverWraps({
    wraps,
    targets,
    senderPubkey: params.senderPubkey,
    bridgePubkey: params.ctx.bridgePubkey,
    bridgeDomain: params.ctx.ownDomain || BRIDGE_DOMAIN,
    active: params.active,
  })
}
