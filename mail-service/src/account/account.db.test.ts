import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHash } from "node:crypto";
import type { Knex } from "knex";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { Config } from "../config.js";
import { createDb } from "../db.js";
import { applyImport } from "../import/apply.js";
import { planImport, type LegacySnapshot } from "../import/plan.js";
import { migrationSource } from "../migrate.js";
import { NATIVE_ID_START } from "./ids.js";
import type { StorageClient, StorageGrant } from "./storage.js";

/**
 * The account API against a real Postgres (TEST_DATABASE_URL, see
 * app.db.test.ts). There is no end-to-end parity for these endpoints, so this
 * file is the contract: shapes, statuses, messages, authorization, ids and side
 * effects, matching the backend on `main`. Data goes in through the real import
 * path, so rows carry backend ids exactly as in production.
 */
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test$/.test(new URL(url).pathname)) throw new Error(`refusing non-test database ${url}`);
const suite = url ? describe : describe.skip;

const key = () => {
  const sk = generateSecretKey();
  return { sk, pk: getPublicKey(sk) };
};
const owner = key();
const admin = key();
const member = key();
const stranger = key();
const newcomer = key();
const operator = key();

let db: Knex;
let server: Server;
let base: string;
let storageCalls: Array<{ fromNpub: string; toNpub: string; sourceRefPrefix: string; count: number }>;
let storageGrants: Record<string, StorageGrant[]>;
let storageFails: boolean;

const storage: StorageClient = {
  async getGrants(pubkey) {
    if (storageFails) throw new Error("storage down");
    return storageGrants[pubkey] ?? [];
  },
  async transfer(request) {
    if (storageFails) throw new Error("storage down");
    storageCalls.push(request);
    return request.count;
  },
};

const config: Config = {
  port: 0,
  databaseUrl: url ?? "",
  platformDomains: ["mailstr.app"],
  adminPubkey: "f".repeat(64),
  directoryKey: "",
  authHosts: ["api.formstr.app"],
  mailHost: "mails.test",
  storage: null,
  verifyDnsServers: [],
  bridgeSendUrl: "",
  bridgeSendKey: "",
  mailApiBaseUrl: "",
  discoveryRelays: [],
  internalKey: "",
};

/** The backend as the import sees it: real-looking ids, one active workspace. */
function snapshot(): LegacySnapshot {
  return {
    domains: [
      { id: 5, domain: "acme.test", owner_pubkey: owner.pk, status: "active", dns_token: "mailstr-verify-old", verified_at: null, created_at: null, seats_total: 4, seats_used: 3 },
      { id: 6, domain: "pend.test", owner_pubkey: owner.pk, status: "pending", dns_token: "mailstr-verify-p", verified_at: null, created_at: null, seats_total: 0, seats_used: 0 },
    ],
    nip05: [
      { id: 50, pubkey: owner.pk, nip05: "owner", domain: "acme.test" },
      { id: 51, pubkey: member.pk, nip05: "m1", domain: "acme.test" },
      { id: 52, pubkey: newcomer.pk, nip05: "solo", domain: "mailstr.app" },
    ],
    members: [
      { id: 70, domain_id: 5, pubkey: owner.pk, role: "owner", status: "active", nip05_id: 50, invited_by: null, claimed_at: null, revoked_at: null, created_at: "2026-01-01T00:00:00Z" },
      { id: 71, domain_id: 5, pubkey: admin.pk, role: "admin", status: "active", nip05_id: null, invited_by: owner.pk, claimed_at: null, revoked_at: null, created_at: "2026-01-02T00:00:00Z" },
      { id: 72, domain_id: 5, pubkey: member.pk, role: "member", status: "active", nip05_id: 51, invited_by: owner.pk, claimed_at: null, revoked_at: null, created_at: "2026-01-03T00:00:00Z" },
      { id: 73, domain_id: 6, pubkey: owner.pk, role: "owner", status: "active", nip05_id: null, invited_by: null, claimed_at: null, revoked_at: null, created_at: "2026-01-04T00:00:00Z" },
    ],
    links: [
      { id: 90, member_id: 70, nip05_id: 50, link_status: "active", member_status: "active", created_at: "2026-01-01T00:00:00Z" },
      { id: 91, member_id: 72, nip05_id: 51, link_status: "active", member_status: "active", created_at: "2026-01-03T00:00:00Z" },
    ],
    seatPools: [{ owner_pubkey: owner.pk, seats_total: 4, seats_used: 3 }],
    admins: [operator.pk],
  };
}

