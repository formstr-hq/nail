import { timingSafeEqual } from "node:crypto";
import express from "express";
import type { Knex } from "knex";
import { nip19 } from "nostr-tools";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { resolveAddress } from "../repo.js";
import { exposeId, idLookup } from "./ids.js";
import { ensurePool, poolView } from "./seats.js";

/**
 * The backend's handoff into the mail service (it keeps payments; the mail
 * service owns what a payment buys). Bearer-key protected (INTERNAL_KEY), not
 * reachable without it. Every call is keyed by the backend's order reference
 * and safe to repeat — the backend delivers from an outbox and retries.
 *
 *   POST /internal/names/reserve   hold a name for an order
 *   POST /internal/names/release   the order can no longer be paid: let the name go
 *   POST /internal/fulfil/name     a paid name: create it (or confirm it)
 *   POST /internal/fulfil/seats    a paid seat pack: credit the owner's pool
 *   GET  /internal/addresses       held addresses of a pubkey (backend views)
 *   GET  /internal/domains         every registered domain (backend analytics)
 *   GET  /internal/domains/:domain a domain and its owner's pool (seat checkout)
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

export function internalRouter(db: Knex, config: Config): express.Router {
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

  router.post("/internal/names/reserve", ...pre, async (req, res) => {
    try {
      const { order_ref, pubkey, local_part, domain } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      if (typeof pubkey !== "string" || !PUBKEY_RE.test(pubkey)) return bad(res, "A valid hex pubkey is required");
      if (typeof local_part !== "string" || !local_part.trim()) return bad(res, "local_part is required");
      const name = local_part.trim().toLowerCase();
      const dom = String(domain ?? config.platformDomains[0] ?? "").trim().toLowerCase();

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
      const dom = String(domain ?? config.platformDomains[0] ?? "").trim().toLowerCase();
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
          await trx("address_holders").insert({ address_id: address.id, pubkey });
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

  router.post("/internal/fulfil/seats", ...pre, async (req, res) => {
    try {
      const { order_ref, owner_pubkey, seats, domain_id } = req.body ?? {};
      if (typeof order_ref !== "string" || !order_ref) return bad(res, "order_ref is required");
      if (typeof owner_pubkey !== "string" || !PUBKEY_RE.test(owner_pubkey)) return bad(res, "A valid hex owner_pubkey is required");
      if (!Number.isInteger(seats) || seats <= 0) return bad(res, "seats must be a positive integer");

      const credited = await db.transaction(async (trx) => {
        const inserted = await trx("seat_credits").insert({ order_ref, owner_pubkey, seats }).onConflict("order_ref").ignore().returning("id");
        if (!inserted.length) return false;
        // Seed the pool first (from the domain counters), then add — as the backend does.
        await ensurePool(trx, owner_pubkey);
        await trx("seat_pools").where({ owner_pubkey }).increment("seats_total", seats).update({ updated_at: trx.fn.now() });
        // Mirror on the domain only while the credited owner still owns it.
        const lookup = domain_id != null ? idLookup(domain_id, "legacy_id") : null;
        if (lookup) {
          await trx("domains")
            .where(lookup.column, lookup.value)
            .where({ owner_pubkey })
            .increment("seats_total", seats)
            .update({ updated_at: trx.fn.now() });
        }
        return true;
      });
      res.json({ credited: true, already: !credited });
    } catch (error) {
      console.error("mail-service: fulfil seats failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Operator views (the backend's analytics): every registered domain, who
  // registered it and its state. The backend keeps payments only, so this is
  // where "who added a domain" comes from.
  router.get("/internal/domains", authorized, async (_req, res) => {
    try {
      const rows = await db("domains")
        .orderBy("id")
        .select("id", "legacy_id", "domain", "owner_pubkey", "status", "seats_total", "created_at");
      res.json({
        domains: rows.map((d) => ({
          id: exposeId(d.legacy_id, d.id),
          domain: d.domain,
          owner_pubkey: d.owner_pubkey,
          status: d.status,
          seats_total: d.seats_total,
          created_at: d.created_at ? new Date(d.created_at).toISOString() : null,
        })),
      });
    } catch (error) {
      console.error("mail-service: internal domains failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Seat checkout: the backend validates a seat purchase against the domain
  // as the mail service has it (owner, status, the owner's pool).
  router.get("/internal/domains/:domain", authorized, async (req, res) => {
    try {
      const name = String(req.params.domain).trim().toLowerCase().replace(/\.$/, "");
      const d = await db("domains").where({ domain: name }).first("id", "legacy_id", "domain", "owner_pubkey", "status");
      if (!d) return res.status(404).json({ error: "Domain not registered" });
      res.json({
        id: exposeId(d.legacy_id, d.id),
        domain: d.domain,
        owner_pubkey: d.owner_pubkey,
        status: d.status,
        pool: await poolView(db, d.owner_pubkey),
      });
    } catch (error) {
      console.error("mail-service: internal domain failed:", error);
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
