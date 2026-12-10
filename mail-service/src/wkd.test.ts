import { describe, expect, it } from "vitest";
// Known-answer tests copied from formstr-backend src/utils/wkd.test.ts.
import { zbase32, zbase32Decode, wkdHash } from "./wkd.js";

/**
 * Known-answer tests. The zbase32 alphabet, bit order, and LSB zero-padding
 * of the final partial group are spec-frozen (WKD clients and other
 * implementations compute the same hash client-side — a silent change here
 * would break key discovery). Vectors were generated with an independent
 * python3 implementation of the Zimmermann z-base-32 spec before being
 * frozen here.
 */

const enc = (s: string) => zbase32(new TextEncoder().encode(s));

describe("zbase32", () => {
  it("matches the canonical vector for 'hello'", () => {
    expect(enc("hello")).toBe("pb1sa5dx");
  });

  it("is case-sensitive on input bytes (raw bytes, not addresses)", () => {
    expect(enc("Hello")).not.toBe(enc("hello"));
  });

  it("handles the empty input and partial final groups (LSB zero-padding)", () => {
    expect(zbase32(new Uint8Array(0))).toBe("");
    // 0xff = 11111111 → '11111'='9', final 3 bits 111 zero-padded to 11100=28='h'
    expect(zbase32(new Uint8Array([0xff]))).toBe("9h");
    expect(enc("f")).toHaveLength(2);   //  8 bits → ⌈8/5⌉
    expect(enc("fo")).toHaveLength(4);  // 16 bits → ⌈16/5⌉
    expect(enc("foo")).toHaveLength(5); // 24 bits → ⌈24/5⌉
    expect(zbase32(new Uint8Array([0, 0, 0, 0]))).toBe("yyyyyyy");
    expect(zbase32(new Uint8Array([0, 0, 0, 23]))).toBe("yyyyyfa");
  });

  it("round-trips through zbase32Decode", () => {
    const vectors = ["", "a", "ab", "abc", "abcd", "abcde", "✓ ünïcode"];
    for (const v of vectors) {
      expect(new TextDecoder().decode(zbase32Decode(enc(v)))).toBe(v);
    }
  });

  it("only emits the zbase32 alphabet", () => {
    const { randomBytes } = require("node:crypto");
    for (let i = 0; i < 50; i++) {
      expect(zbase32(randomBytes(11))).toMatch(
        /^[ybndrfg8ejkmcpqxot1uwisza345h769]*$/,
      );
    }
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => zbase32Decode("pb1sa5dx0")).toThrow(/invalid zbase32/); // no 0 in alphabet
    expect(zbase32Decode("pb1sa5dx")).toEqual(new TextEncoder().encode("hello"));
  });
});

describe("wkdHash", () => {
  it("is zbase32(sha1(lowercased local-part)) — cross-checked vs python3", () => {
    expect(wkdHash("alice")).toBe("kei1q4tipxxu1yj79k9kfukdhfy631xe");
    expect(wkdHash("a")).toBe("o556ep94wsu93ak7dzqmu4zk7e5zc37a");
  });

  it("is case-insensitive in the local-part (WKD lowercases it)", () => {
    expect(wkdHash("Alice")).toBe(wkdHash("alice"));
    expect(wkdHash("ALICE")).toBe(wkdHash("alice"));
  });

  it("is always a 32-char string (sha1 = 160 bits → ceil/5 = 32)", () => {
    expect(wkdHash("anything")).toMatch(
      /^[ybndrfg8ejkmcpqxot1uwisza345h769]{32}$/,
    );
  });
});