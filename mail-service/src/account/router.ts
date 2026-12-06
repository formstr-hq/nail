import express from "express";
import type { Knex } from "knex";
import { nip19 } from "nostr-tools";
import { requireNip98 } from "../auth/nip98.js";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { isReservedName } from "../reservedNames.js";
import { parseAddress, single } from "../resolve.js";
import { resolveAddress, resolveOnAnyDomain } from "../repo.js";
import { wkdHash } from "../wkd.js";
import { getDkimDnsValue } from "./dkim.js";
import { buildDnsRecords, newDnsToken } from "./dns.js";
import { exposeId, idLookup } from "./ids.js";
import { consumeSeat, domainSeats, ensurePool, ownerSeats, recountOwnerSeats, releaseSeats } from "./seats.js";
import { reconcileMemberGrants, type StorageClient } from "./storage.js";
import { heldNip05Rows, internalRouter, reservedByOther } from "./internal.js";
import { mailRouter } from "./mail.js";
import { recordTombstone } from "../import/export.js";
import { verifyDomain, type TxtResolver } from "./verify.js";

/**
 * The account API: the backend's authenticated NIP-05 / workspace endpoints
 * and the public ones that go with them, wire-compatible with the backend on
 * `main` — same paths, status codes, error messages and response fields.
 * Nothing calls it until the backend forwards to it; see
 * docs/plans/mail-service-account-api.md.
 *
 * Ids in responses and paths are the backend's for imported rows (ids.ts).
 */

const PUBKEY_RE = /^[0-9a-f]{64}$/;
const NPUB_ADDRESS_MISMATCH = "This address is an npub and can only be registered by that npub's owner.";

const normalizeDomain = (d: string) => d.trim().toLowerCase().replace(/\.$/, "");

/** The backend's npub-binding rule (utils/nostrIdentity.ts). */
function npubLocalPartMismatch(localPart: string, pubkey: string): boolean {
  const local = String(localPart).split("+")[0].trim().toLowerCase();
  if (!local.startsWith("npub1")) return false;
  try {
    const decoded = nip19.decode(local);
    return decoded.type !== "npub" || decoded.data !== String(pubkey).trim().toLowerCase();
  } catch {
    return true;
  }
}

interface DomainRow {
  id: number;
  legacy_id: number | null;
  domain: string;
  owner_pubkey: string;
  status: string;
  dns_token: string | null;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
  seats_total: number;
  seats_used: number;
}

/** A domain as the backend returns its row. */
function domainJson(d: DomainRow) {
  return {
    id: exposeId(d.legacy_id, d.id),
    domain: d.domain,
    owner_pubkey: d.owner_pubkey,
    status: d.status,
    created_at: d.created_at,
    updated_at: d.updated_at,
    dns_token: d.dns_token,
    verified_at: d.verified_at,
    seats_total: d.seats_total,
    seats_used: d.seats_used,
  };
}

const domainByName = (db: Db, name: string): Promise<DomainRow | undefined> =>
  db("domains").where({ domain: normalizeDomain(name) }).first();

const memberOf = (db: Db, domainId: number, pubkey: string) =>
  db("workspace_members").where({ domain_id: domainId, pubkey }).first();