function nip98(sk: Uint8Array, method: string, path: string, body?: unknown, host = new URL(base).host) {
  const tags = [
    ["u", `http://${host}${path}`],
    ["method", method],
  ];
  if (body !== undefined) tags.push(["payload", createHash("sha256").update(JSON.stringify(body)).digest("hex")]);
  const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, sk);
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
}

async function call(who: { sk: Uint8Array } | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (who) headers.authorization = nip98(who.sk, method, path, body);
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, body: json as any };
}

suite("account API (real Postgres)", () => {
  beforeAll(async () => {
    db = createDb(url!);
    server = createApp(db, config, { storage }).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    await db?.destroy();
  });

  beforeEach(async () => {
    await db.migrate.rollback({ migrationSource }, true);
    await db.migrate.latest({ migrationSource });
    await applyImport(db, planImport(snapshot()));
    // Give the fixture spare alias credits so assignment tests can create aliases.
    await db("domains").where({ domain: "acme.test" }).update({ alias_credits_total: 10 });
    storageCalls = [];
    storageGrants = {};
    storageFails = false;
  });

  describe("NIP-98", () => {
    it("401s without a valid Authorization header, with the backend's message", async () => {
      expect(await call(null, "GET", "/api/nip-05/get-nip05")).toEqual({
        status: 401,
        body: { error: "Missing or invalid Authorization header" },
      });
    });

    it("accepts a request signed for the backend's public host (the proxy step)", async () => {
      const path = "/api/workspace/seats";
      const res = await fetch(base + path, { headers: { authorization: nip98(owner.sk, "GET", path, undefined, "api.formstr.app") } });
      expect(res.status).toBe(200);
    });

    it("rejects a body that does not match the signed payload", async () => {
      const path = "/api/domains";
      const res = await fetch(base + path, {
        method: "POST",
        headers: { authorization: nip98(owner.sk, "POST", path, { domain: "a.test" }), "content-type": "application/json" },
        body: JSON.stringify({ domain: "b.test" }),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Invalid payload hash" });
    });
  });

  describe("reads", () => {
    it("get-nip05: the caller's held addresses as the backend's rows, backend ids", async () => {
      expect(await call(owner, "GET", "/api/nip-05/get-nip05")).toEqual({
        status: 200,
        body: [{ id: 50, pubkey: owner.pk, nip05: "owner", domain: "acme.test", wkd_hash: null, pgp_pubkey_b64: null }],
      });
      expect(await call(stranger, "GET", "/api/nip-05/get-nip05")).toEqual({ status: 404, body: { error: "NIP-05 not found" } });
    });

    it("domains/mine: raw rows with backend ids, each with its own seats and aliases", async () => {
      const { status, body } = await call(owner, "GET", "/api/domains/mine");
      expect(status).toBe(200);
      expect(body.domains.map((d: any) => [d.id, d.domain, d.status, d.dns_token, d.seats_total, d.seats_used, d.seat_pool])).toEqual([
        [5, "acme.test", "active", "mailstr-verify-old", 4, 3, { total: 4, used: 3, available: 1, domain_used: 2 }],
        [6, "pend.test", "pending", "mailstr-verify-p", 0, 0, { total: 0, used: 0, available: 0, domain_used: 0 }],
      ]);
      expect(Object.keys(body.domains[0]).sort()).toEqual(
        [
          "alias_credits_total",
          "aliases",
          "created_at",
          "dns_token",
          "domain",
          "id",
          "first_purchase",
          "member_seats",
          "member_seats_total",
          "owner_pubkey",
          "seat_pool",
          "seats_total",
          "seats_used",
          "status",
          "updated_at",
          "verified_at",
        ].sort(),
      );
      expect(body.domains[0].member_seats).toEqual({ total: 4, used: 3, available: 1 });
      expect(body.domains[0].aliases).toEqual({ total: 10, used: 2, available: 8 });
      expect(body.domains.map((d: any) => [d.domain, d.first_purchase])).toEqual([
        ["acme.test", false],
        ["pend.test", true],
      ]);
      expect(body.seats).toMatchObject({ total: 4, used: 3, available: 1 });
      expect(body.seats.domains.map((d: any) => [d.domain, d.used, d.total])).toEqual([
        ["acme.test", 3, 4],
        ["pend.test", 0, 0],
      ]);
    });

    it("workspace/seats: the caller's user seats and per-domain aliases", async () => {
      const body = (await call(owner, "GET", "/api/workspace/seats")).body;
      expect(body).toMatchObject({ total: 4, used: 3, available: 1 });
      expect(body.domains.map((d: any) => [d.domain, d.used, d.total, d.aliases.used, d.aliases.total])).toEqual([
        ["acme.test", 3, 4, 2, 10],
        ["pend.test", 0, 0, 0, 0],
      ]);
      expect(await call(stranger, "GET", "/api/workspace/seats")).toEqual({
        status: 200,
        body: { total: 0, used: 0, available: 0, domains: [] },
      });
    });

    it("lists domains an admin manages, with entitlements, without owning them", async () => {
      const res = await call(admin, "GET", "/api/domains/mine");
      expect(res.status).toBe(200);
      expect(res.body.domains.map((d: any) => d.domain)).toEqual(["acme.test"]);
      expect(res.body.domains[0]).toMatchObject({
        domain: "acme.test",
        owner_pubkey: owner.pk,
        member_seats: { total: 4, used: 3, available: 1 },
        aliases: { total: 10, used: 2, available: 8 },
        first_purchase: false,
      });
      expect((await call(admin, "GET", "/api/domains/acme.test/members")).status).toBe(200);
    });

    it("dns: owner only; records built like the backend's, DKIM placeholder without Redis", async () => {
      const { status, body } = await call(owner, "GET", "/api/domains/acme.test/dns");
      expect(status).toBe(200);
      expect(body).toMatchObject({ domain: "acme.test", status: "active", verified_at: null });
      expect(body.dns).toEqual({
        verify: { name: "_mailstr-verify.acme.test", type: "TXT", value: "mailstr-verify-old" },
        mx: { name: "acme.test", type: "MX", value: "mails.test", priority: 10 },
        spf: { name: "acme.test", type: "TXT", value: "v=spf1 mx ~all" },
        dkim: { name: "dkim._domainkey.acme.test", type: "TXT", value: "v=DKIM1; k=rsa; p=<generated when the domain is verified>" },
        dmarc: { name: "_dmarc.acme.test", type: "TXT", value: "v=DMARC1; p=reject; rua=mailto:postmaster@acme.test" },
      });
      expect(await call(admin, "GET", "/api/domains/acme.test/dns")).toEqual({ status: 403, body: { error: "Not your domain" } });
      expect(await call(owner, "GET", "/api/domains/none.test/dns")).toEqual({ status: 404, body: { error: "Domain not found" } });
    });

    it("members: owner and admin see the list with backend ids; a member or stranger may not", async () => {
      const { status, body } = await call(admin, "GET", "/api/domains/acme.test/members");
      expect(status).toBe(200);
      expect(body.domain).toBe("acme.test");
      expect(body.seats).toMatchObject({
        total: 4,
        used: 3,
        available: 1,
        domain_used: 2,
        member_seats: { total: 4, used: 3, available: 1 },
        aliases: { total: 10, used: 2, available: 8 },
      });
      expect(body.members.map((m: any) => [m.id, m.domain_id, m.role, m.nip05_id, m.address])).toEqual([
        [70, 5, "owner", 50, "owner@acme.test"],
        [71, 5, "admin", null, null],
        [72, 5, "member", 51, "m1@acme.test"],
      ]);
      expect(body.members[2].addresses[0]).toMatchObject({
        id: 91,
        member_id: 72,
        nip05_id: 51,
        status: "active",
        local_part: "m1",
        address: "m1@acme.test",
        is_public: true,
      });
      expect(body.members[2].addresses[0].holders).toEqual([{ id: 91, pubkey: member.pk, is_public: true }]);
      for (const who of [member, stranger]) {
        expect(await call(who, "GET", "/api/domains/acme.test/members")).toEqual({
          status: 403,
          body: { error: "Not authorized to manage this domain" },
        });
      }
    });
  });

  describe("public reads", () => {
    it("check, served and get-pubkey answer like the backend", async () => {
      expect((await call(null, "GET", "/api/domains/check?address=M1@acme.test")).body).toEqual({ available: false });
      expect((await call(null, "GET", "/api/domains/check?address=free@acme.test")).body).toEqual({ available: true });
      expect((await call(null, "GET", "/api/domains/served?domain=acme.test")).body).toEqual({ served: true, platform: false });
      expect((await call(null, "GET", "/api/domains/served?domain=pend.test")).body).toEqual({ served: false, platform: false });
      expect((await call(null, "GET", "/api/domains/served?domain=mailstr.app")).body).toEqual({ served: true, platform: true });
      expect((await call(null, "GET", "/api/nip-05/get-pubkey/m1@acme.test")).body).toEqual({ pubkey: member.pk, nip05: "m1@acme.test" });
      expect((await call(null, "GET", "/api/nip-05/get-pubkey/solo")).body).toEqual({ pubkey: newcomer.pk, nip05: "solo@mailstr.app" });
      expect(await call(null, "GET", "/api/nip-05/get-pubkey/none@acme.test")).toEqual({ status: 404, body: { error: "NIP-05 not found" } });
    });
  });

  describe("assigning addresses", () => {
    it("creates the address with a native id, takes a member seat and a credit, and moves a domain grant", async () => {
      const res = await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "New" });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        address: "new@acme.test",
        pubkey: newcomer.pk,
        role: "member",
        seats: {
          total: 4,
          used: 4,
          available: 0,
          domain_used: 3,
          member_seats: { total: 4, used: 4, available: 0 },
          aliases: { total: 10, used: 3, available: 7 },
        },
      });
      expect((await call(null, "GET", "/api/nip-05/resolve?address=new@acme.test")).body).toEqual({
        pubkey: newcomer.pk,
        pubkeys: [newcomer.pk],
        address: "new@acme.test",
      });

      const listed = (await call(owner, "GET", "/api/domains/acme.test/members")).body.members.find((m: any) => m.pubkey === newcomer.pk);
      expect(listed.id).toBeGreaterThanOrEqual(NATIVE_ID_START);
      expect(listed.nip05_id).toBeGreaterThanOrEqual(NATIVE_ID_START);
      expect(listed.invited_by).toBe(owner.pk);
      expect(storageCalls).toEqual([
        {
          fromNpub: expect.stringMatching(/^npub1/),
          toNpub: expect.stringMatching(/^npub1/),
          sourceRefPrefix: "workspace:acme.test-member-grant:",
          count: 1,
        },
      ]);
    });

    it("refuses when member seats are full, and changes nothing", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "a" });
      const res = await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: stranger.pk, name: "b" });
      expect(res).toEqual({
        status: 402,
        body: { error: "No member seats available", code: "member_seats_exhausted" },
      });
      expect((await call(null, "GET", "/api/domains/check?address=b@acme.test")).body).toEqual({ available: true });
      expect((await call(owner, "GET", "/api/workspace/seats")).body).toMatchObject({ used: 4, available: 0 });
    });

    it("answers the backend's validation errors", async () => {
      const assign = (body: unknown, domain = "acme.test") => call(owner, "POST", `/api/domains/${domain}/members`, body);
      expect(await assign({ pubkey: "xyz", name: "a" })).toEqual({ status: 400, body: { error: "A valid hex pubkey is required" } });
      expect(await assign({ pubkey: newcomer.pk, name: "bad name" })).toEqual({
        status: 400,
        body: { error: "A valid local part (a-z, 0-9, . _ -) is required" },
      });
      expect(await assign({ pubkey: newcomer.pk, name: "npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq" })).toEqual({
        status: 400,
        body: { error: "This address is an npub and can only be registered by that npub's owner." },
      });
      expect(await assign({ pubkey: newcomer.pk, name: "m1" })).toEqual({ status: 409, body: { error: "Address is already taken" } });
      expect(await assign({ pubkey: newcomer.pk, name: "x" }, "pend.test")).toEqual({
        status: 400,
        body: { error: "Domain is pending; verify it before assigning addresses" },
      });
      expect(await call(member, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "x" })).toEqual({
        status: 403,
        body: { error: "Not authorized to manage this domain" },
      });
    });

    it("gives an existing member a second address, keeping their primary", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: member.pk, name: "m1-alt" });
      const m = (await call(owner, "GET", "/api/domains/acme.test/members")).body.members.find((x: any) => x.pubkey === member.pk);
      expect(m.nip05_id).toBe(51);
      expect(m.addresses.map((a: any) => a.address)).toEqual(["m1@acme.test", "m1-alt@acme.test"]);
    });

    it("still succeeds when storage-plans is down (best-effort)", async () => {
      storageFails = true;
      expect((await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "n" })).status).toBe(201);
    });
  });

  describe("revoking", () => {
    it("revokes one address by its backend id, frees its credit, and leaves the member seat", async () => {
      const res = await call(owner, "DELETE", "/api/domains/acme.test/addresses/51");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        nip05_id: 51,
        seats: {
          total: 4,
          used: 3,
          available: 1,
          domain_used: 1,
          member_seats: { total: 4, used: 3, available: 1 },
          aliases: { total: 10, used: 1, available: 9 },
        },
      });
      expect((await call(null, "GET", "/api/nip-05/resolve?address=m1@acme.test")).status).toBe(404);
      // Storage follows member seats, not addresses: revoking an address does
      // not move a grant.
      expect(storageCalls).toEqual([]);
    });

    it("revokes an address created natively by its native id", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "n" });
      const id = (await call(owner, "GET", "/api/domains/acme.test/members")).body.members.find((m: any) => m.pubkey === newcomer.pk).nip05_id;
      expect((await call(owner, "DELETE", `/api/domains/acme.test/addresses/${id}`)).status).toBe(200);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=n@acme.test")).status).toBe(404);
    });

    it("answers the backend's errors when revoking an address", async () => {
      expect(await call(owner, "DELETE", "/api/domains/acme.test/addresses/abc")).toEqual({ status: 400, body: { error: "A valid address id is required" } });
      expect(await call(owner, "DELETE", "/api/domains/acme.test/addresses/999")).toEqual({ status: 404, body: { error: "Address not found" } });
      // The owner's address is not special: an owner or admin may revoke it.
      expect((await call(owner, "DELETE", "/api/domains/acme.test/addresses/50")).status).toBe(200);
    });

    it("revokes a member and all their addresses", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: member.pk, name: "m1-alt" }).catch(() => undefined);
      const res = await call(owner, "DELETE", `/api/domains/acme.test/members/${member.pk}`);
      expect(res.status).toBe(200);
      expect(res.body.pubkey).toBe(member.pk);
      const members = (await call(owner, "GET", "/api/domains/acme.test/members")).body.members;
      expect(members.find((m: any) => m.pubkey === member.pk)).toBeUndefined();
      expect((await call(null, "GET", "/api/nip-05/resolve?address=m1@acme.test")).status).toBe(404);
      expect(await call(owner, "DELETE", `/api/domains/acme.test/members/${owner.pk}`)).toEqual({ status: 400, body: { error: "Cannot revoke the last owner" } });
      expect(await call(owner, "DELETE", `/api/domains/acme.test/members/${stranger.pk}`)).toEqual({ status: 404, body: { error: "Member not found" } });
    });

    it("lets a revoked name be assigned again", async () => {
      await call(owner, "DELETE", "/api/domains/acme.test/addresses/51");
      expect((await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "m1" })).status).toBe(201);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=m1@acme.test")).body.pubkey).toBe(newcomer.pk);
    });
  });

  describe("shared addresses", () => {
    const listed = async () => (await call(owner, "GET", "/api/domains/acme.test/members")).body;

    it("attaches a second npub to one address without a second credit or grant", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "team" });
      const first = (await listed()).members.find((m: any) => m.pubkey === newcomer.pk).addresses[0];
      expect(first.is_public).toBe(true);

      const added = await call(owner, "POST", `/api/domains/acme.test/addresses/${first.nip05_id}/holders`, {
        pubkey: admin.pk,
      });
      expect(added.status).toBe(201);
      expect(added.body.holders.map((h: any) => h.pubkey)).toEqual([newcomer.pk, admin.pk]);

      expect((await call(null, "GET", "/api/nip-05/resolve?address=team@acme.test")).body.pubkeys).toEqual([
        newcomer.pk,
        admin.pk,
      ]);
      const body = await listed();
      expect(body.seats.aliases.used).toBe(3);
      expect(body.members.find((m: any) => m.pubkey === admin.pk).addresses[0].holders.map((h: any) => h.pubkey)).toEqual([
        newcomer.pk,
        admin.pk,
      ]);
      // The address was already paid for; only the newcomer's member seat
      // moved a grant.
      expect(storageCalls).toEqual([
        {
          fromNpub: expect.stringMatching(/^npub1/),
          toNpub: expect.stringMatching(/^npub1/),
          sourceRefPrefix: "workspace:acme.test-member-grant:",
          count: 1,
        },
      ]);
    });

    it("keeps the address while another holder remains, then frees its credit", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "team" });
      const first = (await listed()).members.find((m: any) => m.pubkey === newcomer.pk).addresses[0];
      await call(owner, "POST", `/api/domains/acme.test/addresses/${first.nip05_id}/holders`, { pubkey: admin.pk });

      const removed = await call(owner, "DELETE", `/api/domains/acme.test/addresses/${first.nip05_id}/holders/${admin.pk}`);
      expect(removed.body.revoked).toBe(false);
      expect(removed.body.holders).toEqual([{ pubkey: newcomer.pk, is_public: true }]);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=team@acme.test")).status).toBe(200);

      const last = await call(owner, "DELETE", `/api/domains/acme.test/addresses/${first.nip05_id}/holders/${newcomer.pk}`);
      expect(last.body.revoked).toBe(true);
      expect(last.body.holders).toEqual([]);
      expect(last.body.seats.aliases.used).toBe(2);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=team@acme.test")).status).toBe(404);
    });
    it("promotes a remaining holder to public when the public member is removed", async () => {
      await call(owner, "POST", "/api/domains/acme.test/members", { pubkey: newcomer.pk, name: "team" });
      const first = (await listed()).members.find((m: any) => m.pubkey === newcomer.pk).addresses[0];
      await call(owner, "POST", `/api/domains/acme.test/addresses/${first.nip05_id}/holders`, { pubkey: admin.pk });

      expect((await call(owner, "DELETE", `/api/domains/acme.test/members/${newcomer.pk}`)).status).toBe(200);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=team@acme.test")).body).toEqual({
        pubkey: admin.pk,
        pubkeys: [admin.pk],
        address: "team@acme.test",
      });
      const body = await listed();
      expect(body.members.find((m: any) => m.pubkey === newcomer.pk)).toBeUndefined();
      expect(body.members.find((m: any) => m.pubkey === admin.pk).addresses[0].holders).toEqual([
        { id: expect.any(Number), pubkey: admin.pk, is_public: true },
      ]);
    });
  });

  describe("domain-scoped credits", () => {
    it("labels a grant with its domain and does not share credits with another domain", async () => {
      await call(owner, "POST", "/api/domains", { domain: "beta.test" });
      await db("domains").where({ domain: "beta.test" }).update({
        status: "active",
        member_seats_total: 2,
        alias_credits_total: 2,
      });
      const res = await call(owner, "POST", "/api/domains/beta.test/members", {
        pubkey: newcomer.pk,
        name: "beta1",
      });
      expect(res.status).toBe(201);
      expect(storageCalls).toEqual([
        {
          fromNpub: expect.stringMatching(/^npub1/),
          toNpub: expect.stringMatching(/^npub1/),
          sourceRefPrefix: "workspace:beta.test-member-grant:",
          count: 1,
        },
      ]);

      const seats = (await call(owner, "GET", "/api/workspace/seats")).body;
      const acme = seats.domains.find((d: any) => d.domain === "acme.test");
      const beta = seats.domains.find((d: any) => d.domain === "beta.test");
      expect(acme.aliases.used).toBe(2);
      expect(beta.aliases.used).toBe(1);
      expect(beta.member_seats).toEqual({ total: 2, used: 2, available: 0 });
    });
  });

  describe("co-owners", () => {
    it("lets a second owner manage addresses and refuses to remove the last owner", async () => {
      const added = await call(owner, "POST", "/api/domains/acme.test/members", {
        pubkey: newcomer.pk,
        name: "co",
        role: "owner",
      });
      expect(added.status).toBe(201);
      expect((await call(newcomer, "GET", "/api/domains/acme.test/members")).status).toBe(200);

      const created = await call(newcomer, "POST", "/api/domains/acme.test/addresses", {
        name: "ops",
        pubkeys: [admin.pk],
      });
      expect(created.status).toBe(201);
      expect(created.body.holders).toEqual([{ pubkey: admin.pk, is_public: true }]);

      expect((await call(newcomer, "DELETE", `/api/domains/acme.test/members/${owner.pk}`)).status).toBe(200);
      expect(await db("domains").where({ domain: "acme.test" }).first("owner_pubkey")).toEqual({
        owner_pubkey: newcomer.pk,
      });
      expect(await call(newcomer, "DELETE", `/api/domains/acme.test/members/${newcomer.pk}`)).toEqual({
        status: 400,
        body: { error: "Cannot revoke the last owner" },
      });
    });
  });

  describe("domain status", () => {
    it("stops resolving when the domain is suspended and resolves again when active", async () => {
      await db("domains").where({ domain: "acme.test" }).update({ status: "suspended" });
      expect((await call(null, "GET", "/api/nip-05/resolve?address=m1@acme.test")).status).toBe(404);
      await db("domains").where({ domain: "acme.test" }).update({ status: "active" });
      expect((await call(null, "GET", "/api/nip-05/resolve?address=m1@acme.test")).status).toBe(200);
    });
  });

  describe("domains", () => {
    it("registers a new domain as pending with a native id and an owner member", async () => {
      const res = await call(newcomer, "POST", "/api/domains", { domain: "New.Test." });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ domain: "new.test", status: "pending", owner_pubkey: newcomer.pk, seats_total: 0, seats_used: 0 });
      expect(res.body.id).toBeGreaterThanOrEqual(NATIVE_ID_START);
      expect(res.body.dns_token).toMatch(/^mailstr-verify-[0-9a-f]{32}$/);
      expect(res.body.dns.verify).toEqual({ name: "_mailstr-verify.new.test", type: "TXT", value: res.body.dns_token });
      expect((await call(newcomer, "GET", "/api/domains/mine")).body.domains.map((d: any) => d.domain)).toEqual(["new.test"]);
    });

    it("lets someone else take over a pending claim, resetting its counters", async () => {
      const res = await call(newcomer, "POST", "/api/domains", { domain: "pend.test" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: 6, owner_pubkey: newcomer.pk, seats_total: 0, seats_used: 0 });
      expect(res.body.dns_token).not.toBe("mailstr-verify-p");
      expect(await call(owner, "GET", "/api/domains/pend.test/members")).toEqual({ status: 403, body: { error: "Not authorized to manage this domain" } });
    });

    it("refuses an active domain or a bad name", async () => {
      expect(await call(newcomer, "POST", "/api/domains", { domain: "acme.test" })).toEqual({ status: 409, body: { error: "Domain is already registered" } });
      expect(await call(newcomer, "POST", "/api/domains", { domain: "nodot" })).toEqual({ status: 400, body: { error: "A valid domain is required" } });
    });

    it("rotates the DNS token for the owner only", async () => {
      const res = await call(owner, "POST", "/api/domains/acme.test/rotate-token");
      expect(res.status).toBe(200);
      expect(res.body.dns.verify.value).not.toBe("mailstr-verify-old");
      expect(await call(admin, "POST", "/api/domains/acme.test/rotate-token")).toEqual({ status: 403, body: { error: "Not your domain" } });
    });

    it("refuses to delete a domain with addresses; deletes an empty one and keeps the pool", async () => {
      expect(await call(owner, "DELETE", "/api/domains/acme.test")).toEqual({
        status: 409,
        body: { error: "This domain still has addresses assigned. Revoke them before deleting it." },
      });
      expect(await call(owner, "DELETE", "/api/domains/pend.test")).toEqual({ status: 200, body: { deleted: "pend.test" } });
      expect((await call(owner, "GET", "/api/workspace/seats")).body).toMatchObject({ total: 4 });
    });
  });

  describe("WKD", () => {
    it("publishes a key on the caller's own address and serves it", async () => {
      const keyB64 = Buffer.from("binary-key").toString("base64");
      const res = await call(member, "PUT", "/api/wkd", { address: "M1@acme.test", publicKeyB64: keyB64 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ published: true, wkdHash: expect.any(String) });

      const served = await fetch(`${base}/api/wkd/hu/${res.body.wkdHash}`, { headers: { "x-forwarded-host": "acme.test" } });
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("application/octet-stream");
      expect(Buffer.from(await served.arrayBuffer()).toString()).toBe("binary-key");
      expect((await call(member, "GET", "/api/nip-05/get-nip05")).body[0]).toMatchObject({ wkd_hash: res.body.wkdHash, pgp_pubkey_b64: keyB64 });
    });

    it("answers the backend's errors", async () => {
      expect(await call(stranger, "PUT", "/api/wkd", { address: "m1@acme.test", publicKeyB64: "a2V5" })).toEqual({
        status: 403,
        body: { error: "You do not own this address" },
      });
      expect(await call(member, "PUT", "/api/wkd", { address: "m1@acme.test" })).toEqual({ status: 400, body: { error: "Missing address or publicKeyB64" } });
      expect(await call(member, "PUT", "/api/wkd", { address: "@acme.test", publicKeyB64: "a" })).toEqual({ status: 400, body: { error: "Invalid address" } });
      expect(await call(member, "PUT", "/api/wkd", { address: "m1@acme.test", publicKeyB64: "a".repeat(100_001) })).toEqual({
        status: 413,
        body: { error: "Key too large" },
      });
      expect((await fetch(`${base}/api/wkd/policy`)).status).toBe(200);
    });
  });

  describe("operators", () => {
    it("lists every domain, for operators only", async () => {
      const res = await call(operator, "GET", "/api/domains/admin/all");
      expect(res.status).toBe(200);
      expect(res.body.domains.map((d: any) => [d.id, d.domain])).toEqual([
        [5, "acme.test"],
        [6, "pend.test"],
      ]);
      expect(await call(owner, "GET", "/api/domains/admin/all")).toEqual({ status: 403, body: { error: "Unauthorized: admin only" } });
    });

    it("sets a domain's status; suspending takes it out of the bridge's directory", async () => {
      expect(await call(operator, "PUT", "/api/domains/admin/acme.test/status", { status: "suspended" })).toEqual({
        status: 200,
        body: { domain: "acme.test", status: "suspended" },
      });
      expect((await call(null, "GET", "/api/domains/managed")).body).toEqual({ domains: [] });
      expect(await call(operator, "PUT", "/api/domains/admin/acme.test/status", { status: "frozen" })).toEqual({ status: 400, body: { error: "Invalid status" } });
      expect(await call(operator, "PUT", "/api/domains/admin/none.test/status", { status: "active" })).toEqual({ status: 404, body: { error: "Domain not found" } });
    });

    it("deletes a domain even with held addresses, which stay resolvable (backend behaviour)", async () => {
      expect(await call(operator, "DELETE", "/api/domains/admin/acme.test")).toEqual({ status: 200, body: { deleted: "acme.test" } });
      expect((await call(owner, "GET", "/api/domains/mine")).body.domains.map((d: any) => d.domain)).toEqual(["pend.test"]);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=m1@acme.test")).body.pubkey).toBe(member.pk);
    });

    it("gives a platform name to a pubkey, with the backend's checks", async () => {
      const res = await call(operator, "PUT", "/api/nip-05", { pubkey: newcomer.pk, nip05: "Gift" });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ pubkey: newcomer.pk, nip05: "gift", domain: "mailstr.app", wkd_hash: null, pgp_pubkey_b64: null });
      expect(res.body.id).toBeGreaterThanOrEqual(NATIVE_ID_START);
      expect((await call(null, "GET", "/api/nip-05/resolve?address=gift@mailstr.app")).body.pubkey).toBe(newcomer.pk);

      const put = (body: unknown) => call(operator, "PUT", "/api/nip-05", body);
      expect(await put({ pubkey: newcomer.pk, nip05: "GIFT@mailstr.app" })).toEqual({ status: 409, body: { error: "This address is already taken." } });
      expect(await put({ pubkey: newcomer.pk, nip05: "x@other.test" })).toEqual({ status: 400, body: { error: "Domain must be mailstr.app" } });
      expect(await put({ pubkey: newcomer.pk, nip05: "support" })).toEqual({ status: 400, body: { error: "This address is reserved and cannot be registered." } });
      expect(await put({ nip05: "x" })).toEqual({ status: 400, body: { error: "Missing required fields" } });
      expect(await call(owner, "PUT", "/api/nip-05", { pubkey: newcomer.pk, nip05: "x" })).toEqual({ status: 403, body: { error: "Unauthorized: admin only" } });
    });
  });

  describe("before any import", () => {
    it("answers 503 on the account routes, and does not swallow other paths", async () => {
      await db.raw("truncate import_runs");
      const fresh = createApp(db, config, { storage }).listen(0);
      const freshBase = `http://127.0.0.1:${(fresh.address() as AddressInfo).port}`;
      try {
        expect((await fetch(`${freshBase}/api/domains/check?address=a@b.c`)).status).toBe(503);
        expect((await fetch(`${freshBase}/api/workspace/seats`)).status).toBe(503);
        expect((await fetch(`${freshBase}/nothing-here`)).status).toBe(404);
      } finally {
        fresh.close();
      }
    });
  });
});
