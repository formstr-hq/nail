import { generateSecretKey, getEventHash, getPublicKey, finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { getConversationKey, encrypt } from "nostr-tools/nip44";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import type { Event } from "nostr-tools";
import { KIND_MAIL, KIND_SEAL, KIND_GIFTWRAP, MAX_RUMOR_AGE_SECONDS } from "./constants.js";
import type { ProtocolSigner, Rumor, UnwrapResult } from "./types.js";
import { isSignerFailure } from "./types.js";

const TWO_DAYS = 2 * 24 * 60 * 60;

/** NIP-59: outer timestamps are randomized into the past to thwart time analysis. */
function randomPast(now: number): number {
  return now - Math.floor(Math.random() * TWO_DAYS);
}

/**
 * Build any rumor (unsigned inner event) with a computed id. `p` is always the
 * first tag — it names the recipient the seal is encrypted to. Callers add
 * kind-specific tags via `extraTags` (mail's `deliver` targets, a health ping's
 * `nonce`, …). The id is `getEventHash` over the same shape nostr-tools uses, so
 * `unwrapAndVerify`'s shape and author checks hold on the far side.
 */
export function buildRumor(params: {
  senderPubkey: string;
  recipientPubkey: string;
  kind: number;
  content: string;
  extraTags?: string[][];
}): Rumor {
  const rumor = {
    kind: params.kind,
    pubkey: params.senderPubkey,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["p", params.recipientPubkey], ...(params.extraTags ?? [])],
    content: params.content,
  };
  return { ...rumor, id: getEventHash(rumor) };
}

/**
 * Rumor tag carrying the gift wrap's ephemeral signing key, hex-encoded.
 *
 * NIP-09 says a deletion request is only honored when it comes from the
 * deleted event's own author — but a gift wrap is signed by a throwaway
 * ephemeral key (see sealAndWrap), so the recipient could never delete their
 * own mail. Handing them that key inside the rumor (which only they can
 * decrypt, since it travels NIP-44-encrypted to their key inside the seal)
 * is what makes "delete forever" real: they sign the kind-5 AS the wrap's
 * author and NIP-09 relays, our local relay included, honor it.
 *
 * The capability granted is deletion of this one wrap only — the key cannot
 * read anything (wrap content needs the recipient's key) and signs nothing
 * else. The sender/bridge necessarily retains the same capability; that is
 * inherent to being the wrap's author, not a new privilege.
 */
export const WRAP_KEY_TAG = "wrapkey";

/**
 * Rumor tag carrying the SMTP envelope recipient an inbound message was
 * delivered to: `["delivered-to", "alice@mailstr.app"]`.
 *
 * Forwarding services routinely preserve the original `To:` header while
 * delivering to the user's mailstr address over the SMTP envelope (RCPT TO).
 * The bridge resolves that envelope recipient to the Nostr key, so it is the
 * one authoritative fact about which mailbox the message reached. Recording it
 * as a tag keeps the original RFC 2822 message byte-for-byte intact while
 * letting the client group the message under the right inbox.
 */
export const DELIVERED_TO_TAG = "delivered-to";

export function deliveredToTag(address: string): string[] {
  return [DELIVERED_TO_TAG, address];
}

/** Envelope recipients recorded on a rumor (empty for older/outbound mail). */
export function deliveredToAddresses(tags: string[][]): string[] {
  return tags
    .filter(
      (t) => t[0] === DELIVERED_TO_TAG && typeof t[1] === "string" && t[1].trim() !== "",
    )
    .map((t) => t[1].trim());
}

export function buildMailRumor(params: {
  senderPubkey: string;
  recipientPubkey: string;
  rfc2822: string;
  deliverTo?: string[];
  /** The ephemeral key that will sign the outer wrap; see WRAP_KEY_TAG. */
  wrapSecret?: Uint8Array;
  /** Kind-specific tags appended after the mail's own (e.g. chunk metadata). */
  extraTags?: string[][];
}): Rumor {
  return buildRumor({
    senderPubkey: params.senderPubkey,
    recipientPubkey: params.recipientPubkey,
    kind: KIND_MAIL,
    content: params.rfc2822,
    extraTags: [
      ...(params.deliverTo ?? []).map((address) => ["deliver", address]),
      ...(params.wrapSecret ? [[WRAP_KEY_TAG, bytesToHex(params.wrapSecret)]] : []),
      ...(params.extraTags ?? []),
    ],
  });
}