/** The members list of one domain, shaped like the backend's `listMembers`. */
async function listMembers(db: Db, domain: DomainRow) {
  const members = await db("workspace_members as m")
    .leftJoin("addresses as a", "a.id", "m.address_id")
    .where("m.domain_id", domain.id)
    .whereNot("m.status", "revoked")
    .orderBy("m.created_at", "asc")
    .orderBy("m.id", "asc")
    .select("m.*", "a.local_part", "a.legacy_nip05_id as a_legacy_id", "a.id as a_id");
  if (members.length === 0) return [];

  const links = await db("address_holders as h")
    .join("addresses as a", "a.id", "h.address_id")
    .whereIn(
      "h.member_id",
      members.map((m) => m.id),
    )
    .whereNot("h.status", "revoked")
    .orderBy("h.created_at", "asc")
    .orderBy("h.id", "asc")
    .select("h.id", "h.legacy_link_id", "h.member_id", "h.status", "a.id as a_id", "a.legacy_nip05_id", "a.local_part");

  const domainId = exposeId(domain.legacy_id, domain.id);
  return members.map((m) => {
    const memberId = exposeId(m.legacy_id, m.id);
    return {
      id: memberId,
      domain_id: domainId,
      pubkey: m.pubkey,
      role: m.role,
      status: m.status,
      nip05_id: m.a_id != null ? exposeId(m.a_legacy_id, m.a_id) : null,
      invited_by: m.invited_by,
      claimed_at: m.claimed_at,
      revoked_at: m.revoked_at,
      created_at: m.created_at,
      updated_at: m.updated_at,
      local_part: m.local_part ?? null,
      address: m.local_part != null ? `${m.local_part}@${domain.domain}` : null,
      addresses: links
        .filter((l) => l.member_id === m.id)
        .map((l) => ({
          id: exposeId(l.legacy_link_id, l.id),
          member_id: memberId,
          nip05_id: exposeId(l.legacy_nip05_id, l.a_id),
          status: l.status,
          local_part: l.local_part,
          address: `${l.local_part}@${domain.domain}`,
        })),
    };
  });
}

class Refuse extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error));
  }
}

