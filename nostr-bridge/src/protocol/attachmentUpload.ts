/**
 * Uploading and decrypting mail attachments hosted on Blossom.
 *
 * Runs identically in the bridge (Node) and the client (browser) — same
 * reason `mail.ts` lives in this module: both sides need the exact same
 * behavior, so there is exactly one implementation. `@formstr/drive-sdk`
 * only touches `crypto.subtle`/`Uint8Array`/`fetch`, all available as
 * globals in both runtimes (Node >= 20), so no Node built-ins leak in here.
 *
 * Upload identity: a **fresh, throwaway keypair per attachment**, used only
 * to sign the BUD-01 upload authorization, then discarded. This gives up
 * delete/list capability on the blob after send — deliberate, since mail
 * attachments are never managed post-send. See
 * `docs/attachment-blossom-auth-research.md` for the fuller analysis of why
 * a durable per-user upload identity (its "Option A"/"Option B") isn't
 * needed here.
 */
import { generateSecretKey, finalizeEvent } from "nostr-tools/pure";
import { getPublicKey } from "nostr-tools/pure";
import type { Event, EventTemplate } from "nostr-tools";
import {
  createFetchBlossomTransport,
  decryptFileBytes,
  encryptFile,
  uploadEncryptedFile,
  DEFAULT_CHUNK_SIZE,
} from "@formstr/drive-sdk";
import type { File as DriveFile, FileSigner } from "@formstr/drive-sdk";
import { buildImetaTag, type ImetaAttachment } from "./attachments.js";

/** A `FileSigner` backed by one throwaway secret key, generated fresh per
 *  attachment — see the module doc for why. */
function ephemeralSigner(secretKey: Uint8Array): FileSigner {
  return {
    async getPublicKey() {
      return getPublicKey(secretKey);
    },
    async signEvent(template: EventTemplate): Promise<Event> {
      return finalizeEvent(template, secretKey);
    },
  };
}

export interface UploadAttachmentInput {
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  /** Servers to try, in preference order. First success wins. */
  servers: readonly string[];
}

export interface UploadAttachmentFailure {
  server: string;
  error: string;
}

export type UploadAttachmentResult =
  | {
      ok: true;
      imetaTag: string[];
      imeta: ImetaAttachment;
      /** The server the blob actually landed on (first success — see the
       *  loop below), for callers that need it verbatim (e.g. the `File`
       *  object a legacy-recipient share link is built from). */
      server: string;
      /**
       * The same throwaway keypair used to sign the BUD-01 upload
       * authorization, handed back so a caller building a share link for
       * legacy recipients can sign that small metadata event with it too,
       * instead of minting a second one — see the plan's "Ephemeral upload
       * identity" section. Still just as discardable as before; returning
       * it doesn't change the no-persistence tradeoff.
       */
      ephemeralSecretKey: Uint8Array;
    }
  | { ok: false; failures: UploadAttachmentFailure[] };

function trimServer(server: string): string {
  return server.replace(/\/+$/, "");
}

/**
 * Encrypts once, then tries each server in order until one accepts the
 * upload. Unlike `uploadEncryptedFile`'s own multi-server loop (which
 * uploads to every server and only stops at the first failure — meant for
 * "back this file up everywhere"), attachments here only need to land
 * somewhere, so failures aren't fatal until every server has been tried.
 */
export async function uploadAttachment(
  input: UploadAttachmentInput,
): Promise<UploadAttachmentResult> {
  if (input.servers.length === 0) {
    return {
      ok: false,
      failures: [{ server: "(none configured)", error: "No Blossom servers are configured" }],
    };
  }

  const encrypted = await encryptFile(input.bytes);
  const secretKey = generateSecretKey();
  const signer = ephemeralSigner(secretKey);
  const transport = createFetchBlossomTransport();

  const failures: UploadAttachmentFailure[] = [];
  for (const server of input.servers) {
    try {
      await uploadEncryptedFile(encrypted, { signer, transport, servers: [server] });
      const url = `${trimServer(server)}/${encrypted.blobHash}`;
      const imeta: ImetaAttachment = {
        url,
        filename: input.filename,
        mimeType: input.mimeType,
        encryptionKey: encrypted.encryptionKey,
        decryptionNonce: undefined,
        blobHash: encrypted.blobHash,
        unencryptedFileHash: encrypted.unencryptedFileHash,
        size: encrypted.size,
      };
      const imetaTag = buildImetaTag({
        url,
        filename: input.filename,
        mimeType: input.mimeType,
        blobHash: encrypted.blobHash,
        unencryptedFileHash: encrypted.unencryptedFileHash,
        size: encrypted.size,
        encryptionKey: encrypted.encryptionKey,
      });
      return { ok: true, imetaTag, imeta, server, ephemeralSecretKey: secretKey };
    } catch (e) {
      failures.push({ server, error: e instanceof Error ? e.message : String(e) });
    }
  }

  return { ok: false, failures };
}

