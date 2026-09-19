import { simpleParser } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { uploadAttachment } from "./protocol/attachmentUpload.js";
import { MAX_PLAINTEXT_BYTES } from "./protocol/constants.js";
import { bytesToMessageString, messageStringToBytes } from "./protocol/bytes.js";
import { detectPgpMimeArmor } from "./protocol/pgpMime.js";

/**
 * Per-attachment inline ceiling, mirroring the client's own
 * `BLOSSOM_THRESHOLD_BYTES` (`client/web/src/app/lib/nostr/constants.ts`) —
 * both sides use the same number for the same reason: keep the *combined*
 * message under `MAX_PLAINTEXT_BYTES` after base64 inflation.
 */
const INLINE_THRESHOLD_BYTES = 60_000;

export interface OffloadResult {
  /** The (possibly rebuilt) message, as a byte string — same convention
   *  the rest of the pipeline uses (§4 "Content is a byte string"). */
  raw: string;
  /** `imeta` tags for whatever got offloaded — empty when nothing did. */
  imetaTags: string[][];
}

function addressText(value: { text: string } | { text: string }[] | undefined): string | undefined {
  if (!value) return undefined;
  return Array.isArray(value) ? value.map((v) => v.text).join(", ") : value.text;
}

/**
 * Real SMTP mail has no NIP-44 size ceiling, so an inbound message with a
 * real attachment routinely exceeds mailstr's 65535-byte plaintext limit —
 * left as-is, sealing it would simply throw and the message would bounce
 * (via the LMTP 451 path) forever, since a retry doesn't change its size.
 *
 * When the raw message fits, this is a no-op — the common case pays nothing.
 * When it doesn't, attachments over `INLINE_THRESHOLD_BYTES` are uploaded to
 * Blossom (ephemeral upload identity — see `attachmentUpload.ts`) and
 * replaced with an `imeta` tag on the rumor; a failed upload becomes a small
 * inline `.txt` explaining why, exactly like the client's own compose-side
 * fallback (`composeAttachments.ts`) — never a silently dropped attachment.
 *
 * Reconstructing the message via `MailComposer` is a best-effort rebuild,
 * not a byte-identical one: it preserves the headers that matter for
 * identity and threading (`Message-ID`, `Date`, `References`, `In-Reply-To`,
 * `From`/`To`/`Cc`, `Subject`) explicitly, but exact MIME framing (boundary
 * strings, header field ordering/folding) will differ from the original.
 * That's an acceptable tradeoff only because it's the sole way to get an
 * otherwise-undeliverable message under the size ceiling at all.
 *
 * **RFC 3156 PGP/MIME is deliberately excluded from all of the above.** Its
 * `application/octet-stream` "attachment" is not an attachment — it's the
 * entire encrypted message (text AND real attachments packed inside the
 * ciphertext; see `pgpMime.ts`). The bridge holds no PGP key, so it cannot
 * open that ciphertext to find where the real attachments are inside it —
 * unlike a normal message, "strip the big part, keep the small parts" would
 * strip the message itself, leaving a rebuilt shell with an empty body.
 * `detectPgpMimeArmor` catches this shape before the generic loop below ever
 * runs, and this function no-ops exactly like the "nothing to strip" case —
 * the message still bounces if oversized, same as before this module
 * existed. Real support (offloading the whole ciphertext blob, with the
 * client fetching and substituting it before decrypting) is out of scope
 * here; this only guarantees the size code path never corrupts one.
 */
export async function offloadLargeAttachments(
  raw: string,
  servers: string[],
): Promise<OffloadResult> {
  const rawBytes = messageStringToBytes(raw);
  if (rawBytes.byteLength <= MAX_PLAINTEXT_BYTES) {
    return { raw, imetaTags: [] };
  }

  const parsed = await simpleParser(Buffer.from(rawBytes));
  if (!parsed.attachments.length) {
    // Oversized with nothing to strip (e.g. a huge text body) — nothing this
    // module can do; let the existing NIP-44 failure surface as it does today.
    return { raw, imetaTags: [] };
  }

  if (
    detectPgpMimeArmor(
      parsed.attachments.map((a) => ({ mimeType: a.contentType, content: a.content })),
    )
  ) {
    // See the module doc above — never split a PGP/MIME ciphertext part as
    // if it were a regular attachment.
    return { raw, imetaTags: [] };
  }

  const imetaTags: string[][] = [];
  const keptAttachments: { filename: string; content: Buffer; contentType: string }[] = [];

  for (const attachment of parsed.attachments) {
    const filename = attachment.filename ?? "attachment";
    if (attachment.content.byteLength <= INLINE_THRESHOLD_BYTES) {
      keptAttachments.push({ filename, content: attachment.content, contentType: attachment.contentType });
      continue;
    }

    const result = await uploadAttachment({
      bytes: new Uint8Array(attachment.content),
      filename,
      mimeType: attachment.contentType,
      servers,
    });

    if (result.ok) {
      imetaTags.push(result.imetaTag);
      continue;
    }

    const reasons = result.failures.map((f) => `- ${f.server}: ${f.error}`).join("\n");
    const message =
      `Could not deliver the attachment "${filename}" (${attachment.content.byteLength} bytes) ` +
      `to any configured Blossom server.\n\n${reasons}\n`;
    keptAttachments.push({
      filename: `${filename}.error.txt`,
      content: Buffer.from(message, "utf8"),
      contentType: "text/plain",
    });
  }

  const composer = new MailComposer({
    from: parsed.from?.text,
    to: addressText(parsed.to),
    cc: addressText(parsed.cc),
    subject: parsed.subject,
    text: parsed.text,
    html: parsed.html || undefined,
    attachments: keptAttachments,
    // Preserved explicitly — these are what mailstr's identity/threading
    // model actually depends on (§4), not the surrounding MIME framing.
    messageId: parsed.messageId,
    date: parsed.date,
    references: parsed.references,
    inReplyTo: parsed.inReplyTo,
  });

  const rebuilt: Buffer = await new Promise((resolve, reject) => {
    composer.compile().build((err: Error | null, message: Buffer) => {
      if (err) reject(err);
      else resolve(message);
    });
  });

  return { raw: bytesToMessageString(new Uint8Array(rebuilt)), imetaTags };
}
