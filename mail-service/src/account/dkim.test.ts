import { describe, expect, it } from "vitest";
// Copied from formstr-backend src/services/dkim.test.ts.
import { generateDkimKeyPair, dkimTxtValue, base64Body } from "./dkim.js";

/**
 * The keypair itself is the only part of dkim.ts that can be tested without a
 * Redis instance. What matters here is that the material is in the *format*
 * mailcow/rspamd expects — a wrong encoding produces a key that stores fine
 * and then silently fails to sign, which is the worst kind of bug.
 */
describe("generateDkimKeyPair", () => {
  it("produces a 2048-bit RSA key", () => {
    const { publicKeyB64 } = generateDkimKeyPair();
    // An RSA-2048 SPKI key is ~294 bytes -> ~392 base64 chars.
    expect(publicKeyB64.length).toBeGreaterThan(380);
    expect(publicKeyB64.length).toBeLessThan(400);
  });

  it("strips PEM armour, leaving only base64", () => {
    const { publicKeyB64 } = generateDkimKeyPair();
    expect(publicKeyB64).not.toContain("BEGIN");
    expect(publicKeyB64).not.toContain("END");
    expect(publicKeyB64).not.toContain("\n");
    expect(publicKeyB64).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it("builds the DNS value mailcow expects", () => {
    const { dnsTxtValue, publicKeyB64 } = generateDkimKeyPair();
    expect(dnsTxtValue).toBe(`v=DKIM1; k=rsa; p=${publicKeyB64}`);
  });

  it("returns a PKCS#8 private key for Redis", () => {
    const { privateKeyPem } = generateDkimKeyPair();
    // mailcow stores this exact shape — its own UI writes "BEGIN PRIVATE KEY".
    expect(privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
    expect(privateKeyPem).toContain("-----END PRIVATE KEY-----");
  });

  it("uses the requested selector", () => {
    expect(generateDkimKeyPair("sel1").selector).toBe("sel1");
  });

  it("generates a distinct key every call", () => {
    expect(generateDkimKeyPair().publicKeyB64).not.toBe(
      generateDkimKeyPair().publicKeyB64,
    );
  });
});

describe("base64Body", () => {
  it("removes any PEM wrapper and whitespace", () => {
    const pem = "-----BEGIN PUBLIC KEY-----\nQUJD\nREVG\n-----END PUBLIC KEY-----\n";
    expect(base64Body(pem)).toBe("QUJDREVG");
  });
});

describe("dkimTxtValue", () => {
  it("prefixes the required DKIM tags", () => {
    expect(dkimTxtValue("ABC")).toBe("v=DKIM1; k=rsa; p=ABC");
  });
});
