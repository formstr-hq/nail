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
import { probeNip05 } from '@/app/lib/nostr/nip05'
import { buildRfc2822, buildMimeBody } from './rfc2822'
import { prepareAttachments, type ComposeAttachment } from './composeAttachments'
import { resolveRecipients, type ResolveContext } from './resolve'
import type { MailAddress } from '@/app/types/mail'
import type { PgpSettings } from '@/app/lib/pgp/keyring'
import { keyForAddress } from '@/app/lib/pgp/keyring'

export type { ComposeAttachment }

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
 * UX guard, not the security boundary. The bridge enforces against
 * `seal.pubkey`, the only version an attacker cannot route around; a modified
 * client can skip this entirely.
 */
async function senderOwnsFromAddress(from: string, senderPubkey: string): Promise<boolean> {
  const parts = splitAddress(from)
  if (!parts) return false

  // `<npub>@<domain>` is derived from the key itself, so ownership is provable
  // locally — no lookup, and it works before any name has been registered.
  if (isNpub(parts.localpart)) {
    try {
      return (nip19.decode(parts.localpart).data as string) === senderPubkey
    } catch {
      return false
    }
  }

  return (await probeNip05(from)) === senderPubkey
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
  /** Files picked in the composer, already read into memory. Small ones are
   *  inlined; large ones go to Blossom — see `composeAttachments.ts`. */
  attachments?: ComposeAttachment[]
}

/**
 * Everything `buildWraps` needs — `SendMailParams` minus the active signer,
 * which only the delivery half (`deliverWraps`) consumes.
 */
