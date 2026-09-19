/**
 * Detects an RFC 3156 PGP/MIME `multipart/encrypted` shape among a message's
 * parsed MIME parts: a fixed `application/pgp-encrypted` control part (the
 * literal "Version: 1") paired with an `application/octet-stream` data part
 * holding the ACTUAL message — Proton in particular sends the ciphertext
 * this way, as ASCII-armored text inside the octet-stream part rather than
 * raw binary packets.
 *
 * Lives in `protocol/` (not duplicated client- and bridge-side) because both
 * consumers need the exact same detection: the client's `receive.ts` lifts
 * the armor into `email.body` at decode time, and the bridge's
 * `inboundAttachments.ts` needs it to recognize that the octet-stream part
 * IS the message — not a strippable, generically-offloadable attachment —
 * before it ever considers offloading anything (see that module's doc
 * comment for what goes wrong if it doesn't).
 *
 * Operates on a minimal common shape rather than either side's actual parser
 * output (postal-mime vs mailparser use different `Attachment` types) —
 * each caller normalizes to this before calling.
 */
export interface MimePart {
  mimeType: string;
  content: Uint8Array;
}

export interface PgpMimeMatch {
  armored: string;
  /** Index into the input array of the part that held the armor — callers
   *  exclude exactly this part from whatever attachment list they build,
   *  since other octet-stream parts a message happens to carry must not be
   *  swallowed. */
  dataPartIndex: number;
}

export function detectPgpMimeArmor(parts: MimePart[]): PgpMimeMatch | null {
  if (!parts.some((p) => p.mimeType === "application/pgp-encrypted")) return null;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.mimeType !== "application/octet-stream") continue;
    const text = new TextDecoder().decode(part.content);
    if (text.includes("-----BEGIN PGP MESSAGE-----")) {
      return { armored: text, dataPartIndex: i };
    }
  }
  return null;
}
