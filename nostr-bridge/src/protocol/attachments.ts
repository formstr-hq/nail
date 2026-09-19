/**
 * NIP-92 `imeta` tags, the wire format for attachments too large to inline.
 *
 * Lives in the protocol module because both sides parse it: sender and
 * recipient(s) both read/write it, and the bridge reads it too. A second copy
 * anywhere is how the two silently drift apart.
 *
 * Two attachment shapes share this one tag, distinguished by which fields are
 * present — see `attachmentUpload.ts` for the decrypt side of this split:
 *
 *  - Drive-sdk format (current): `decryptionKey` + `blobHash` +
 *    `unencryptedFileHash` + `size` are all present, `decryptionNonce` is
 *    absent. Decrypted via `@formstr/drive-sdk`'s chunked AES-GCM
 *    (`decryptFileBytes`), which derives per-chunk nonces from the chunk
 *    index rather than carrying one on the wire, and always uses the SDK's
 *    `DEFAULT_CHUNK_SIZE` — nail never overrides it, so that constant is
 *    reconstructible on the reading side without being carried here too.
 *  - Legacy format (attachments sent before this migration): `decryptionKey`
 *    + `decryptionNonce` are present, one-shot AES-256-GCM. Kept forever so
 *    old mail already on relays stays readable — never delete this branch.
 *  - Neither key present: hosted in the clear, no decryption needed.
 */
export interface ImetaAttachment {
  url: string;
  filename: string;
  mimeType: string;
  encryptionKey: string | undefined;
  decryptionNonce: string | undefined;
  /** sha256 of the ciphertext blob as stored on the Blossom server. Present
   *  on the drive-sdk format only. */
  blobHash: string | undefined;
  /** sha256 of the plaintext file, checked after decryption. Present on the
   *  drive-sdk format only. */
  unencryptedFileHash: string | undefined;
  /** Plaintext byte length. Present on the drive-sdk format only — required
   *  by `decryptFileBytes` to know where the last (short) chunk ends. */
  size: number | undefined;
}

export function parseImetaTags(tags: string[][]): ImetaAttachment[] {
  return tags
    .filter((t) => t[0] === "imeta")
    .map((t) => {
      const fields: Record<string, string> = {};
      for (const entry of t.slice(1)) {
        const spaceIdx = entry.indexOf(" ");
        if (spaceIdx !== -1) {
          fields[entry.slice(0, spaceIdx)] = entry.slice(spaceIdx + 1);
        }
      }
      const size = fields["size"] !== undefined ? Number(fields["size"]) : undefined;
      return {
        url: fields["url"] ?? "",
        filename: fields["filename"] ?? "attachment",
        mimeType: fields["m"] ?? "application/octet-stream",
        encryptionKey: fields["decryption-key"],
        decryptionNonce: fields["decryption-nonce"],
        blobHash: fields["x"],
        unencryptedFileHash: fields["ox"],
        size: size !== undefined && Number.isFinite(size) ? size : undefined,
      };
    })
    .filter((a) => a.url !== "");
}

/** The inverse of `parseImetaTags` for one attachment — builds the `imeta`
 *  tag a sender writes onto a rumor. Kept next to the parser so the two
 *  shapes can never drift apart. Only ever emits the drive-sdk format (the
 *  legacy format is read-only, for mail already on relays). */
export function buildImetaTag(attachment: {
  url: string;
  filename: string;
  mimeType: string;
  blobHash: string;
  unencryptedFileHash: string;
  size: number;
  encryptionKey: string;
}): string[] {
  return [
    "imeta",
    `url ${attachment.url}`,
    `m ${attachment.mimeType}`,
    `filename ${attachment.filename}`,
    `x ${attachment.blobHash}`,
    `ox ${attachment.unencryptedFileHash}`,
    `size ${attachment.size}`,
    `decryption-key ${attachment.encryptionKey}`,
  ];
}
