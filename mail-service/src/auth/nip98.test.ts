import { createHash } from "node:crypto";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import { NIP98_KIND, verifyNip98, type Nip98Request } from "./nip98.js";

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const NOW = 1_800_000_000;
const URL_ = "https://mail.internal/api/domains/mine?x=1";

function header(over: { kind?: number; created_at?: number; u?: string; method?: string; payload?: string } = {}) {
  const tags = [
    ["u", over.u ?? URL_],
    ["method", over.method ?? "GET"],
    ...(over.payload ? [["payload", over.payload]] : []),
  ];
  const event = finalizeEvent(
    { kind: over.kind ?? NIP98_KIND, created_at: over.created_at ?? NOW, tags, content: "" },
    sk,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
}

function req(over: Partial<Nip98Request> = {}): Nip98Request {
  return { authorization: header(), method: "GET", url: URL_, body: {}, authHosts: [], now: NOW, ...over };
}

describe("verifyNip98", () => {
  it("accepts a valid event and returns its pubkey", () => {
    expect(verifyNip98(req())).toEqual({ ok: true, pubkey: pk });
  });

  it("rejects a missing or non-Nostr header", () => {
    expect(verifyNip98(req({ authorization: undefined }))).toEqual({ ok: false, error: "Missing or invalid Authorization header" });
    expect(verifyNip98(req({ authorization: "Bearer x" }))).toEqual({ ok: false, error: "Missing or invalid Authorization header" });
  });

  it("rejects garbage in the header", () => {
    expect(verifyNip98(req({ authorization: "Nostr !!!" }))).toEqual({ ok: false, error: "Authentication failed" });
  });

  it("rejects the wrong kind", () => {
    expect(verifyNip98(req({ authorization: header({ kind: 1 }) }))).toEqual({ ok: false, error: "Invalid event kind" });
  });

  it("rejects an event outside the 60 s window, accepts one at the edge", () => {
    expect(verifyNip98(req({ authorization: header({ created_at: NOW - 61 }) })).ok).toBe(false);
    expect(verifyNip98(req({ authorization: header({ created_at: NOW + 61 }) })).ok).toBe(false);
    expect(verifyNip98(req({ authorization: header({ created_at: NOW - 60 }) })).ok).toBe(true);
  });

  it("rejects a u tag for another path, query or host", () => {
    for (const u of [
      "https://mail.internal/api/domains/other?x=1",
      "https://mail.internal/api/domains/mine?x=2",
      "https://evil.example/api/domains/mine?x=1",
    ]) {
      expect(verifyNip98(req({ authorization: header({ u }) }))).toEqual({ ok: false, error: "URL tag mismatch" });
    }
  });

  it("accepts a u tag naming a configured public host (the backend's, when it forwards)", () => {
    const authorization = header({ u: "https://api.formstr.app/api/domains/mine?x=1" });
    expect(verifyNip98(req({ authorization })).ok).toBe(false);
    expect(verifyNip98(req({ authorization, authHosts: ["api.formstr.app"] }))).toEqual({ ok: true, pubkey: pk });
  });

  it("rejects an unparseable u tag", () => {
    expect(verifyNip98(req({ authorization: header({ u: "not a url" }) }))).toEqual({ ok: false, error: "Invalid URL format in u tag" });
  });

  it("rejects the wrong method", () => {
    expect(verifyNip98(req({ method: "POST" }))).toEqual({ ok: false, error: "Invalid method tag" });
  });

  it("checks the payload hash on a write when the tag is present", () => {
    const body = { domain: "acme.test" };
    const good = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const post = (payload?: string) => req({ method: "POST", body, authorization: header({ method: "POST", payload }) });
    expect(verifyNip98(post(good)).ok).toBe(true);
    expect(verifyNip98(post("00".repeat(32)))).toEqual({ ok: false, error: "Invalid payload hash" });
    // No payload tag: accepted, as the backend does.
    expect(verifyNip98(post()).ok).toBe(true);
  });

  it("rejects a tampered event", () => {
    const event = JSON.parse(Buffer.from(header().slice(6), "base64").toString());
    event.tags.push(["extra", "x"]);
    const tampered = `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
    expect(verifyNip98(req({ authorization: tampered }))).toEqual({ ok: false, error: "Invalid signature" });
  });
});
