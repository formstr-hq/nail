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
import {
  consumeAddressCredit,
  consumeMemberSeat,
  domainEntitlements,
  domainSeats,
  ownerSeats,
  syncDomainCounters,
  termActive,
} from "./seats.js";
import { domainGrantPrefix, reconcileMemberGrants, type StorageClient } from "./storage.js";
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
  term_started_at: Date | null;
  term_expires_at: Date | null;
  member_seats_total: number;
  address_pack_credits: number;
}

/** A domain as the backend returns its row, plus the term. */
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
    member_seats_total: d.member_seats_total,
    address_pack_credits: d.address_pack_credits,
    term: {
      started_at: d.term_started_at ?? null,
      expires_at: d.term_expires_at ?? null,
      active: termActive(d.term_expires_at),
    },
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
    .select(
      "h.id",
      "h.legacy_link_id",
      "h.member_id",
      "h.status",
      "h.is_public",
      "a.id as a_id",
      "a.legacy_nip05_id",
      "a.local_part",
    );

  // Every holder of every address shown, not only the member whose row this
  // is. A shared address appears under each of its holders.
  const addressIds = [...new Set(links.map((l) => l.a_id as number))];
  const holderRows =
    addressIds.length === 0
      ? []
      : await db("address_holders as h")
          .whereIn("h.address_id", addressIds)
          .whereNot("h.status", "revoked")
          .orderBy("h.is_public", "desc")
          .orderBy("h.created_at", "asc")
          .orderBy("h.id", "asc")
          .select("h.id", "h.legacy_link_id", "h.address_id", "h.pubkey", "h.is_public");

  const holdersByAddress = new Map<number, Array<{ id: number; pubkey: string; is_public: boolean }>>();
  for (const h of holderRows) {
    const list = holdersByAddress.get(h.address_id) ?? [];
    list.push({
      id: exposeId(h.legacy_link_id, h.id),
      pubkey: h.pubkey,
      is_public: Boolean(h.is_public),
    });
    holdersByAddress.set(h.address_id, list);
  }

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
          is_public: Boolean(l.is_public),
          holders: holdersByAddress.get(l.a_id) ?? [],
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
  const grantsFor = (owner: string, member: string, hintDomainId?: number, extraPrefixes: string[] = []) =>
    reconcileMemberGrants(db, deps.storage, owner, member, { hintDomainId, extraPrefixes }).catch((error) =>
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
          await recordTombstone(trx, "domains", exposeId(domain.legacy_id, domain.id));
          await trx("domains").where({ id: domain.id }).del();
        });
        const prefix = domainGrantPrefix(domain.domain);
        for (const m of members) await grantsFor(domain.owner_pubkey, m.pubkey, undefined, [prefix]);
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
        await trx("address_holders").insert({ address_id: address.id, pubkey, is_public: true });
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
      const byDomain = new Map(seats.domains.map((d) => [d.domain, d]));
      res.json({
        domains: domains.map((d) => {
          const e = byDomain.get(d.domain);
          return {
            ...domainJson(d),
            ...(e
              ? {
                  term: e.term,
                  member_seats: e.member_seats,
                  addresses: e.addresses,
                  members_to_renew: e.members_to_renew,
                  seat_pool: { ...e.member_seats, domain_used: e.member_seats.used },
                }
              : {}),
          };
        }),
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
      const requestedRole = String(req.body?.role ?? "member");
      const role = requestedRole === "owner" ? "owner" : requestedRole === "admin" ? "admin" : "member";

      if (!PUBKEY_RE.test(pubkey)) throw new Refuse(400, { error: "A valid hex pubkey is required" });
      if (!localPart || !/^[a-z0-9._-]+$/.test(localPart)) {
        throw new Refuse(400, { error: "A valid local part (a-z, 0-9, . _ -) is required" });
      }
      if (npubLocalPartMismatch(localPart, pubkey)) throw new Refuse(400, { error: NPUB_ADDRESS_MISMATCH });
      if (domain.status !== "active") {
        throw new Refuse(400, { error: `Domain is ${domain.status}; verify it before assigning addresses` });
      }
      if (!termActive(domain.term_expires_at)) {
        throw new Refuse(402, { error: "This domain's term is not active", code: "term_expired" });
      }
      if (await resolveAddress(db, localPart, domain.domain)) throw new Refuse(409, { error: "Address is already taken" });

      // Seat, address, member and link in one transaction. The domain row is
      // locked, so two assignments cannot both pass the last seat or credit.
      await db.transaction(async (trx) => {
        const existing = await memberOf(trx, domain.id, pubkey);
        if (existing && existing.status === "invited" && existing.order_ref) {
          throw new Refuse(409, { error: "This member has a pending payment", code: "payment_pending" });
        }
        if (!existing || existing.status !== "active") {
          const seat = await consumeMemberSeat(trx, domain.id);
          if (seat === "full") throw new Refuse(402, { error: "No member seats available", code: "member_seats_exhausted" });
          if (seat === "no-term") throw new Refuse(402, { error: "This domain's term is not active", code: "term_expired" });
          if (seat === "no-domain") throw new Refuse(404, { error: "Domain not found" });
        }

        const credit = await consumeAddressCredit(trx, domain.id);
        if (credit === "full") throw new Refuse(402, { error: "No address credits available", code: "address_credits_exhausted" });
        if (credit === "no-term") throw new Refuse(402, { error: "This domain's term is not active", code: "term_expired" });
        if (credit === "no-domain") throw new Refuse(404, { error: "Domain not found" });

        const [address] = await trx("addresses")
          .insert({ local_part: localPart, domain: domain.domain, domain_id: domain.id, status: "active" })
          .returning("id");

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
                order_ref: null,
                reserved_until: null,
                updated_at: trx.fn.now(),
              });
          }
          if (role !== "member") {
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
          is_public: true,
          claimed_at: trx.fn.now(),
        });
        await syncDomainCounters(trx, domain.id);
      });

      await grantsFor(domain.owner_pubkey, pubkey, domain.id);
      res.status(201).json({
        address: `${localPart}@${domain.domain}`,
        pubkey,
        role,
        seats: await domainSeats(db, domain.id),
      });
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
      const member = await memberOf(db, domain.id, pubkey);
      if (!member || member.status === "revoked") throw new Refuse(404, { error: "Member not found" });

      const oldOwner = domain.owner_pubkey;
      let newOwner = oldOwner;

      await db.transaction(async (trx) => {
        const current = await trx("workspace_members").where({ id: member.id }).first();
        if (!current || current.status === "revoked") throw new Refuse(404, { error: "Member not found" });

        if (current.role === "owner") {
          const owners: Array<{ id: number; pubkey: string }> = await trx("workspace_members")
            .where({ domain_id: domain.id, role: "owner", status: "active" })
            .select("id", "pubkey");
          const others = owners.filter((o) => o.id !== current.id);
          if (others.length === 0) throw new Refuse(400, { error: "Cannot revoke the last owner" });
          // Keep `domains.owner_pubkey` pointing at a real owner. It remains
          // the registrant and billing contact for domain-level actions.
          if (pubkey === oldOwner) {
            newOwner = others[0].pubkey;
            await trx("domains")
              .where({ id: domain.id })
              .update({ owner_pubkey: newOwner, updated_at: trx.fn.now() });
          }
        }

        const held: Array<{ id: number; address_id: number }> = await trx("address_holders")
          .where({ member_id: member.id })
          .whereNot("status", "revoked")
          .select("id", "address_id");
        if (held.length) {
          await trx("address_holders")
            .whereIn("id", held.map((h) => h.id))
            .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });

          // An address survives while any other holder remains. A shared
          // address is not taken away from the remaining members.
          const addressIds = [...new Set(held.map((h) => h.address_id))];
          const remaining = await trx("address_holders")
            .whereIn("address_id", addressIds)
            .where("status", "active")
            .select("address_id");
          const stillHeld = new Set(remaining.map((h) => h.address_id as number));
          const lost = addressIds.filter((id) => !stillHeld.has(id));
          if (lost.length) {
            await trx("addresses")
              .whereIn("id", lost)
              .where("status", "active")
              .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
          }
          // If the removed member was the public NIP-05 identity of an address
          // that still has holders, promote the oldest remaining holder.
          for (const addressId of addressIds.filter((id) => stillHeld.has(id))) {
            const active: Array<{ id: number; is_public: boolean }> = await trx("address_holders")
              .where({ address_id: addressId, status: "active" })
              .orderBy("created_at")
              .orderBy("id")
              .select("id", "is_public");
            if (!active.some((h) => h.is_public) && active.length > 0) {
              await trx("address_holders")
                .where({ id: active[0].id })
                .update({ is_public: true, updated_at: trx.fn.now() });
            }
          }
        }

        await trx("workspace_members")
          .where({ id: member.id })
          .update({
            status: "revoked",
            address_id: null,
            order_ref: null,
            reserved_until: null,
            revoked_at: trx.fn.now(),
            updated_at: trx.fn.now(),
          });
        await syncDomainCounters(trx, domain.id);
      });

      const extra = newOwner !== oldOwner ? [`workspace:owner:${oldOwner}:`] : [];
      await grantsFor(newOwner, pubkey, domain.id, extra);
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

      const address = await db("addresses")
        .where({ domain_id: domain.id, status: "active" })
        .where(lookup.column, lookup.value)
        .first("id", "legacy_nip05_id");
      if (!address) throw new Refuse(404, { error: "Address not found" });

      await db.transaction(async (trx) => {
        await trx("address_holders")
          .where({ address_id: address.id, status: "active" })
          .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        await trx("addresses")
          .where({ id: address.id, status: "active" })
          .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        await syncDomainCounters(trx, domain.id);
      });

      res.json({ nip05_id: exposeId(address.legacy_nip05_id, address.id), seats: await domainSeats(db, domain.id) });
    } catch (error) {
      fail(res, error, "revoke address");
    }
  });

  // Create an address with one or more holders. The first holder is the
  // public NIP-05 identity. This uses one address credit; adding a second
  // holder to it later is free.
  router.post("/api/domains/:domain/addresses", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const localPart = String(req.body?.name ?? req.body?.local_part ?? "").trim().toLowerCase();
      const raw = req.body?.pubkeys ?? (req.body?.pubkey != null ? [req.body.pubkey] : []);
      const pubkeys = [...new Set((Array.isArray(raw) ? raw : []).map((p: unknown) => String(p ?? "").trim().toLowerCase()))];

      if (!localPart || !/^[a-z0-9._-]+$/.test(localPart)) {
        throw new Refuse(400, { error: "A valid local part (a-z, 0-9, . _ -) is required" });
      }
      if (pubkeys.length === 0) throw new Refuse(400, { error: "At least one holder is required" });
      if (pubkeys.some((p) => !PUBKEY_RE.test(p))) throw new Refuse(400, { error: "A valid hex pubkey is required" });
      if (pubkeys.some((p) => npubLocalPartMismatch(localPart, p))) throw new Refuse(400, { error: NPUB_ADDRESS_MISMATCH });
      if (domain.status !== "active") {
        throw new Refuse(400, { error: `Domain is ${domain.status}; verify it before assigning addresses` });
      }
      if (!termActive(domain.term_expires_at)) {
        throw new Refuse(402, { error: "This domain's term is not active", code: "term_expired" });
      }
      if (await resolveAddress(db, localPart, domain.domain)) throw new Refuse(409, { error: "Address is already taken" });

      const members: Array<{ id: number; pubkey: string }> = await db("workspace_members")
        .where({ domain_id: domain.id, status: "active" })
        .whereIn("pubkey", pubkeys)
        .select("id", "pubkey");
      if (members.length !== pubkeys.length) {
        throw new Refuse(400, { error: "Every holder must be an active member of this domain" });
      }
      const memberByPubkey = new Map(members.map((m) => [m.pubkey, m.id]));

      await db.transaction(async (trx) => {
        const credit = await consumeAddressCredit(trx, domain.id);
        if (credit === "full") throw new Refuse(402, { error: "No address credits available", code: "address_credits_exhausted" });
        if (credit === "no-term") throw new Refuse(402, { error: "This domain's term is not active", code: "term_expired" });
        if (credit === "no-domain") throw new Refuse(404, { error: "Domain not found" });

        const [address] = await trx("addresses")
          .insert({ local_part: localPart, domain: domain.domain, domain_id: domain.id, status: "active" })
          .returning("id");
        for (const [index, pubkey] of pubkeys.entries()) {
          await trx("address_holders").insert({
            address_id: address.id,
            pubkey,
            member_id: memberByPubkey.get(pubkey),
            status: "active",
            is_public: index === 0,
            claimed_at: trx.fn.now(),
          });
        }
        await syncDomainCounters(trx, domain.id);
      });

      res.status(201).json({
        address: `${localPart}@${domain.domain}`,
        holders: pubkeys.map((pubkey, index) => ({ pubkey, is_public: index === 0 })),
        seats: await domainSeats(db, domain.id),
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "Address is already taken" });
      fail(res, error, "create address");
    }
  });

  // Attach an existing member to an existing address. No seat or credit is
  // consumed; the address already has both.
  router.post("/api/domains/:domain/addresses/:nip05Id/holders", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const lookup = idLookup(req.params.nip05Id, "legacy_nip05_id");
      if (!lookup) throw new Refuse(400, { error: "A valid address id is required" });
      const pubkey = String(req.body?.pubkey ?? "").trim().toLowerCase();
      if (!PUBKEY_RE.test(pubkey)) throw new Refuse(400, { error: "A valid hex pubkey is required" });
      if (!termActive(domain.term_expires_at)) {
        throw new Refuse(402, { error: "This domain's term is not active", code: "term_expired" });
      }

      const address = await db("addresses")
        .where({ domain_id: domain.id, status: "active" })
        .where(lookup.column, lookup.value)
        .first("id", "local_part", "legacy_nip05_id");
      if (!address) throw new Refuse(404, { error: "Address not found" });
      if (npubLocalPartMismatch(address.local_part, pubkey)) throw new Refuse(400, { error: NPUB_ADDRESS_MISMATCH });

      const member = await memberOf(db, domain.id, pubkey);
      if (!member || member.status !== "active") {
        throw new Refuse(400, { error: "Holder must be an active member of this domain" });
      }
      const existing = await db("address_holders")
        .where({ address_id: address.id, pubkey, status: "active" })
        .first("id");
      if (!existing) {
        await db("address_holders").insert({
          address_id: address.id,
          pubkey,
          member_id: member.id,
          status: "active",
          is_public: false,
          claimed_at: db.fn.now(),
        });
      }

      const holders = await db("address_holders")
        .where({ address_id: address.id, status: "active" })
        .orderBy("is_public", "desc")
        .orderBy("id")
        .select("pubkey", "is_public");
      res.status(201).json({
        address: `${address.local_part}@${domain.domain}`,
        holders: holders.map((h) => ({ pubkey: h.pubkey, is_public: Boolean(h.is_public) })),
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "This npub already holds the address" });
      fail(res, error, "add address holder");
    }
  });

  // Remove one holder. The address survives while another holder remains;
  // removing the last one revokes the address and frees its credit.
  router.delete("/api/domains/:domain/addresses/:nip05Id/holders/:pubkey", ...pre, auth, async (req, res) => {
    try {
      const domain = await manageable(req);
      const lookup = idLookup(req.params.nip05Id, "legacy_nip05_id");
      if (!lookup) throw new Refuse(400, { error: "A valid address id is required" });
      const pubkey = String(req.params.pubkey ?? "").trim().toLowerCase();
      if (!PUBKEY_RE.test(pubkey)) throw new Refuse(400, { error: "A valid hex pubkey is required" });

      const address = await db("addresses")
        .where({ domain_id: domain.id, status: "active" })
        .where(lookup.column, lookup.value)
        .first("id", "local_part", "legacy_nip05_id");
      if (!address) throw new Refuse(404, { error: "Address not found" });
      const holder = await db("address_holders")
        .where({ address_id: address.id, pubkey, status: "active" })
        .first("id", "is_public");
      if (!holder) throw new Refuse(404, { error: "Holder not found" });

      await db.transaction(async (trx) => {
        await trx("address_holders")
          .where({ id: holder.id })
          .update({ status: "revoked", is_public: false, revoked_at: trx.fn.now(), updated_at: trx.fn.now() });

        const remaining: Array<{ id: number; is_public: boolean }> = await trx("address_holders")
          .where({ address_id: address.id, status: "active" })
          .orderBy("created_at")
          .orderBy("id")
          .select("id", "is_public");

        if (remaining.length === 0) {
          await trx("addresses")
            .where({ id: address.id, status: "active" })
            .update({ status: "revoked", revoked_at: trx.fn.now(), updated_at: trx.fn.now() });
        } else if (holder.is_public) {
          // Keep one public identity for NIP-05 and WKD.
          await trx("address_holders")
            .where({ id: remaining[0].id })
            .update({ is_public: true, updated_at: trx.fn.now() });
        }
        await syncDomainCounters(trx, domain.id);
      });

      const holders = await db("address_holders")
        .where({ address_id: address.id, status: "active" })
        .orderBy("is_public", "desc")
        .orderBy("id")
        .select("pubkey", "is_public");
      res.json({
        address: `${address.local_part}@${domain.domain}`,
        revoked: holders.length === 0,
        holders: holders.map((h) => ({ pubkey: h.pubkey, is_public: Boolean(h.is_public) })),
        seats: await domainSeats(db, domain.id),
      });
    } catch (error) {
      fail(res, error, "remove address holder");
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
          // A takeover is a new claim: the old claimant's seats, credits and
          // term must not carry over.
          await trx("domains")
            .where({ id: existing.id })
            .update({
              owner_pubkey: caller,
              seats_total: 0,
              seats_used: 0,
              member_seats_total: 0,
              address_pack_credits: 0,
              term_started_at: null,
              term_expires_at: null,
              dns_token: token,
              updated_at: trx.fn.now(),
            });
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
      const liveAddress = await db("addresses").where({ domain_id: domain.id, status: "active" }).first("id");
      if (liveAddress) {
        throw new Refuse(409, { error: "This domain still has addresses assigned. Revoke them before deleting it." });
      }
      await db.transaction(async (trx) => {
        await recordTombstone(trx, "domains", exposeId(domain.legacy_id, domain.id));
        await trx("domains").where({ id: domain.id }).del();
      });
      const prefix = domainGrantPrefix(domain.domain);
      for (const m of members) await grantsFor(domain.owner_pubkey, m.pubkey, undefined, [prefix]);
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
      // A shared address has one NIP-05 identity. Only that holder may publish
      // or rotate the public key; the other holders still receive mail.
      const publicIdentity = await resolveAddress(db, localPart, domain);
      if (!publicIdentity || publicIdentity.pubkey !== res.locals.pubkey) {
        throw new Refuse(403, { error: "Only the public holder can publish this address's key" });
      }
      if (publicKeyB64.length > 100_000) throw new Refuse(413, { error: "Key too large" });

      await db("addresses")
        .where({ id: target._id })
        .update({ wkd_hash: wkdHash(localPart), pgp_pubkey_b64: publicKeyB64, updated_at: db.fn.now() });
      res.status(200).json({ published: true, wkdHash: wkdHash(localPart) });
    } catch (error) {
      fail(res, error, "publish WKD key");
    }
  });

  router.use(internalRouter(db, config, { storage: deps.storage }));
  router.use(mailRouter(db, config, pre));

  return router;
}
