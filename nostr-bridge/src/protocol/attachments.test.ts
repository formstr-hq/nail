import { describe, it, expect } from "vitest";
import { parseImetaTags, buildImetaTag } from "./attachments.js";

describe("buildImetaTag / parseImetaTags", () => {
  it("round-trips the drive-sdk format", () => {
    const tag = buildImetaTag({
      url: "https://blossom.example/abc123",
      filename: "invoice.pdf",
      mimeType: "application/pdf",
      blobHash: "a".repeat(64),
      unencryptedFileHash: "b".repeat(64),
      size: 12345,
      encryptionKey: "c".repeat(64),
    });

    const [parsed] = parseImetaTags([tag]);
    expect(parsed).toEqual({
      url: "https://blossom.example/abc123",
      filename: "invoice.pdf",
      mimeType: "application/pdf",
      encryptionKey: "c".repeat(64),
      decryptionNonce: undefined,
      blobHash: "a".repeat(64),
      unencryptedFileHash: "b".repeat(64),
      size: 12345,
    });
  });

  it("still parses the legacy one-shot-GCM format (decryption-nonce, no x/ox/size)", () => {
    const legacyTag = [
      "imeta",
      "url https://blossom.example/legacy",
      "m image/png",
      "filename photo.png",
      "decryption-key " + "d".repeat(64),
      "decryption-nonce " + "e".repeat(24),
    ];

    const [parsed] = parseImetaTags([legacyTag]);
    expect(parsed.encryptionKey).toBe("d".repeat(64));
    expect(parsed.decryptionNonce).toBe("e".repeat(24));
    expect(parsed.blobHash).toBeUndefined();
    expect(parsed.unencryptedFileHash).toBeUndefined();
    expect(parsed.size).toBeUndefined();
  });

  it("parses a hosted-in-the-clear attachment with no decryption fields", () => {
    const tag = ["imeta", "url https://blossom.example/plain", "m text/plain"];
    const [parsed] = parseImetaTags([tag]);
    expect(parsed.encryptionKey).toBeUndefined();
    expect(parsed.decryptionNonce).toBeUndefined();
    expect(parsed.filename).toBe("attachment");
  });

  it("ignores non-imeta tags and drops an imeta tag with no url", () => {
    const parsed = parseImetaTags([
      ["p", "somepubkey"],
      ["imeta", "m image/png"],
    ]);
    expect(parsed).toEqual([]);
  });

  it("ignores a malformed size rather than throwing", () => {
    const tag = ["imeta", "url https://blossom.example/x", "size not-a-number"];
    const [parsed] = parseImetaTags([tag]);
    expect(parsed.size).toBeUndefined();
  });
});
