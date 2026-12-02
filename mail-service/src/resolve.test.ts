import { describe, expect, it } from "vitest";
import { parseAddress, single, wellKnownNames } from "./resolve.js";

const A = "a".repeat(64);
const ADMIN = "f".repeat(64);

describe("parseAddress", () => {
  it("splits at the first @ and lowercases both parts", () => {
    expect(parseAddress("Bob@Acme.TEST")).toEqual({ localPart: "bob", domain: "acme.test" });
    expect(parseAddress("a@b@c")).toEqual({ localPart: "a", domain: "b@c" });
  });

  it("returns null without an @", () => {
    expect(parseAddress("bob")).toBeNull();
  });
});

describe("wellKnownNames", () => {
  it("answers under the name exactly as asked", () => {
    expect(wellKnownNames("Carol", A, ADMIN)).toEqual({ Carol: A });
  });

  it("answers an unclaimed reserved name with the operator key", () => {
    expect(wellKnownNames("support", null, ADMIN)).toEqual({ support: ADMIN });
  });

  it("never overrides a reserved name someone holds", () => {
    expect(wellKnownNames("info", A, ADMIN)).toEqual({ info: A });
  });

  it("answers nothing for an unknown name, or a reserved one with no operator key", () => {
    expect(wellKnownNames("nobody", null, ADMIN)).toEqual({});
    expect(wellKnownNames("support", null, "")).toEqual({});
  });
});

describe("single", () => {
  it("accepts one string and rejects a repeated parameter", () => {
    expect(single("a")).toBe("a");
    expect(single(["a", "b"])).toBeUndefined();
    expect(single(undefined)).toBeUndefined();
  });
});