/** Structural check for the six fields `Rumor` requires (types.ts). A rumor
 * that fails this can't be trusted downstream: `deliverTargets` assumes
 * `tags` is an array of string arrays, and the staleness check assumes
 * `created_at` is a number — any of these being wrong turns into an
 * uncaught crash (e.g. `null[0]` in `deliverTargets`) or a silently
 * bypassed replay check (`now - undefined` is `NaN`, and `NaN > maxAge` is
 * always false). Mirrors nostr-tools' own `validateEvent` tag check. */
function isValidRumorShape(value: unknown): value is Rumor {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.kind === "number" &&
    typeof r.pubkey === "string" &&
    typeof r.created_at === "number" &&
    Array.isArray(r.tags) &&
    r.tags.every((tag) => Array.isArray(tag) && tag.every((el) => typeof el === "string")) &&
    typeof r.content === "string"
  );
}

/** The envelope for this hop — who the bridge must deliver to (§4). */
export function deliverTargets(rumor: Rumor): string[] {
  return rumor.tags.filter((t) => t[0] === "deliver" && t[1]).map((t) => t[1]);
}

/**
 * Seal the rumor and gift-wrap it for the recipient.
 *
 * When `ephemeralSk` is supplied it is used to sign the wrap instead of a
 * freshly generated one — callers that embed the key in the rumor (see
 * WRAP_KEY_TAG) must generate it first and pass the SAME key to both, or the
 * recipient ends up with a deletion key that matches nothing and every
 * "delete forever" they attempt silently does nothing.
 */
export async function sealAndWrap(
  rumor: Rumor,
  recipientPubkey: string,
  signer: ProtocolSigner,
  opts: { wrapKind?: number; ephemeralSk?: Uint8Array } = {},
): Promise<Event> {
  const now = Math.floor(Date.now() / 1000);

  const seal = await signer.signEvent({
    kind: KIND_SEAL,
    pubkey: await signer.getPublicKey(),
    created_at: randomPast(now),
    tags: [],
    content: await signer.nip44Encrypt(recipientPubkey, JSON.stringify(rumor)),
  });

  let ephemeralSk = opts.ephemeralSk;
  ephemeralSk ??= generateSecretKey();
  return finalizeEvent(
    {
      // Mail uses the standard, persisted gift-wrap kind; transient control
      // traffic (receipts, health pings) passes `wrapKind: KIND_GIFTWRAP_EPHEMERAL`
      // so relays broadcast without storing it. The inner rumor kind is unchanged.
      kind: opts.wrapKind ?? KIND_GIFTWRAP,
      created_at: randomPast(now),
      // `p` routes the wrap; `k` marks the *inner* kind so a recipient can tell
      // mailstr mail (1301) from other NIP-59 gift-wraps (e.g. NIP-17 DMs, also
      // kind 1059) WITHOUT unwrapping — which is what lets the background
      // notifier filter mail-only (`#k`) instead of pinging on every DM. The
      // only thing this leaks to a relay observer is "this wrap is mail", and
      // the address↔npub link is already public via NIP-05; sender, content
      // and true timing stay hidden.
      tags: [["p", recipientPubkey], ["k", String(rumor.kind)]],
      content: encrypt(
        JSON.stringify(seal),
        getConversationKey(ephemeralSk, recipientPubkey),
      ),
    },
    ephemeralSk,
  );
}

/**
 * Unwrap a gift wrap and apply verification rules 1-4 from §4.
 *
 * Deliberately does NOT use nostr-tools' unwrapEvent: that helper discards the
 * seal and never checks rumor.pubkey against seal.pubkey, which makes sender
 * spoofing trivial for anything that authorizes on the rumor (§5).
 */
