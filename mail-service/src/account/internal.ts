import { timingSafeEqual } from "node:crypto";
import express from "express";
import type { Knex } from "knex";
import { nip19 } from "nostr-tools";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { resolveAddress } from "../repo.js";
import { domainEntitlements, syncDomainCounters, termActive } from "./seats.js";
import { exposeId, idLookup } from "./ids.js";
import { reconcileMemberGrants, type StorageClient } from "./storage.js";

/**
 * The backend's handoff into the mail service (it keeps payments; the mail
 * service owns what a payment buys). Bearer-key protected (INTERNAL_KEY), not
 * reachable without it. Every call is keyed by the backend's order reference
 * and safe to repeat — the backend delivers from an outbox and retries.
 *
 *   POST /internal/names/reserve     hold a name for an order
 *   POST /internal/names/release     the order can no longer be paid: let the name go
 *   POST /internal/fulfil/name       a paid name: create it (or confirm it)
 *   POST /internal/fulfil/seats      a legacy seat pack: add member seats
 *   POST /internal/domains/:domain/term      first payment or extension
 *   POST /internal/members/reserve           hold a member seat for a pro-rata order
 *   POST /internal/members                   a paid member seat
 *   POST /internal/members/release           the pro-rata order can no longer be paid
 *   POST /internal/address-packs             a paid address pack
 *   GET  /internal/domains/:domain/quote     term and counts for a pro-rata quote
 *   GET  /internal/addresses                  held addresses of a pubkey (backend views)
 *   GET  /internal/domains/:domain            a domain and its entitlements
 */

const PUBKEY_RE = /^[0-9a-f]{64}$/;

/** A live reservation of this name by another order, if any. */
export async function reservedByOther(db: Db, localPart: string, domain: string, orderRef?: string): Promise<boolean> {
  const q = db("name_reservations")
    .where({ local_part: localPart, domain })
    .whereNull("consumed_at")
    .whereNull("released_at");
  if (orderRef) q.whereNot({ order_ref: orderRef });
  return Boolean(await q.first("id"));
}

function npubMismatch(localPart: string, pubkey: string): boolean {
  if (!localPart.startsWith("npub1")) return false;
  try {
    const decoded = nip19.decode(localPart.split("+")[0]);
    return decoded.type !== "npub" || decoded.data !== pubkey;
  } catch {
    return true;
  }
}

/** Held addresses of a pubkey, as the backend's `nip05` rows. */
export async function heldNip05Rows(db: Db, pubkey: string) {
  const rows = await db("addresses as a")
    .join("address_holders as h", function () {
      this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
    })
    .where({ "a.status": "active", "h.pubkey": pubkey })
    .orderByRaw("coalesce(a.legacy_nip05_id, a.id)")
    .select("a.id", "a.legacy_nip05_id", "a.local_part", "a.domain", "a.wkd_hash", "a.pgp_pubkey_b64");
  return rows.map((r) => ({
    id: exposeId(r.legacy_nip05_id, r.id),
    pubkey,
    nip05: r.local_part as string,
    domain: r.domain as string,
    wkd_hash: r.wkd_hash as string | null,
    pgp_pubkey_b64: r.pgp_pubkey_b64 as string | null,
    _id: r.id as number,
  }));
}

function normalizeDomain(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
}

function normalizePubkey(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(new Date(value).getTime());
}