export function accountRouter(
  db: Knex,
  config: Config,
  deps: { storage: StorageClient | null; requireReady: express.RequestHandler; resolveTxt: TxtResolver },
): express.Router {
  const router = express.Router();
  const auth = requireNip98(config.authHosts);
  const mailDomain = config.platformDomains[0] ?? "";
  const grantsFor = (owner: string, member: string, extra: number[] = []) =>
    reconcileMemberGrants(db, deps.storage, owner, member, extra).catch((error) =>
      console.error("mail-service: seat grant move failed:", (error as Error).message),
    );

  // Only on these routes: an empty directory answers 503, bodies are JSON.
  const pre = [deps.requireReady, express.json()];

  const fail = (res: express.Response, error: unknown, what: string) => {
    if (error instanceof Refuse) return res.status(error.status).json(error.body);
    console.error(`mail-service: ${what} failed:`, error);
    res.status(500).json({ error: "Internal server error" });
  };

  /** Owner or admin of the domain named in the path, else the backend's 404/403. */
  async function manageable(req: express.Request): Promise<DomainRow> {
    const domain = await domainByName(db, String(req.params.domain ?? ""));
    if (!domain) throw new Refuse(404, { error: "Domain not found" });
    const member = await memberOf(db, domain.id, req.res!.locals.pubkey);
    if (!member || member.status === "revoked" || member.role === "member") {
      throw new Refuse(403, { error: "Not authorized to manage this domain" });
    }
    return domain;
  }

  /** The owner of the domain named in the path, else the backend's 404/403. */
  async function owned(req: express.Request): Promise<DomainRow> {
    const domain = await domainByName(db, String(req.params.domain ?? ""));
    if (!domain) throw new Refuse(404, { error: "Domain not found" });
    if (domain.owner_pubkey !== req.res!.locals.pubkey) throw new Refuse(403, { error: "Not your domain" });
    return domain;
  }

  /** An operator (the backend's `users.role = 'admin'`, imported), else the backend's 403. */
  const requireAdmin: express.RequestHandler = async (_req, res, next) => {
    try {
      const admin = await db("admins").where({ pubkey: res.locals.pubkey }).first("pubkey");
      if (!admin) return res.status(403).json({ error: "Unauthorized: admin only" });
      next();
    } catch (error) {
      next(error);
    }
  };

  // ---------------------------------------------------------------- operators

  router.get("/api/domains/admin/all", ...pre, auth, requireAdmin, async (_req, res) => {
    try {
      const domains = await db("domains").orderBy("id").select<DomainRow[]>("*");
      res.json({ domains: domains.map(domainJson) });
    } catch (error) {
      fail(res, error, "list all domains");
    }
  });

  router.put("/api/domains/admin/:domain/status", ...pre, auth, requireAdmin, async (req, res) => {
    try {
      const name = normalizeDomain(String(req.params.domain ?? ""));
      const status = String(req.body?.status ?? "");
      if (!["pending", "active", "suspended"].includes(status)) throw new Refuse(400, { error: "Invalid status" });
      const updated = await db("domains").where({ domain: name }).update({ status, updated_at: db.fn.now() });
      if (!updated) throw new Refuse(404, { error: "Domain not found" });
      res.json({ domain: name, status });
    } catch (error) {
      fail(res, error, "set domain status");
    }
  });

  // Operator delete: unlike the owner's, it does not refuse while addresses
  // are held, and those addresses stay resolvable (backend behaviour).
  router.delete("/api/domains/admin/:domain", ...pre, auth, requireAdmin, async (req, res) => {
    try {
      const name = normalizeDomain(String(req.params.domain ?? ""));
      const domain = await domainByName(db, name);
      const members = domain ? await listMembers(db, domain) : [];
      if (domain) {
        await db.transaction(async (trx) => {
          await ensurePool(trx, domain.owner_pubkey);
          await recordTombstone(trx, "domains", exposeId(domain.legacy_id, domain.id));
          await trx("domains").where({ id: domain.id }).del();
          await recountOwnerSeats(trx, domain.owner_pubkey);
        });
        const exposed = exposeId(domain.legacy_id, domain.id);
        for (const m of members) await grantsFor(domain.owner_pubkey, m.pubkey, [exposed]);
      }
      res.json({ deleted: name });
    } catch (error) {
      fail(res, error, "delete domain");
    }
  });

  // Operator: give a platform name to a pubkey (no purchase).
  router.put("/api/nip-05", ...pre, auth, requireAdmin, async (req, res) => {
    try {
      const { pubkey, nip05 } = (req.body ?? {}) as { pubkey?: string; nip05?: string };
      if (!pubkey || !nip05) throw new Refuse(400, { error: "Missing required fields" });
      const at = nip05.indexOf("@");
      const domain = at !== -1 ? nip05.slice(at + 1).trim().toLowerCase() : mailDomain;
      if (domain !== mailDomain) throw new Refuse(400, { error: `Domain must be ${mailDomain}` });
      const localPart = (at !== -1 ? nip05.slice(0, at) : nip05).trim().toLowerCase();
      if (isReservedName(localPart)) throw new Refuse(400, { error: "This address is reserved and cannot be registered." });
      if (npubLocalPartMismatch(localPart, pubkey)) throw new Refuse(400, { error: NPUB_ADDRESS_MISMATCH });
      // The backend accepts any string here; this table only holds hex keys.
      if (!PUBKEY_RE.test(pubkey)) throw new Refuse(400, { error: "A valid hex pubkey is required" });
      if ((await resolveAddress(db, localPart, domain)) || (await reservedByOther(db, localPart, domain))) {
        throw new Refuse(409, { error: "This address is already taken." });
      }

      const id = await db.transaction(async (trx) => {
        const [address] = await trx("addresses").insert({ local_part: localPart, domain, status: "active" }).returning("id");
        await trx("address_holders").insert({ address_id: address.id, pubkey });
        return address.id as number;
      });
      res.status(201).json({ id, pubkey, nip05: localPart, domain, wkd_hash: null, pgp_pubkey_b64: null });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "This address is already taken." });
      fail(res, error, "create nip05");
    }
  });

  // ---------------------------------------------------------------- public

  router.get("/api/domains/check", ...pre, async (req, res) => {
    try {
      const address = single(req.query.address)?.trim();
      const parts = address ? parseAddress(address) : null;
      if (!parts) return res.status(400).json({ error: "Query parameter 'address' is required" });
      // A name held for someone's open invoice is not available either.
      const taken =
        (await resolveAddress(db, parts.localPart, parts.domain)) ||
        (await reservedByOther(db, parts.localPart, parts.domain));
      res.json({ available: !taken });
    } catch (error) {
      fail(res, error, "check address");
    }
  });

  router.get("/api/domains/served", ...pre, async (req, res) => {
    try {
      const domain = normalizeDomain(String(req.query.domain ?? ""));
      if (!domain) return res.status(400).json({ error: "Query parameter 'domain' is required" });
      if (config.platformDomains.includes(domain)) return res.json({ served: true, platform: true });
      const record = await db("domains").where({ domain }).first("status");
      res.json({ served: record?.status === "active", platform: false });
    } catch (error) {
      fail(res, error, "check domain served");
    }
  });

  router.get("/api/nip-05/get-pubkey/:nip05", ...pre, async (req, res) => {
    try {
      const raw = String(req.params.nip05);
      const parts = parseAddress(raw);
      const found = parts
        ? await resolveAddress(db, parts.localPart, parts.domain)
        : await resolveOnAnyDomain(db, raw.toLowerCase());
      if (!found) return res.status(404).json({ error: "NIP-05 not found" });
      res.json({ pubkey: found.pubkey, nip05: `${found.localPart}@${found.domain}` });
    } catch (error) {
      fail(res, error, "get pubkey");
    }
  });

  router.get("/api/wkd/policy", ...pre, (_req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.status(200).send("auth-submit\n");
  });

  const serveWkd: express.RequestHandler = async (req, res) => {
    try {
      const forwarded = single(req.headers["x-forwarded-host"]);
      const domain = (forwarded ? forwarded.split(",")[0].trim() : mailDomain).toLowerCase();
      if (!domain) return res.status(404).end();
      const row = await db("addresses")
        .where({ wkd_hash: req.params.hash, domain, status: "active" })
        .whereNotNull("pgp_pubkey_b64")
        .first("pgp_pubkey_b64");
      if (!row) return res.status(404).end();
      res.setHeader("Content-Type", "application/octet-stream");
      if (req.method === "HEAD") return res.status(200).end();
      res.send(Buffer.from(row.pgp_pubkey_b64, "base64"));
    } catch (error) {
      console.error("mail-service: WKD serve failed:", error);
      res.status(500).end();
    }
  };
  router.get("/api/wkd/hu/:hash", ...pre, serveWkd);
  router.head("/api/wkd/hu/:hash", ...pre, serveWkd);

  // ----------------------------------------------------- authenticated reads

  router.get("/api/nip-05/get-nip05", ...pre, auth, async (_req, res) => {
    try {
      const rows = await heldNip05Rows(db, res.locals.pubkey);
      if (rows.length === 0) return res.status(404).json({ error: "NIP-05 not found" });
      res.json(rows.map(({ _id, ...row }) => row));
    } catch (error) {
      fail(res, error, "get nip05");
    }
  });

  router.get("/api/domains/mine", ...pre, auth, async (_req, res) => {
    try {
      const owner: string = res.locals.pubkey;
      const [domains, seats] = await Promise.all([
        db("domains").where({ owner_pubkey: owner }).orderBy("id").select<DomainRow[]>("*"),
        ownerSeats(db, owner),
      ]);
      res.json({
        domains: domains.map((d) => ({
          ...domainJson(d),
          seat_pool: { total: seats.total, used: seats.used, available: seats.available, domain_used: Number(d.seats_used ?? 0) },
        })),
        seats,
      });
    } catch (error) {
      fail(res, error, "list my domains");
    }
  });

  router.get("/api/workspace/seats", ...pre, auth, async (_req, res) => {
    try {
      res.json(await ownerSeats(db, res.locals.pubkey));
    } catch (error) {
      fail(res, error, "get workspace seats");
    }
  });

  router.get("/api/domains/:domain/dns", ...pre, auth, async (req, res) => {
    try {
      const domain = await owned(req);
      res.json({
        domain: domain.domain,
        status: domain.status,
        verified_at: domain.verified_at ?? null,
        dns: buildDnsRecords({
          domain: domain.domain,
          dnsToken: domain.dns_token ?? "<rotate a token>",
          dkimTxtValue: await getDkimDnsValue(domain.domain),
          mailHost: config.mailHost,
        }),
      });
    } catch (error) {
      fail(res, error, "get domain DNS");
    }
  });

  router.get("/api/domains/:domain/members", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const [members, seats] = await Promise.all([listMembers(db, domain), domainSeats(db, domain.id)]);
      res.json({ domain: domain.domain, members, seats });
    } catch (error) {
      fail(res, error, "list members");
    }
  });

  // ---------------------------------------------------- authenticated writes

  router.post("/api/domains/:domain/members", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const caller: string = res.locals.pubkey;
      const pubkey = String(req.body?.pubkey ?? "").trim().toLowerCase();
      const localPart = String(req.body?.name ?? "").trim().toLowerCase();
      const role = req.body?.role === "admin" ? "admin" : "member";

      if (!PUBKEY_RE.test(pubkey)) throw new Refuse(400, { error: "A valid hex pubkey is required" });
      if (!localPart || !/^[a-z0-9._-]+$/.test(localPart)) {
        throw new Refuse(400, { error: "A valid local part (a-z, 0-9, . _ -) is required" });
      }
      if (npubLocalPartMismatch(localPart, pubkey)) throw new Refuse(400, { error: NPUB_ADDRESS_MISMATCH });
      if (domain.status !== "active") {
        throw new Refuse(400, { error: `Domain is ${domain.status}; verify it before assigning addresses` });
      }
      if (await resolveAddress(db, localPart, domain.domain)) throw new Refuse(409, { error: "Address is already taken" });

      // Seat, address, member and link in one transaction: a failure anywhere
      // (including losing a race for the name) gives the seat back.
      await db.transaction(async (trx) => {
        const seat = await consumeSeat(trx, domain.id);
        if (seat === "full") throw new Refuse(402, { error: "No seats available", code: "seats_exhausted" });
        if (seat === "no-domain") throw new Refuse(404, { error: "Domain not found" });

        const [address] = await trx("addresses")
          .insert({ local_part: localPart, domain: domain.domain, domain_id: domain.id, status: "active" })
          .returning("id");

        const existing = await memberOf(trx, domain.id, pubkey);
        let memberId: number;
        if (existing) {
          memberId = existing.id;
          if (existing.status !== "active" || existing.address_id == null) {
            await trx("workspace_members")
              .where({ id: existing.id })
              .update({
                address_id: existing.address_id ?? address.id,
                status: "active",
                claimed_at: trx.fn.now(),
                updated_at: trx.fn.now(),
              });
          }
          if (role === "admin") {
            await trx("workspace_members").where({ id: existing.id }).update({ role, updated_at: trx.fn.now() });
          }
        } else {
          const [created] = await trx("workspace_members")
            .insert({
              domain_id: domain.id,
              pubkey,
              role,
              status: "active",
              address_id: address.id,
              invited_by: caller,
              claimed_at: trx.fn.now(),
            })
            .returning("id");
          memberId = created.id;
        }
        await trx("address_holders").insert({
          address_id: address.id,
          pubkey,
          member_id: memberId,
          status: "active",
          claimed_at: trx.fn.now(),
        });
      });

      await grantsFor(domain.owner_pubkey, pubkey);
      res.status(201).json({ address: `${localPart}@${domain.domain}`, pubkey, role, seats: await domainSeats(db, domain.id) });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "Address is already taken" });
      fail(res, error, "assign member");
    }
  });

  router.delete("/api/domains/:domain/members/:pubkey", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const pubkey = String(req.params.pubkey ?? "").trim().toLowerCase();
      if (!PUBKEY_RE.test(pubkey)) throw new Refuse(400, { error: "A valid hex pubkey is required" });
      if (pubkey === domain.owner_pubkey) throw new Refuse(400, { error: "Cannot revoke the domain owner" });
      const member = await memberOf(db, domain.id, pubkey);
      if (!member || member.status === "revoked") throw new Refuse(404, { error: "Member not found" });

      await db.transaction(async (trx) => {
        const held: Array<{ id: number; address_id: number }> = await trx("address_holders")
          .where({ member_id: member.id })
          .whereNot("status", "revoked")
          .select("id", "address_id");
        if (held.length) {
          await trx("address_holders")
            .whereIn("id", held.map((h) => h.id))
            .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
          await trx("addresses")
            .whereIn("id", held.map((h) => h.address_id))
            .where("status", "active")
            .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        }
        await trx("workspace_members")
          .where({ id: member.id })
          .update({ status: "revoked", address_id: null, revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        await releaseSeats(trx, domain.id, held.length);
      });

      await grantsFor(domain.owner_pubkey, pubkey);
      res.json({ pubkey, seats: await domainSeats(db, domain.id) });
    } catch (error) {
      fail(res, error, "revoke member");
    }
  });

  router.delete("/api/domains/:domain/addresses/:nip05Id", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const lookup = idLookup(req.params.nip05Id, "legacy_nip05_id");
      if (!lookup) throw new Refuse(400, { error: "A valid address id is required" });

      const link = await db("address_holders as h")
        .join("addresses as a", "a.id", "h.address_id")
        .join("workspace_members as m", "m.id", "h.member_id")
        .where(`a.${lookup.column}`, lookup.value)
        .where("m.domain_id", domain.id)
        .whereNot("m.status", "revoked")
        .whereNot("h.status", "revoked")
        .first("h.id", "h.address_id", "m.pubkey");
      if (!link) throw new Refuse(404, { error: "Address not found" });
      if (link.pubkey === domain.owner_pubkey) throw new Refuse(400, { error: "Cannot revoke the owner's address" });

      await db.transaction(async (trx) => {
        const changed = await trx("address_holders")
          .where({ id: link.id })
          .whereNot("status", "revoked")
          .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        await trx("addresses")
          .where({ id: link.address_id, status: "active" })
          .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        if (changed > 0) await releaseSeats(trx, domain.id, changed);
      });

      await grantsFor(domain.owner_pubkey, link.pubkey);
      res.json({ nip05_id: Number(req.params.nip05Id), seats: await domainSeats(db, domain.id) });
    } catch (error) {
      fail(res, error, "revoke address");
    }
  });

  router.post("/api/domains", ...pre, auth, async (req, res) => {
    try {
      const caller: string = res.locals.pubkey;
      const name = normalizeDomain(String(req.body?.domain ?? ""));
      if (!name || !name.includes(".")) throw new Refuse(400, { error: "A valid domain is required" });

      const existing = await domainByName(db, name);
      if (existing && existing.status !== "pending") throw new Refuse(409, { error: "Domain is already registered" });

      if (existing) {
        // Take over an unverified claim: the previous claimant proved nothing.
        const token = newDnsToken();
        await db.transaction(async (trx) => {
          if (existing.owner_pubkey !== caller) {
            const previous = await trx("workspace_members")
              .where({ domain_id: existing.id, pubkey: existing.owner_pubkey })
              .first("id", "legacy_id");
            if (previous) {
              await recordTombstone(trx, "domain_members", exposeId(previous.legacy_id, previous.id));
              await trx("workspace_members").where({ id: previous.id }).del();
            }
          }
          // A takeover is a new claim: the old claimant's counters must not
          // seed the new owner's pool.
          await trx("domains")
            .where({ id: existing.id })
            .update({ owner_pubkey: caller, seats_total: 0, seats_used: 0, dns_token: token, updated_at: trx.fn.now() });
          await trx("workspace_members")
            .insert({ domain_id: existing.id, pubkey: caller, role: "owner", status: "active" })
            .onConflict(["domain_id", "pubkey"])
            .ignore();
        });
        const refreshed = (await domainByName(db, name))!;
        return res.status(200).json({
          ...domainJson(refreshed),
          dns: buildDnsRecords({ domain: name, dnsToken: token, mailHost: config.mailHost }),
        });
      }

      const record = await db.transaction(async (trx) => {
        const [row] = await trx("domains")
          .insert({ domain: name, owner_pubkey: caller, status: "pending", dns_token: newDnsToken() })
          .returning("*");
        await trx("workspace_members").insert({ domain_id: row.id, pubkey: caller, role: "owner", status: "active" });
        return row as DomainRow;
      });
      res.status(201).json({
        ...domainJson(record),
        dns: buildDnsRecords({ domain: record.domain, dnsToken: record.dns_token!, mailHost: config.mailHost }),
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ error: "Domain is already registered" });
      }
      fail(res, error, "create domain");
    }
  });

  router.delete("/api/domains/:domain", ...pre, auth, async (req, res) => {
    try {
      const domain = await owned(req);
      const members = await listMembers(db, domain);
      if (members.some((m) => m.nip05_id != null)) {
        throw new Refuse(409, { error: "This domain still has addresses assigned. Revoke them before deleting it." });
      }
      await db.transaction(async (trx) => {
        // Store the pool while this domain's counters still exist: seeded
        // after the delete, the owner would lose the seats counted here.
        await ensurePool(trx, domain.owner_pubkey);
        await recordTombstone(trx, "domains", exposeId(domain.legacy_id, domain.id));
        await trx("domains").where({ id: domain.id }).del();
        await recountOwnerSeats(trx, domain.owner_pubkey);
      });
      const exposed = exposeId(domain.legacy_id, domain.id);
      for (const m of members) await grantsFor(domain.owner_pubkey, m.pubkey, [exposed]);
      res.json({ deleted: domain.domain });
    } catch (error) {
      fail(res, error, "remove domain");
    }
  });

  router.post("/api/domains/:domain/verify", ...pre, auth, async (req, res) => {
    try {
      const domain = await owned(req);
      const outcome = await verifyDomain(db, domain, deps.resolveTxt, mailDomain);
      // Not verified yet is a result (400); a resolver failure is retryable (503).
      res.status(outcome.status === "verified" ? 200 : outcome.status === "error" ? 503 : 400).json(outcome);
    } catch (error) {
      fail(res, error, "verify domain");
    }
  });

  router.post("/api/domains/:domain/rotate-token", ...pre, auth, async (req, res) => {
    try {
      const domain = await owned(req);
      const token = newDnsToken();
      await db("domains").where({ id: domain.id }).update({ dns_token: token, updated_at: db.fn.now() });
      res.json({ domain: domain.domain, dns: buildDnsRecords({ domain: domain.domain, dnsToken: token, mailHost: config.mailHost }) });
    } catch (error) {
      fail(res, error, "rotate domain token");
    }
  });

  router.put("/api/wkd", ...pre, auth, async (req, res) => {
    try {
      const { address, publicKeyB64 } = (req.body ?? {}) as { address?: string; publicKeyB64?: string };
      if (!address || !publicKeyB64) throw new Refuse(400, { error: "Missing address or publicKeyB64" });
      const at = address.indexOf("@");
      if (at <= 0) throw new Refuse(400, { error: "Invalid address" });
      const localPart = address.slice(0, at).toLowerCase();
      const domain = address.slice(at + 1).toLowerCase();

      // Ownership is the row the caller holds; the key is written to that row only.
      const target = (await heldNip05Rows(db, res.locals.pubkey)).find(
        (r) => r.nip05 === localPart && r.domain === domain,
      );
      if (!target) throw new Refuse(403, { error: "You do not own this address" });
      if (publicKeyB64.length > 100_000) throw new Refuse(413, { error: "Key too large" });

      await db("addresses")
        .where({ id: target._id })
        .update({ wkd_hash: wkdHash(localPart), pgp_pubkey_b64: publicKeyB64, updated_at: db.fn.now() });
      res.status(200).json({ published: true, wkdHash: wkdHash(localPart) });
    } catch (error) {
      fail(res, error, "publish WKD key");
    }
  });

  router.use(internalRouter(db, config));
  router.use(mailRouter(db, config, pre));

  return router;
}
