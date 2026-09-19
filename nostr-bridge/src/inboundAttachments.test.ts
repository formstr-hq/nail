import { describe, it, expect, vi, beforeEach } from "vitest";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser } from "mailparser";
import { parseImetaTags } from "./protocol/attachments.js";
import { bytesToMessageString } from "./protocol/bytes.js";
import type { UploadAttachmentResult } from "./protocol/attachmentUpload.js";

const uploadAttachment = vi.fn<(...a: unknown[]) => Promise<UploadAttachmentResult>>();
vi.mock("./protocol/attachmentUpload.js", () => ({
  uploadAttachment: (...a: unknown[]) => uploadAttachment(...a),
}));

import { offloadLargeAttachments } from "./inboundAttachments.js";

async function buildRaw(opts: {
  text?: string;
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
}): Promise<string> {
  const composer = new MailComposer({
    from: "alice@example.org",
    to: "bob@mailstr.app",
    subject: "hi",
    text: opts.text ?? "hello",
    messageId: "<fixed-id@example.org>",
    date: new Date("2026-01-01T00:00:00Z"),
    attachments: opts.attachments,
  });
  const built: Buffer = await new Promise((resolve, reject) => {
    composer.compile().build((err: Error | null, message: Buffer) => {
      if (err) reject(err);
      else resolve(message);
    });
  });
  return bytesToMessageString(new Uint8Array(built));
}

function ok(overrides: Partial<Extract<UploadAttachmentResult, { ok: true }>> = {}): UploadAttachmentResult {
  return {
    ok: true,
    imetaTag: ["imeta", "url https://blossom.example/hash", "decryption-key " + "b".repeat(64)],
    imeta: {
      url: "https://blossom.example/hash",
      filename: "big.bin",
      mimeType: "application/octet-stream",
      encryptionKey: "b".repeat(64),
      decryptionNonce: undefined,
      blobHash: "c".repeat(64),
      unencryptedFileHash: "d".repeat(64),
      size: 100_000,
    },
    server: "https://blossom.example",
    ephemeralSecretKey: new Uint8Array(32).fill(7),
    ...overrides,
  };
}

beforeEach(() => {
  uploadAttachment.mockReset();
});

describe("offloadLargeAttachments", () => {
  it("is a no-op when the message already fits", async () => {
    const raw = await buildRaw({ text: "hello" });
    const result = await offloadLargeAttachments(raw, ["https://blossom.example"]);
    expect(result).toEqual({ raw, imetaTags: [] });
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it("uploads a large attachment and rebuilds the message without it, preserving identity headers", async () => {
    uploadAttachment.mockResolvedValue(ok());
    const bigAttachment = Buffer.alloc(70_000, 1);
    const raw = await buildRaw({
      attachments: [{ filename: "big.bin", content: bigAttachment, contentType: "application/octet-stream" }],
    });
    expect(raw.length).toBeGreaterThan(65535); // sanity: this fixture actually needs offload

    const result = await offloadLargeAttachments(raw, ["https://blossom.example"]);
    expect(result.imetaTags).toHaveLength(1);
    expect(parseImetaTags(result.imetaTags)[0].url).toBe("https://blossom.example/hash");

    const rebuilt = await simpleParser(Buffer.from(result.raw, "binary"));
    expect(rebuilt.messageId).toBe("<fixed-id@example.org>");
    expect(rebuilt.subject).toBe("hi");
    expect(rebuilt.attachments).toHaveLength(0); // the big one is gone, replaced by the imeta tag
    expect(uploadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ filename: "big.bin", servers: ["https://blossom.example"] }),
    );
  });

  it("keeps a small attachment inline while offloading a large one in the same message", async () => {
    uploadAttachment.mockResolvedValue(ok());
    const small = Buffer.from("small file contents");
    const big = Buffer.alloc(70_000, 2);
    const raw = await buildRaw({
      attachments: [
        { filename: "small.txt", content: small, contentType: "text/plain" },
        { filename: "big.bin", content: big, contentType: "application/octet-stream" },
      ],
    });

    const result = await offloadLargeAttachments(raw, ["https://blossom.example"]);
    const rebuilt = await simpleParser(Buffer.from(result.raw, "binary"));
    expect(rebuilt.attachments).toHaveLength(1);
    expect(rebuilt.attachments[0].filename).toBe("small.txt");
    expect(result.imetaTags).toHaveLength(1);
  });

  it("falls back to an inline .txt with the failure reason when every server rejects", async () => {
    uploadAttachment.mockResolvedValue({
      ok: false,
      failures: [{ server: "https://blossom.example", error: "quota exceeded" }],
    });
    const big = Buffer.alloc(70_000, 3);
    const raw = await buildRaw({
      attachments: [{ filename: "big.bin", content: big, contentType: "application/octet-stream" }],
    });

    const result = await offloadLargeAttachments(raw, ["https://blossom.example"]);
    expect(result.imetaTags).toEqual([]);
    const rebuilt = await simpleParser(Buffer.from(result.raw, "binary"));
    expect(rebuilt.attachments).toHaveLength(1);
    expect(rebuilt.attachments[0].filename).toBe("big.bin.error.txt");
    expect(rebuilt.attachments[0].content.toString("utf8")).toContain("quota exceeded");
  });

  it("returns the raw message unchanged when oversized with no attachments to strip", async () => {
    const raw = await buildRaw({ text: "x".repeat(70_000) });
    const result = await offloadLargeAttachments(raw, ["https://blossom.example"]);
    expect(result).toEqual({ raw, imetaTags: [] });
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  // The regression this guards against: a real external PGP/MIME sender's
  // `application/octet-stream` "attachment" IS the encrypted message (text
  // and any real attachments packed inside the ciphertext) — not a
  // strippable extra. Before this guard, an oversized one would have been
  // uploaded to Blossom and stripped out by the generic loop, leaving a
  // rebuilt message with an empty body and no way to recover it (the bridge
  // has no PGP key to know an imeta tag would even be needed here).
  it("never splits an oversized PGP/MIME ciphertext part — no-ops instead of corrupting it", async () => {
    const armoredBody =
      "-----BEGIN PGP MESSAGE-----\n" + "a".repeat(70_000) + "\n-----END PGP MESSAGE-----";
    const raw = await buildRaw({
      attachments: [
        { filename: "", content: Buffer.from("Version: 1"), contentType: "application/pgp-encrypted" },
        { filename: "encrypted.asc", content: Buffer.from(armoredBody), contentType: "application/octet-stream" },
      ],
    });
    expect(bytesToMessageString(new TextEncoder().encode(raw)).length).toBeGreaterThan(65535);

    const result = await offloadLargeAttachments(raw, ["https://blossom.example"]);
    expect(result).toEqual({ raw, imetaTags: [] });
    expect(uploadAttachment).not.toHaveBeenCalled();

    // And the ciphertext really did survive intact — the whole point.
    const reparsed = await simpleParser(Buffer.from(result.raw, "binary"));
    const dataPart = reparsed.attachments.find((a) => a.contentType === "application/octet-stream");
    expect(dataPart?.content.toString("utf8")).toContain(armoredBody);
  });
});