export function internalRouter(
  db: Knex,
  config: Config,
  deps: { storage: StorageClient | null } = { storage: null },
): express.Router {
  const router = express.Router();

  const authorized: express.RequestHandler = (req, res, next) => {
    const match = /^Bearer\s+(.+)$/i.exec(req.header("authorization") ?? "");
    const given = Buffer.from(match?.[1] ?? "");
    const expected = Buffer.from(config.internalKey);
    if (!config.internalKey || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    next();
  };
  const pre = [authorized, express.json()];

  const bad = (res: express.Response, error: string) => res.status(400).json({ error });

  const domainByName = (name: string) =>
    db("domains")
      .where({ domain: name })
      .first("id", "legacy_id", "domain", "owner_pubkey", "status", "term_started_at", "term_expires_at", "member_seats_total", "address_pack_credits");

  router.post("/internal/names/reserve", ...pre, async (req, res) => {
    try {
      const { order_ref, pubkey, local_part, domain } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      if (typeof pubkey !== "string" || !PUBKEY_RE.test(pubkey)) return bad(res, "A valid hex pubkey is required");
      if (typeof local_part !== "string" || !local_part.trim()) return bad(res, "local_part is required");
      const name = local_part.trim().toLowerCase();
      const dom = normalizeDomain(domain ?? config.platformDomains[0] ?? "");

      await db.transaction(async (trx) => {
        // Serialise reservations of one name (no row to lock yet: an advisory lock on the name).
        await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [`reserve:${name}@${dom}`]);
        const existing = await trx("name_reservations").where({ order_ref }).first("local_part", "domain", "consumed_at", "released_at");
        // An order holds one name for good: asking for another is refused.
        if (existing && (existing.local_part !== name || existing.domain !== dom)) {
          throw Object.assign(new Error("order reserved another name"), { http: 409 });
        }
        // Already fulfilled: nothing left to hold.
        if (existing?.consumed_at) return;
        if (await resolveAddress(trx, name, dom)) throw Object.assign(new Error("taken"), { http: 409 });
        if (await reservedByOther(trx, name, dom, order_ref)) throw Object.assign(new Error("taken"), { http: 409 });
        if (existing) {
          // The same order again. Released meanwhile (a late payment): held
          // again, since the name is still free.
          if (existing.released_at) await trx("name_reservations").where({ order_ref }).update({ released_at: null });
          return;
        }
        await trx("name_reservations").insert({ order_ref, local_part: name, domain: dom, pubkey });
      });
      res.json({ reserved: true, address: `${name}@${dom}` });
    } catch (error) {
      if ((error as { http?: number }).http === 409) return res.status(409).json({ error: "This address is already taken." });
      console.error("mail-service: reserve failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // The backend calls this only once the order can no longer be paid; a
  // fulfilled reservation is not affected. Idempotent.
  router.post("/internal/names/release", ...pre, async (req, res) => {
    try {
      const { order_ref } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      const released = await db("name_reservations")
        .where({ order_ref })
        .whereNull("consumed_at")
        .whereNull("released_at")
        .update({ released_at: db.fn.now() });
      res.json({ released: released > 0 });
    } catch (error) {
      console.error("mail-service: release failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  router.post("/internal/fulfil/name", ...pre, async (req, res) => {
    try {
      const { order_ref, pubkey, local_part, domain } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      if (typeof pubkey !== "string" || !PUBKEY_RE.test(pubkey)) return bad(res, "A valid hex pubkey is required");
      if (typeof local_part !== "string" || !local_part.trim()) return bad(res, "local_part is required");
      const name = local_part.trim().toLowerCase();
      const dom = normalizeDomain(domain ?? config.platformDomains[0] ?? "");
      if (npubMismatch(name, pubkey)) {
        return res.status(422).json({ error: `refusing to bind npub address ${name} to a different key` });
      }

      const result = await db.transaction(async (trx) => {
        await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [`reserve:${name}@${dom}`]);
        const done = await trx("name_fulfilments as f")
          .join("addresses as a", "a.id", "f.address_id")
          .where("f.order_ref", order_ref)
          .first("a.id", "a.legacy_nip05_id", "f.outcome");
        // A replay answers with what the first delivery did.
        if (done) return { status: done.outcome as "created" | "already", id: exposeId(done.legacy_nip05_id, done.id) };

        const held = await trx("addresses as a")
          .join("address_holders as h", function () {
            this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
          })
          .where({ "a.local_part": name, "a.domain": dom, "a.status": "active" })
          .first("a.id", "a.legacy_nip05_id", "h.pubkey");
        let addressId: number;
        let legacyId: number | null = null;
        if (held) {
          // A repeat delivery for the same buyer counts as provisioned.
          if (held.pubkey !== pubkey) return { status: "taken" as const };
          addressId = held.id;
          legacyId = held.legacy_nip05_id;
        } else {
          if (await reservedByOther(trx, name, dom, order_ref)) return { status: "taken" as const };
          const [address] = await trx("addresses").insert({ local_part: name, domain: dom, status: "active" }).returning("id");
          await trx("address_holders").insert({ address_id: address.id, pubkey, is_public: true });
          addressId = address.id;
        }
        const outcome = held ? ("already" as const) : ("created" as const);
        await trx("name_fulfilments").insert({ order_ref, address_id: addressId, pubkey, outcome });
        await trx("name_reservations").where({ order_ref }).update({ consumed_at: trx.fn.now() });
        return { status: outcome, id: exposeId(legacyId, addressId) };
      });

      if (result.status === "taken") return res.status(409).json({ error: `address ${name}@${dom} is already taken` });
      res.json({ status: result.status, nip05_id: result.id, address: `${name}@${dom}` });
    } catch (error) {
      console.error("mail-service: fulfil name failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Legacy seat packs: the backend on `main` sold address seats. They become
  // member seats on the named domain. New deployments use /internal/members.
  router.post("/internal/fulfil/seats", ...pre, async (req, res) => {
    try {
      const { order_ref, owner_pubkey, seats, domain_id, domain } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      if (typeof owner_pubkey !== "string" || !PUBKEY_RE.test(owner_pubkey)) return bad(res, "A valid hex owner_pubkey is required");
      if (!Number.isInteger(seats) || seats <= 0) return bad(res, "seats must be a positive integer");

      const target = await (async () => {
        if (domain != null) return domainByName(normalizeDomain(domain));
        if (domain_id != null) {
          const lookup = idLookup(domain_id, "legacy_id");
          if (!lookup) return undefined;
          return db("domains").where(lookup.column, lookup.value).first(
            "id",
            "legacy_id",
            "domain",
            "owner_pubkey",
            "status",
            "term_started_at",
            "term_expires_at",
            "member_seats_total",
            "address_pack_credits",
          );
        }
        const owned = await db("domains").where({ owner_pubkey });
        return owned.length === 1 ? owned[0] : undefined;
      })();
      if (!target) return bad(res, "domain or domain_id is required");
      if (target.owner_pubkey !== owner_pubkey) return res.status(409).json({ error: "Domain is not owned by this pubkey" });

      const credited = await db.transaction(async (trx) => {
        const inserted = await trx("member_seat_credits")
          .insert({
            order_ref,
            domain_id: target.id,
            pubkey: owner_pubkey,
            kind: "seat_pack",
            period_start: target.term_started_at ?? trx.fn.now(),
            period_end: target.term_expires_at ?? trx.raw("now() + interval '1 year'"),
          })
          .onConflict("order_ref")
          .ignore()
          .returning("id");
        if (!inserted.length) return false;
        await trx("domains").where({ id: target.id }).increment("member_seats_total", seats).update({ updated_at: trx.fn.now() });
        await syncDomainCounters(trx, target.id);
        return true;
      });
      res.json({ credited: true, already: !credited, domain: target.domain });
    } catch (error) {
      console.error("mail-service: fulfil seats failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // First payment or a one-year extension. `period_start`/`period_end` are
  // computed by the backend; the service never shortens an existing term.
  router.post("/internal/domains/:domain/term", ...pre, async (req, res) => {
    try {
      const name = normalizeDomain(req.params.domain);
      const { order_ref, period_start, period_end, kind, member_seats_total } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      if (!isDate(period_start) || !isDate(period_end)) return bad(res, "period_start and period_end are required");
      const requestedSeats = Number(member_seats_total);
      const initialSeats =
        Number.isInteger(requestedSeats) && requestedSeats > 0 ? requestedSeats : null;

      const domain = await domainByName(name);
      if (!domain) return res.status(404).json({ error: "Domain not registered" });

      const updated = await db.transaction(async (trx) => {
        const existing = await trx("domain_term_credits").where({ order_ref }).first("domain_id", "period_start", "period_end", "kind");
        if (existing) {
          if (existing.domain_id !== domain.id) {
            throw Object.assign(new Error("order belongs to another domain"), { http: 409 });
          }
          return false;
        }

        const activeMembers = await trx("workspace_members")
          .where({ domain_id: domain.id, status: "active" })
          .count<{ count: string }[]>("id as count")
          .first();
        const used = Number(activeMembers?.count ?? 0);
        const inferred = domain.term_expires_at == null ? "onboarding" : "extension";
        const thisKind = kind === "onboarding" || kind === "extension" ? kind : inferred;

        await trx("domain_term_credits").insert({
          order_ref,
          domain_id: domain.id,
          kind: thisKind,
          period_start,
          period_end,
        });
        await trx("domains")
          .where({ id: domain.id })
          .update({
            term_started_at: domain.term_started_at ?? period_start,
            // An extension must not cut an existing term short.
            term_expires_at: trx.raw("greatest(coalesce(?, now()), ?::timestamptz)", [domain.term_expires_at, period_end]),
            member_seats_total:
              thisKind === "extension"
                ? Math.max(1, used)
                : initialSeats != null
                  ? initialSeats
                  : trx.raw("greatest(member_seats_total, 1)"),
            updated_at: trx.fn.now(),
          });

        // The owner is a member like any other; the first payment activates
        // their seat. A domain always has an owner membership row.
        const owner = await trx("workspace_members")
          .where({ domain_id: domain.id, pubkey: domain.owner_pubkey })
          .first("id", "status");
        if (!owner) {
          await trx("workspace_members").insert({
            domain_id: domain.id,
            pubkey: domain.owner_pubkey,
            role: "owner",
            status: "active",
            claimed_at: trx.fn.now(),
          });
        } else if (owner.status === "revoked") {
          await trx("workspace_members")
            .where({ id: owner.id })
            .update({ status: "active", claimed_at: trx.fn.now(), order_ref: null, reserved_until: null, updated_at: trx.fn.now() });
        }
        await syncDomainCounters(trx, domain.id);
        return true;
      });

      const fresh = await domainByName(name);
      res.json({ updated, already: !updated, domain: name, term: fresh?.term_expires_at ?? period_end });
    } catch (error) {
      if ((error as { http?: number }).http === 409) return res.status(409).json({ error: "This order belongs to another domain" });
      console.error("mail-service: domain term failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Hold a member seat while a pro-rata order is open. A stale reservation is
  // ignored by the seat counts (status `invited`) and can be released.
  router.post("/internal/members/reserve", ...pre, async (req, res) => {
    try {
      const order_ref = String(req.body?.order_ref ?? "");
      const pubkey = normalizePubkey(req.body?.pubkey);
      const name = normalizeDomain(req.body?.domain);
      if (!order_ref) return bad(res, "order_ref is required");
      if (!PUBKEY_RE.test(pubkey)) return bad(res, "A valid hex pubkey is required");
      const domain = await domainByName(name);
      if (!domain) return res.status(404).json({ error: "Domain not registered" });
      if (!termActive(domain.term_expires_at)) return res.status(409).json({ error: "Domain term is not active" });

      const result = await db.transaction(async (trx) => {
        const byOrder = await trx("workspace_members").where({ order_ref }).first("id", "domain_id", "pubkey");
        if (byOrder) {
          if (byOrder.domain_id !== domain.id || byOrder.pubkey !== pubkey) {
            throw Object.assign(new Error("order reserved another member"), { http: 409 });
          }
          return { reserved: true, already: true };
        }
        const existing = await trx("workspace_members")
          .where({ domain_id: domain.id, pubkey })
          .first("id", "status");
        if (existing?.status === "active") return { reserved: false, active: true, already: false };
        if (existing) {
          await trx("workspace_members")
            .where({ id: existing.id })
            .update({
              status: "invited",
              order_ref,
              reserved_until: trx.raw("now() + interval '30 minutes'"),
              revoked_at: null,
              updated_at: trx.fn.now(),
            });
        } else {
          await trx("workspace_members").insert({
            domain_id: domain.id,
            pubkey,
            role: "member",
            status: "invited",
            order_ref,
            reserved_until: trx.raw("now() + interval '30 minutes'"),
          });
        }
        return { reserved: true, already: false };
      });
      res.json({ ...result, domain: domain.domain, pubkey });
    } catch (error) {
      if ((error as { http?: number }).http === 409) return res.status(409).json({ error: "This order already holds another member" });
      console.error("mail-service: reserve member failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // A paid member seat. The order reference is the idempotency key.
  router.post("/internal/members", ...pre, async (req, res) => {
    try {
      const order_ref = String(req.body?.order_ref ?? "");
      const pubkey = normalizePubkey(req.body?.pubkey);
      const name = normalizeDomain(req.body?.domain);
      const { period_start, period_end } = req.body ?? {};
      if (!order_ref) return bad(res, "order_ref is required");
      if (!PUBKEY_RE.test(pubkey)) return bad(res, "A valid hex pubkey is required");
      if (!isDate(period_start) || !isDate(period_end)) return bad(res, "period_start and period_end are required");
      const domain = await domainByName(name);
      if (!domain) return res.status(404).json({ error: "Domain not registered" });

      const result = await db.transaction(async (trx) => {
        const inserted = await trx("member_seat_credits")
          .insert({ order_ref, domain_id: domain.id, pubkey, kind: "pro_rata", period_start, period_end })
          .onConflict("order_ref")
          .ignore()
          .returning("id");
        if (!inserted.length) return { activated: true, already: true };

        const member = await trx("workspace_members")
          .where({ domain_id: domain.id, pubkey })
          .first("id", "status", "order_ref", "address_id");
        if (member?.status === "active") {
          // The order was paid, but the seat was already active (for example
          // a retry that arrived after a direct assignment). Do not consume a
          // second prepaid seat.
          return { activated: true, already: true };
        }

        // A paid add beyond the prepaid seats buys one more seat on the
        // domain. The backend only calls this route after charging for one.
        await trx("domains").where({ id: domain.id }).increment("member_seats_total", 1).update({ updated_at: trx.fn.now() });

        if (member) {
          await trx("workspace_members")
            .where({ id: member.id })
            .update({
              status: "active",
              order_ref: null,
              reserved_until: null,
              claimed_at: trx.fn.now(),
              revoked_at: null,
              updated_at: trx.fn.now(),
            });
        } else {
          await trx("workspace_members").insert({
            domain_id: domain.id,
            pubkey,
            role: "member",
            status: "active",
            order_ref: null,
            claimed_at: trx.fn.now(),
          });
        }
        await syncDomainCounters(trx, domain.id);
        return { activated: true, already: false };
      });
      if (result.activated && !result.already) {
        await reconcileMemberGrants(db, deps.storage, domain.owner_pubkey, pubkey, {
          hintDomainId: domain.id,
        }).catch((error) =>
          console.error("mail-service: seat grant move failed:", (error as Error).message),
        );
      }
      res.json({ ...result, domain: domain.domain, pubkey });
    } catch (error) {
      console.error("mail-service: fulfil member failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  router.post("/internal/members/release", ...pre, async (req, res) => {
    try {
      const order_ref = String(req.body?.order_ref ?? "");
      if (!order_ref) return bad(res, "order_ref is required");
      const released = await db.transaction(async (trx) => {
        const member = await trx("workspace_members").where({ order_ref }).first("id", "status");
        if (!member || member.status === "active") return false;
        await trx("workspace_members")
          .where({ id: member.id })
          .update({
            status: "revoked",
            order_ref: null,
            reserved_until: null,
            revoked_at: trx.fn.now(),
            updated_at: trx.fn.now(),
          });
        return true;
      });
      res.json({ released });
    } catch (error) {
      console.error("mail-service: release member failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  router.post("/internal/address-packs", ...pre, async (req, res) => {
    try {
      const order_ref = String(req.body?.order_ref ?? "");
      const name = normalizeDomain(req.body?.domain);
      const quantity = Number(req.body?.quantity);
      if (!order_ref) return bad(res, "order_ref is required");
      if (!Number.isInteger(quantity) || quantity <= 0) return bad(res, "quantity must be a positive integer");
      const domain = await domainByName(name);
      if (!domain) return res.status(404).json({ error: "Domain not registered" });

      const credited = await db.transaction(async (trx) => {
        const inserted = await trx("address_pack_credits")
          .insert({ order_ref, domain_id: domain.id, quantity })
          .onConflict("order_ref")
          .ignore()
          .returning("id");
        if (!inserted.length) return false;
        await trx("domains").where({ id: domain.id }).increment("address_pack_credits", quantity).update({ updated_at: trx.fn.now() });
        return true;
      });
      res.json({ credited: true, already: !credited, domain: domain.domain });
    } catch (error) {
      console.error("mail-service: fulfil address pack failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Seat checkout: the backend validates a member purchase against the domain
  // as the mail service has it.
  router.get("/internal/domains/:domain", authorized, async (req, res) => {
    try {
      const name = normalizeDomain(req.params.domain);
      const d = await domainByName(name);
      if (!d) return res.status(404).json({ error: "Domain not registered" });
      res.json({
        id: exposeId(d.legacy_id, d.id),
        domain: d.domain,
        owner_pubkey: d.owner_pubkey,
        status: d.status,
        entitlements: await domainEntitlements(db, d.id),
      });
    } catch (error) {
      console.error("mail-service: internal domain failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  router.get("/internal/domains/:domain/quote", authorized, async (req, res) => {
    try {
      const name = normalizeDomain(req.params.domain);
      const d = await domainByName(name);
      if (!d) return res.status(404).json({ error: "Domain not registered" });
      const e = await domainEntitlements(db, d.id);
      if (!e) return res.status(404).json({ error: "Domain not registered" });
      const remainingMs = e.term.expires_at ? new Date(e.term.expires_at).getTime() - Date.now() : 0;
      res.json({
        domain: d.domain,
        owner_pubkey: d.owner_pubkey,
        term: e.term,
        remaining_days: Math.max(0, remainingMs / 86_400_000),
        member_seats: e.member_seats,
        addresses: e.addresses,
      });
    } catch (error) {
      console.error("mail-service: internal quote failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  router.get("/internal/addresses", authorized, async (req, res) => {
    try {
      const pubkey = String(req.query.pubkey ?? "");
      if (!PUBKEY_RE.test(pubkey)) return bad(res, "A valid hex pubkey is required");
      res.json({ addresses: (await heldNip05Rows(db, pubkey)).map(({ _id, ...row }) => row) });
    } catch (error) {
      console.error("mail-service: internal addresses failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  return router;
}
