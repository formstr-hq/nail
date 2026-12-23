import { simpleParser, type AddressObject, type Attachment, type ParsedMail } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { bytesToMessageString } from "./protocol/bytes.js";
import {
  ATTACHMENTS_TXT_FILENAME,
  formatAttachmentLinks,
  type AttachmentShareLink,
} from "./protocol/attachment-links.js";

/**
 * Fallback for inbound mail that relays will not carry.
 *
 * A message with real attachments routinely exceeds NIP-44's 65535-byte
 * plaintext ceiling (§4), and relays reject oversized events outright.
 * Re-publishing the same bytes can never succeed, so when the first publish
 * fails the listener rebuilds the message with every attachment replaced by
 * a short `attachments_error.txt` notice and publishes that instead.
 * Blossom offload (which would keep the attachment) is a separate feature;
 * this only guarantees the mail arrives at all.
 *
 * Rebuilding via MailComposer is best-effort, not byte-identical: headers
 * that matter for identity and threading (`Message-ID`, `Date`, `References`,
 * `In-Reply-To`, `From`/`To`/`Cc`, `Subject`) are preserved explicitly, exact
 * MIME framing is not. That is acceptable only because it is the sole way to
 * get an otherwise permanently-bouncing message under the ceiling.
 *
 * PGP/MIME is deliberately excluded: its `application/octet-stream` part is
 * not an attachment but the entire encrypted message (text and real
 * attachments packed inside the ciphertext), so stripping it would leave an
 * empty shell. `stripAttachments` returns null for that shape and the
 * message keeps bouncing until the offload feature lands.
 */

export const ATTACHMENT_DROP_FILENAME = "attachments_error.txt";

export const ATTACHMENT_DROP_NOTICE =
  "This mail contained attachments which could not be delivered. Attachments are still a work in progress.";

/** Body used when the attachments were uploaded and are linked via `imeta`. */
export const ATTACHMENT_LINKED_NOTICE =
  "This mail contained attachments which are attached as links.";

const ARMOR_MARKER = "-----BEGIN PGP MESSAGE-----";

function addressText(
  value: AddressObject | AddressObject[] | undefined,
): string | undefined {
  if (!value) return undefined;
  return Array.isArray(value) ? value.map((v) => v.text).join(", ") : value.text;
}

function attachmentText(attachment: Attachment): string {
  return typeof attachment.content === "string"
    ? attachment.content
    : attachment.content.toString("utf8");
}

function topLevelContentType(
  parsed: ParsedMail,
): { value: string; params: Record<string, string> } | null {
  const raw = parsed.headers.get("content-type") as unknown;
  if (!raw) return null;
  if (typeof raw === "object" && raw !== null && "value" in raw) {
    const record = raw as { value?: unknown; params?: Record<string, unknown> };
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(record.params ?? {})) {
      params[key.toLowerCase()] = String(value).toLowerCase();
    }
    return {
      value: String(record.value ?? "").trim().toLowerCase(),
      params,
    };
  }
  if (typeof raw === "string") {
    const [value = "", ...rest] = raw.split(";");
    const params: Record<string, string> = {};
    for (const part of rest) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const paramValue = part
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, "")
        .toLowerCase();
      params[key] = paramValue;
    }
    return { value: value.trim().toLowerCase(), params };
  }
  return null;
}

/**
 * The RFC 3156 shape — see the module doc for why it must never be stripped.
 *
 * Match the structure, not merely the content: an ordinary attachment that
 * happens to be a PGP-armored file (or a plain body carrying an inline PGP
 * block) is not a multipart/encrypted message and its attachments can still be
 * offloaded or stripped normally.
 */
export function isPgpMime(parsed: ParsedMail): boolean {
  const contentType = topLevelContentType(parsed);
  if (
    contentType?.value === "multipart/encrypted" &&
    (contentType.params.protocol ?? "").startsWith("application/pgp-encrypted")
  ) {
    return true;
  }

  const hasControlPart = parsed.attachments.some((a) =>
    a.contentType.toLowerCase().startsWith("application/pgp-encrypted"),
  );
  const hasArmoredDataPart = parsed.attachments.some(
    (a) =>
      a.contentType.toLowerCase() === "application/octet-stream" &&
      attachmentText(a).includes(ARMOR_MARKER),
  );
  return hasControlPart && hasArmoredDataPart;
}

/**
 * Rebuild `raw` with its attachments replaced by a single
 * `attachments_error.txt` carrying the notice. Returns null when there is
 * nothing to strip (no attachments) or when stripping would corrupt the
 * message (PGP/MIME) — callers treat null as "no retry available".
 *
 * The return is the byte-string representation (§4), the same convention the
 * rest of the pipeline uses for `rumor.content`.
 */
export interface StripAttachmentsOptions {
  /**
   * Default true. False rebuilds without `attachments_error.txt` and without
   * the could-not-deliver notice; used after the attachments were encrypted and
   * uploaded to Blossom, where the `attachments.txt` part carries the links.
   */
  notice?: boolean;
  /** Drive share links to put in a real `attachments.txt` MIME part. */
  links?: readonly AttachmentShareLink[];
}

export async function stripAttachments(
  raw: Buffer,
  options: StripAttachmentsOptions = {},
): Promise<string | null> {
  const withNotice = options.notice ?? true;
  const links = options.links ?? [];
  const parsed = await simpleParser(raw);
  if (parsed.attachments.length === 0) return null;
  if (isPgpMime(parsed)) return null;

  // The bridge's spam verdict must survive the rebuild. Everything else is
  // reconstructible from the fields below; this header is the one piece of
  // delivery-time state that no later stage can recover.
  const rawBridgeSpam = parsed.headers.get("x-bridge-spam");
  const bridgeSpam =
    typeof rawBridgeSpam === "string"
      ? rawBridgeSpam
      : Array.isArray(rawBridgeSpam)
        ? rawBridgeSpam.join(", ")
        : undefined;

  const composer = new MailComposer({
    from: parsed.from?.text,
    to: addressText(parsed.to),
    cc: addressText(parsed.cc),
    replyTo: addressText(parsed.replyTo),
    subject: parsed.subject,
    // With a notice, it is the body too when the original was attachment-only.
    // Without one (the drive path), the links live in `attachments.txt`.
    text:
      parsed.text ??
      (parsed.html
        ? undefined
        : withNotice
          ? ATTACHMENT_DROP_NOTICE
          : ATTACHMENT_LINKED_NOTICE),
    html: parsed.html || undefined,
    ...(withNotice
      ? {
          attachments: [
            {
              filename: ATTACHMENT_DROP_FILENAME,
              content: Buffer.from(`${ATTACHMENT_DROP_NOTICE}\n`, "utf8"),
              contentType: "text/plain",
            },
          ],
        }
      : links.length > 0
        ? {
            attachments: [
              {
                filename: ATTACHMENTS_TXT_FILENAME,
                content: Buffer.from(formatAttachmentLinks(links), "utf8"),
                contentType: "text/plain",
              },
            ],
          }
        : {}),
    messageId: parsed.messageId,
    date: parsed.date,
    references: parsed.references,
    inReplyTo: parsed.inReplyTo,
    ...(bridgeSpam ? { headers: { "X-Bridge-Spam": bridgeSpam } } : {}),
  });

  const rebuilt = await composer.compile().build();
  return bytesToMessageString(new Uint8Array(rebuilt));
}