export async function unwrapAndVerify(
  wrap: Event,
  signer: ProtocolSigner,
  opts: { maxAgeSeconds?: number; now?: number; acceptKinds?: number[] } = {},
): Promise<UnwrapResult> {
  const maxAge = opts.maxAgeSeconds ?? MAX_RUMOR_AGE_SECONDS;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  // Rule 4 (§4): which inner kinds this caller is willing to accept. Defaults to
  // mail only, so existing callers are unchanged; the bridge additionally accepts
  // its health-ping loopback and the client accepts delivery receipts. Anything
  // outside the set is still rejected as wrong-rumor-kind.
  const acceptKinds = opts.acceptKinds ?? [KIND_MAIL];

  // Failure here is routine: relays hand us every wrap p-tagged to us, and
  // most are not ours to decrypt. But not every throw is "not ours": a signer
  // that timed out, refused, or errored (NIP-46 bunker down) also throws, and
  // classifying that as routine swallows real mail with no signal. The signer
  // wrapper tags those failures (SignerTimeoutError) so callers can tell the
  // two apart — see the client's DecodeQueue failure taxonomy.
  let sealPlaintext: string;
  try {
    sealPlaintext = await signer.nip44Decrypt(wrap.pubkey, wrap.content);
  } catch (e) {
    if (isSignerFailure(e)) return { ok: false, reason: "signer-error" };
    return { ok: false, reason: "not-for-us" };
  }

  // Decryption succeeded, so this wrap genuinely was addressed to us — a
  // non-JSON or malformed result past this point is broken/hostile input,
  // not routine traffic, and must be reported rather than swallowed.
  let seal: Event;
  try {
    const parsed: unknown = JSON.parse(sealPlaintext);
    if (typeof parsed !== "object" || parsed === null) {
      return { ok: false, reason: "malformed-seal" };
    }
    seal = parsed as Event;
  } catch {
    return { ok: false, reason: "malformed-seal" };
  }

  if (typeof seal.kind !== "number" || typeof seal.pubkey !== "string") {
    return { ok: false, reason: "malformed-seal" };
  }
  // Rules in spec order: (1) signature, (2) seal.kind, (3) author match,
  // (4) rumor.kind, (5) staleness.
  if (!verifyEvent(seal)) return { ok: false, reason: "bad-seal-signature" };
  if (seal.kind !== KIND_SEAL) return { ok: false, reason: "wrong-seal-kind" };

  let rumor: Rumor;
  try {
    const parsed: unknown = JSON.parse(await signer.nip44Decrypt(seal.pubkey, seal.content));
    if (!isValidRumorShape(parsed)) {
      return { ok: false, reason: "malformed-rumor" };
    }
    rumor = parsed;
  } catch {
    return { ok: false, reason: "malformed-rumor" };
  }

  // Rule 3 — the one nostr-tools omits. Everything downstream authorizes on
  // seal.pubkey, so a rumor claiming a different author is hostile.
  if (rumor.pubkey !== seal.pubkey) return { ok: false, reason: "author-mismatch" };

  if (!acceptKinds.includes(rumor.kind)) return { ok: false, reason: "wrong-rumor-kind" };
  if (now - rumor.created_at > maxAge) return { ok: false, reason: "expired" };

  // Rule 6 — a sender that embeds a WRAP_KEY_TAG (see above) is handing us the
  // wrap author's signing key for NIP-09 deletion. If that key does not derive
  // to the wrap's actual pubkey the rumor is lying, and every deletion signed
  // with it would fail silently at the relay — reject the wrap now, while the
  // lie is attributable, rather than letting mail we can never delete through.
  const wrapSecret = rumor.tags.find(
    (t) => t[0] === WRAP_KEY_TAG && typeof t[1] === "string",
  )?.[1];
  if (wrapSecret !== undefined) {
    let valid = false;
    try {
      valid =
        /^[0-9a-f]{64}$/.test(wrapSecret) && getPublicKey(hexToBytes(wrapSecret)) === wrap.pubkey;
    } catch {
      valid = false; // not a parseable secret key at all
    }
    if (!valid) return { ok: false, reason: "wrapkey-mismatch" };
  }

  return { ok: true, seal, rumor, wrapSecret };
}
