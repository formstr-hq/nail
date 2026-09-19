import { describe, it, expect } from "vitest";
import { detectPgpMimeArmor } from "./pgpMime.js";

const enc = (s: string) => new TextEncoder().encode(s);

describe("detectPgpMimeArmor", () => {
  it("finds the armored data part paired with the control part", () => {
    const parts = [
      { mimeType: "application/pgp-encrypted", content: enc("Version: 1") },
      {
        mimeType: "application/octet-stream",
        content: enc("-----BEGIN PGP MESSAGE-----\nabc\n-----END PGP MESSAGE-----"),
      },
    ];
    const match = detectPgpMimeArmor(parts);
    expect(match).not.toBeNull();
    expect(match!.armored).toContain("BEGIN PGP MESSAGE");
    expect(match!.dataPartIndex).toBe(1);
  });

  it("returns null without a pgp-encrypted control part", () => {
    const parts = [
      {
        mimeType: "application/octet-stream",
        content: enc("-----BEGIN PGP MESSAGE-----\nabc\n-----END PGP MESSAGE-----"),
      },
    ];
    expect(detectPgpMimeArmor(parts)).toBeNull();
  });

  it("returns null when the octet-stream part isn't armored text", () => {
    const parts = [
      { mimeType: "application/pgp-encrypted", content: enc("Version: 1") },
      { mimeType: "application/octet-stream", content: new Uint8Array([1, 2, 3]) },
    ];
    expect(detectPgpMimeArmor(parts)).toBeNull();
  });

  it("does not match an unrelated octet-stream attachment the message also carries", () => {
    const parts = [
      { mimeType: "application/pgp-encrypted", content: enc("Version: 1") },
      { mimeType: "application/octet-stream", content: enc("just some binary data") },
      {
        mimeType: "application/octet-stream",
        content: enc("-----BEGIN PGP MESSAGE-----\nabc\n-----END PGP MESSAGE-----"),
      },
    ];
    const match = detectPgpMimeArmor(parts);
    expect(match!.dataPartIndex).toBe(2);
  });
});