export type BuildWrapsParams = Omit<SendMailParams, 'active'>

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
  // is confusing rather than informative.
  if (!(await senderOwnsFromAddress(from.address, senderPubkey))) {
    return {
      wraps: [],
      targets: [],
      errors: [
        `You do not own "${from.address}", so it cannot be used as the From address. ` +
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

  // Classifies each attachment as inline vs Blossom-hosted, uploads the
  // hosted ones, and (only if there are legacy recipients) builds the
  // attachments.txt share-link fallback for them — see composeAttachments.ts.
  const prepared = await prepareAttachments(
    params.attachments,
    params.body,
    params.bodyHtml,
    senderPubkey,
    legacy.length > 0,
  )

  const rfc2822 = buildRfc2822({
    from,
    to: fullTo,
    cc: fullCc,
    subject: params.subject,
    body: params.body,
    bodyHtml: params.bodyHtml,
    inReplyTo: params.inReplyTo,
    references: params.references,
    attachments: prepared.inline,
  })

  // §4 "Content is a byte string": the rumor carries the message as one code
  // unit per octet, so the far side can recover the exact bytes. We compose in
  // UTF-8 and declare that charset, so encode here rather than shipping the
  // JS string, whose non-ASCII characters are multi-byte.
  const content = bytesToMessageString(new TextEncoder().encode(rfc2822))

  const wraps: Event[] = []
  const targets: string[] = []

  const add = async (
    recipientPubkey: string,
    deliverTo?: string[],
    rfcOverride?: string,
    imetaTags?: string[][],
  ) => {
    // One ephemeral key per wrap, generated first and shared between the rumor
    // (WRAP_KEY_TAG — what makes the recipient's "delete forever" real) and the
    // wrap signature. Splitting them hands the recipient a useless key.
    const ephemeralSk = generateSecretKey()
    const rumor = buildMailRumor({
      senderPubkey,
      recipientPubkey,
      rfc2822: rfcOverride ?? content,
      deliverTo,
      wrapSecret: ephemeralSk,
      imetaTags,
    })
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
    try {
      const { encryptBody } = await import('@/app/lib/pgp/compose')
      // Full RFC 3156 semantics when this send carries inline attachments:
      // the PGP payload is the entire MIME body — text, html, and the inline
      // files — so a "private" attachment's bytes never ride in cleartext
      // next to the armor. buildMimeBody's output starts with `Content-Type`,
      // which is what usePgpMessage.ts's unwrapMimeEnvelope checks for to
      // re-parse a decrypted body. The legacy `attachments.txt` share-link
      // list is deliberately NOT here: it is meaningless to a Nostr-native
      // reader whose client already decrypts the real `imeta` file, and
      // including it would list every hosted file twice. It rides the separate
      // legacy-bound encrypted document below. With no attachments we keep
      // ADR-006's plain-body shape: the HTML part is deliberately omitted (it
      // would carry the plaintext the PGP layer exists to protect) and
      // decrypting yields the body directly.
      const armored = await encryptBody({
        body: prepared.inline.length
          ? buildMimeBody({
              body: params.body,
              bodyHtml: params.bodyHtml,
              attachments: prepared.inline,
            })
          : params.body,
        fromAddress: from.address,
        recipients: pgpRecipients,
        settings: pgp,
        passphrase: params.pgpPassphrase,
      })
      pgpRfc = bytesToMessageString(
        new TextEncoder().encode(
          buildRfc2822({
            from,
            to: fullTo,
            cc: fullCc,
            subject: params.subject,
            body: armored,
            inReplyTo: params.inReplyTo,
            references: params.references,
          }),
        ),
      )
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

  // Nostr-native recipients read `imeta` tags directly — no share-link
  // fallback needed, so the same tags apply to every native wrap. A recipient
  // we hold a key for gets the shared encrypted document; the rest get the
  // plaintext one.
  for (const r of nostrTargets) {
    const rfc = pgpKeyed.has(r.headerAddress.trim().toLowerCase()) ? pgpRfc : undefined
    await add(r.pubkey, undefined, rfc, prepared.imetaTags)
  }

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
    if (
      !fromParts ||
      !ctx.localDomains.includes(fromParts.domain) ||
      (await probeNip05(from.address)) !== senderPubkey
    ) {
      return {
        wraps: [],
        targets: [],
        errors: [unregisteredSenderError(from.address, ctx.localDomains)],
      }
    }

    // MIXED encryption for legacy recipients: those we hold a key for ride the
    // encrypted document; the rest go out as plaintext. Each mode gets its own
    // bridge wrap (one wrap per mode, NOT per recipient — the bridge expands
    // `deliver` tags), and each document carries the FULL To/Cc header lists
    // so every recipient sees the complete audience, including those who
    // received it in the other form — the standard "you were BCC'd by
    // encryption" transparency a mixed send must preserve.
    const encryptable = legacy.filter((a) => pgpKeyed.has(a.trim().toLowerCase()))
    const plaintext = legacy.filter((a) => !pgpKeyed.has(a.trim().toLowerCase()))

    // Legacy recipients have no mailstr client to read an `imeta` tag with,
    // so Blossom-hosted attachments ride as a small `attachments.txt`
    // share-link list instead (prepared above) — added on TOP of the same
    // inline attachments every other body gets, never instead of them.
    const legacyAttachments = [...prepared.inline, ...prepared.legacyExtra]

    // The legacy encrypted document differs from the shared `pgpRfc` only when
    // it must also carry `attachments.txt`. That file is legacy-only by
    // design: a native reader's client decrypts the real `imeta` file
    // directly, so putting the link list in the shared document would list
    // every hosted file twice. Reuse the shared document when there is no
    // such extra — one encryption, not two. The list and the decryption key
    // inside its links ride the armor, never the cleartext envelope
    // (buildMimeBody's output is the whole PGP payload — see the note above).
    let legacyRfc = pgpRfc
    if (params.encrypt && pgp && encryptable.length && prepared.legacyExtra.length) {
      try {
        const { encryptBody } = await import('@/app/lib/pgp/compose')
        const armored = await encryptBody({
          body: buildMimeBody({
            body: params.body,
            bodyHtml: params.bodyHtml,
            attachments: legacyAttachments,
          }),
          fromAddress: from.address,
          recipients: encryptable,
          settings: pgp,
          passphrase: params.pgpPassphrase,
        })
        legacyRfc = bytesToMessageString(
          new TextEncoder().encode(
            buildRfc2822({
              from,
              to: fullTo,
              cc: fullCc,
              subject: params.subject,
              body: armored,
              inReplyTo: params.inReplyTo,
              references: params.references,
            }),
          ),
        )
      } catch (e) {
        // Fail closed, same as the shared document: a locked key must never
        // silently downgrade a legacy recipient's attachments to cleartext.
        return {
          wraps: [],
          targets: [],
          errors: [
            `Could not encrypt this message: ${e instanceof Error ? e.message : String(e)}`,
          ],
        }
      }
    }

    // The plaintext document picks up `attachments.txt` too, on the same
    // terms. With no extra it is the already-built `content` (inline files
    // included), so we avoid rebuilding it.
    const plaintextContent = prepared.legacyExtra.length
      ? bytesToMessageString(
          new TextEncoder().encode(
            buildRfc2822({
              from,
              to: fullTo,
              cc: fullCc,
              subject: params.subject,
              body: params.body,
              bodyHtml: params.bodyHtml,
              inReplyTo: params.inReplyTo,
              references: params.references,
              attachments: legacyAttachments,
            }),
          ),
        )
      : undefined

    // Encrypted document first: its recipients get ciphertext, and the document
    // lists the full audience. The plaintext wrap (when any) follows with the
    // same full headers.
    if (encryptable.length && legacyRfc) {
      await add(ctx.bridgePubkey, encryptable, legacyRfc)
    }
    if (plaintext.length) {
      await add(ctx.bridgePubkey, plaintext, plaintextContent)
    }
  }

  // The self-copy (Sent folder) is read by our own client, same as a native
  // recipient — it gets the real `imeta` tags too, not the legacy link list,
  // and the shared encrypted document (inline files included) when keyed.
  await add(senderPubkey, undefined, pgpRfc, prepared.imetaTags)

  return { wraps, targets, errors: [] }
}

export async function sendMail(params: SendMailParams): Promise<void> {
  const { wraps, targets, errors } = await buildWraps(params)
  if (errors.length) throw new Error(errors.join('; '))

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
