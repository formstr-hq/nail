import { describe, it, expect, vi, afterEach } from "vitest";
import { createCipheriv, randomBytes } from "node:crypto";
import { encryptFile } from "@formstr/drive-sdk";
import { uploadAttachment, decryptAttachmentBlob } from "./attachmentUpload.js";
import type { ImetaAttachment } from "./attachments.js";

afterEach(() => vi.unstubAllGlobals());

describe("uploadAttachment", () => {
  it("fails immediately with no servers configured, no network call made", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const result = await uploadAttachment({
      bytes: new Uint8Array([1, 2, 3]),
      filename: "a.bin",
      mimeType: "application/octet-stream",
      servers: [],
    });

    expect(result.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("tries the next server after the first fails, and returns a decryptable imeta tag", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.startsWith("https://bad.example")) {
          return new Response("nope", { status: 500 });
        }
        return new Response(null, { status: 200 });
      }),
    );

    const plaintext = new TextEncoder().encode("hello attachment");
    const result = await uploadAttachment({
      bytes: plaintext,
      filename: "note.txt",
      mimeType: "text/plain",
      servers: ["https://bad.example", "https://good.example/"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(calls[0]).toBe("https://bad.example/upload");
    expect(calls[1]).toBe("https://good.example/upload");
    expect(result.imeta.url).toMatch(/^https:\/\/good\.example\/[0-9a-f]{64}$/);
    expect(result.imeta.filename).toBe("note.txt");
    expect(result.imeta.mimeType).toBe("text/plain");
    expect(result.imeta.decryptionNonce).toBeUndefined();
    expect(result.imeta.blobHash).toBeDefined();
    expect(result.imeta.unencryptedFileHash).toBeDefined();
    expect(result.imeta.size).toBe(plaintext.byteLength);
    expect(result.imetaTag[0]).toBe("imeta");
    expect(result.imetaTag.some((f) => f.startsWith("decryption-key "))).toBe(true);
    expect(result.imetaTag.some((f) => f.startsWith("decryption-nonce "))).toBe(false);
    expect(result.server).toBe("https://good.example/");
    expect(result.ephemeralSecretKey).toBeInstanceOf(Uint8Array);
    expect(result.ephemeralSecretKey).toHaveLength(32);
  });

  it("collects every server's error when all reject", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server on fire", { status: 500 })),
    );

    const result = await uploadAttachment({
      bytes: new Uint8Array([1]),
      filename: "a.bin",
      mimeType: "application/octet-stream",
      servers: ["https://one.example", "https://two.example"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.failures).toHaveLength(2);
    expect(result.failures.map((f) => f.server)).toEqual(["https://one.example", "https://two.example"]);
  });
});

describe("decryptAttachmentBlob", () => {
  it("round-trips the drive-sdk format", async () => {
    const plaintext = new TextEncoder().encode("some file contents, longer than one chunk boundary maybe not");
    const encrypted = await encryptFile(plaintext);

    const imeta: ImetaAttachment = {
      url: "https://blossom.example/blob",
      filename: "f.txt",
      mimeType: "text/plain",
      encryptionKey: encrypted.encryptionKey,
      decryptionNonce: undefined,
      blobHash: encrypted.blobHash,
      unencryptedFileHash: encrypted.unencryptedFileHash,
      size: encrypted.size,
    };

    const out = await decryptAttachmentBlob(encrypted.bytes, imeta);
    expect(new TextDecoder().decode(out)).toBe(new TextDecoder().decode(plaintext));
  });

  it("round-trips the legacy one-shot-GCM format", async () => {
    const plaintext = Buffer.from("legacy payload", "utf8");
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

    const imeta: ImetaAttachment = {
      url: "https://blossom.example/legacy",
      filename: "f.txt",
      mimeType: "text/plain",
      encryptionKey: key.toString("hex"),
      decryptionNonce: iv.toString("hex"),
      blobHash: undefined,
      unencryptedFileHash: undefined,
      size: undefined,
    };

    const out = await decryptAttachmentBlob(new Uint8Array(ciphertext), imeta);
    expect(Buffer.from(out).toString("utf8")).toBe("legacy payload");
  });

  it("returns the blob unchanged when hosted in the clear", async () => {
    const blob = new Uint8Array([9, 8, 7]);
    const imeta: ImetaAttachment = {
      url: "https://blossom.example/plain",
      filename: "f.bin",
      mimeType: "application/octet-stream",
      encryptionKey: undefined,
      decryptionNonce: undefined,
      blobHash: undefined,
      unencryptedFileHash: undefined,
      size: undefined,
    };
    expect(await decryptAttachmentBlob(blob, imeta)).toBe(blob);
  });

  it("throws when the drive-sdk fields are incomplete", async () => {
    const imeta: ImetaAttachment = {
      url: "https://blossom.example/broken",
      filename: "f.bin",
      mimeType: "application/octet-stream",
      encryptionKey: "a".repeat(64),
      decryptionNonce: undefined,
      blobHash: undefined,
      unencryptedFileHash: undefined,
      size: undefined,
    };
    await expect(decryptAttachmentBlob(new Uint8Array([1, 2, 3]), imeta)).rejects.toThrow(
      /missing the fields/,
    );
  });
});
