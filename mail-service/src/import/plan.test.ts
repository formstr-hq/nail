import { describe, expect, it } from "vitest";
import { planImport, type LegacySnapshot } from "./plan.js";

const A = "a".repeat(64);
const B = "b".repeat(64);

function snapshot(over: Partial<LegacySnapshot> = {}): LegacySnapshot {
  return { domains: [], nip05: [], links: [], ...over };
}

const live = (plan: ReturnType<typeof planImport>) =>
  plan.addresses.filter((a) => a.live).map((a) => `${a.local_part}@${a.domain}#${a.legacy_nip05_id}`);

describe("planImport — which addresses are live", () => {
  it("keeps an address with no workspace links (platform names, _smtp)", () => {
    const plan = planImport(snapshot({ nip05: [{ id: 1, pubkey: A, nip05: "alice", domain: "mailstr.app" }] }));
    expect(live(plan)).toEqual(["alice@mailstr.app#1"]);
  });

  it("keeps an address with a held link, revokes one whose links are all revoked", () => {
    const plan = planImport(
      snapshot({
        nip05: [
          { id: 1, pubkey: A, nip05: "held", domain: "acme.test" },
          { id: 2, pubkey: A, nip05: "dropped", domain: "acme.test" },
          { id: 3, pubkey: B, nip05: "gone", domain: "acme.test" },
        ],
        links: [
          { nip05_id: 1, link_status: "active", member_status: "active" },
          { nip05_id: 2, link_status: "revoked", member_status: "active" },
          // Link still active but the member was revoked: not held.
          { nip05_id: 3, link_status: "active", member_status: "revoked" },
        ],
      }),
    );
    expect(live(plan)).toEqual(["held@acme.test#1"]);
    expect(plan.report).toMatchObject({ addresses: 3, live: 1, revoked: 2 });
  });
});

describe("planImport — names", () => {
  it("lowercases names and domains, and reports live rows that were not lowercase", () => {
    const plan = planImport(snapshot({ nip05: [{ id: 1, pubkey: A, nip05: "Carol", domain: "MailStr.App" }] }));
    expect(live(plan)).toEqual(["carol@mailstr.app#1"]);
    expect(plan.report.lowercased).toEqual([{ legacy_nip05_id: 1, stored: "Carol" }]);
  });

  it("on a case collision keeps the exact lowercase spelling live, as the backend answers it", () => {
    const plan = planImport(
      snapshot({
        nip05: [
          { id: 1, pubkey: A, nip05: "Carol", domain: "mailstr.app" },
          { id: 2, pubkey: B, nip05: "carol", domain: "mailstr.app" },
        ],
      }),
    );
    expect(live(plan)).toEqual(["carol@mailstr.app#2"]);
    expect(plan.report.collisions).toEqual([{ name: "carol@mailstr.app", kept: 2, demoted: [1] }]);
  });

  it("with no exact lowercase spelling keeps the oldest row", () => {
    const plan = planImport(
      snapshot({
        nip05: [
          { id: 7, pubkey: A, nip05: "CAROL", domain: "mailstr.app" },
          { id: 3, pubkey: B, nip05: "Carol", domain: "mailstr.app" },
        ],
      }),
    );
    expect(live(plan)).toEqual(["carol@mailstr.app#3"]);
  });

  it("does not count a revoked row as a collision", () => {
    const plan = planImport(
      snapshot({
        nip05: [
          { id: 1, pubkey: A, nip05: "x", domain: "acme.test" },
          { id: 2, pubkey: B, nip05: "X", domain: "acme.test" },
        ],
        links: [{ nip05_id: 2, link_status: "revoked", member_status: "active" }],
      }),
    );
    expect(plan.report.collisions).toEqual([]);
    expect(live(plan)).toEqual(["x@acme.test#1"]);
  });
});

describe("planImport — rows it cannot represent", () => {
  it("skips and reports rows with no domain or a non-hex pubkey", () => {
    const plan = planImport(
      snapshot({
        nip05: [
          { id: 1, pubkey: A, nip05: "nodomain", domain: null },
          { id: 2, pubkey: "npub1xyz", nip05: "badkey", domain: "mailstr.app" },
          { id: 3, pubkey: A.toUpperCase(), nip05: "upperkey", domain: "mailstr.app" },
        ],
      }),
    );
    expect(plan.addresses).toEqual([]);
    expect(plan.report.skipped.map((s) => [s.legacy_id, s.reason])).toEqual([
      [1, "no domain"],
      [2, "pubkey is not 64 lowercase hex characters"],
      [3, "pubkey is not 64 lowercase hex characters"],
    ]);
  });

  it("skips a domain with an unknown status and lowercases the rest", () => {
    const plan = planImport(
      snapshot({
        domains: [
          { id: 1, domain: "Acme.TEST", owner_pubkey: A, status: "active", dns_token: null, verified_at: null, created_at: null },
          { id: 2, domain: "weird.test", owner_pubkey: A, status: "frozen", dns_token: null, verified_at: null, created_at: null },
        ],
      }),
    );
    expect(plan.domains.map((d) => d.domain)).toEqual(["acme.test"]);
    expect(plan.report.skipped).toEqual([{ legacy_id: 2, row: "domain weird.test", reason: 'unknown status "frozen"' }]);
  });
});
