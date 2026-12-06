// Copied verbatim from formstr-backend src/utils/wkd.ts (do not "simplify" the
// zbase32 padding: see the note below and the known-answer tests there).
import { createHash } from "node:crypto";

// The only change from the backend copy: SHA-1 from node:crypto instead of
// @noble/hashes (same bytes; the known-answer tests in wkd.test.ts prove it).
const sha1 = (data: Uint8Array): Uint8Array => createHash("sha1").update(data).digest();

/**
 * WKD (Web Key Directory) local-part hashing, per the WKD draft.
 *
 * The lookup key for `local-part@domain` is zbase32(sha1(lowercased
 * local-part)). Both the publish path (compute + store) and the serve path
 * (find by hash) go through here so the two never disagree.
 */

const ZBASE32 = "ybndrfg8ejkmcpqxot1uwisza345h769";

const ZBASE32_REVERSE: Record<string, number> = {};
for (let i = 0; i < ZBASE32.length; i++) {
  ZBASE32_REVERSE[ZBASE32[i]] = i;
}

/** zbase32-encode bytes, the encoding WKD specifies for the hash. */
export function zbase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ZBASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ZBASE32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * zbase32-decode. Lenient about the last symbol's unused trailing bits
 * (readers must not validate them, per common base32 practice), but strict
 * about the alphabet.
 */
export function zbase32Decode(str: string): Uint8Array {
  const out = new Uint8Array(Math.floor((str.length * 5) / 8));
  let bits = 0;
  let value = 0;
  let pos = 0;
  for (const ch of str) {
    const idx = ZBASE32_REVERSE[ch];
    if (idx === undefined) throw new Error(`invalid zbase32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out[pos++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return out;
}

/** The WKD hash of a local-part: zbase32(sha1(lowercased local-part)). */
export function wkdHash(localPart: string): string {
  return zbase32(sha1(new TextEncoder().encode(localPart.toLowerCase())));
}