const LEGACY_KEY_BYTES = 32;
const LEGACY_IV_BYTES = 12;
/** AES-GCM cannot be authenticated with fewer bytes than its tag. */
const LEGACY_MIN_BLOB_BYTES = 16;

function hexToBytes(hex: string, expected: number, label: string): Uint8Array {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length !== expected * 2) {
    throw new Error(`Attachment ${label} is malformed`);
  }
  const out = new Uint8Array(expected);
  for (let i = 0; i < expected; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * The pre-drive-sdk format: one-shot AES-256-GCM, a 32-byte key, a 12-byte
 * IV, the 16-byte auth tag appended to the ciphertext. Kept forever so
 * attachments sent before this migration stay readable — never delete this.
 */
async function decryptLegacyBlob(
  blob: Uint8Array,
  keyHex: string,
  nonceHex: string,
): Promise<Uint8Array> {
  if (blob.byteLength < LEGACY_MIN_BLOB_BYTES) {
    throw new Error("Attachment is too short to be authentic");
  }
  const rawKey = hexToBytes(keyHex, LEGACY_KEY_BYTES, "key");
  const iv = hexToBytes(nonceHex, LEGACY_IV_BYTES, "nonce");

  const key = await crypto.subtle.importKey("raw", rawKey as BufferSource, "AES-GCM", false, [
    "decrypt",
  ]);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      blob as BufferSource,
    );
    return new Uint8Array(plain);
  } catch {
    // GCM authentication failed: the blob was altered, truncated, or the key
    // does not belong to it. Never fall back to returning the raw bytes.
    throw new Error("Attachment failed its integrity check and was not opened");
  }
}

/**
 * Decrypts an already-fetched blob given its `imeta` metadata. Pure —
 * callers own fetching (and any URL/host validation they need around it).
 * Format-detected per the `ImetaAttachment` doc comment: drive-sdk shape
 * (blobHash + unencryptedFileHash + size, no nonce) vs legacy shape
 * (nonce, no blobHash/size).
 */
export async function decryptAttachmentBlob(
  blob: Uint8Array,
  imeta: ImetaAttachment,
): Promise<Uint8Array> {
  if (!imeta.encryptionKey) return blob;

  if (imeta.decryptionNonce !== undefined) {
    return decryptLegacyBlob(blob, imeta.encryptionKey, imeta.decryptionNonce);
  }

  if (!imeta.blobHash || !imeta.unencryptedFileHash || imeta.size === undefined) {
    throw new Error("Attachment is missing the fields needed to decrypt it");
  }

  // decryptFileBytes validates a full NIP-FS `File` shape (assertFile), even
  // though only a subset of it participates in the actual decryption math.
  // The rest are placeholders — `imeta` never carried them, and they aren't
  // meaningful for a one-off mail attachment that has no real drive Folder.
  const file: DriveFile = {
    name: imeta.filename,
    type: imeta.mimeType,
    parent: "",
    uploadedAt: 0,
    servers: [imeta.url],
    encryptionKey: imeta.encryptionKey,
    encryptionAlgorithm: "aes-gcm",
    blobHash: imeta.blobHash,
    unencryptedFileHash: imeta.unencryptedFileHash,
    size: imeta.size,
    chunkSize: DEFAULT_CHUNK_SIZE,
  };
  return decryptFileBytes(blob, file);
}
