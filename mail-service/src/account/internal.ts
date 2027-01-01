import { timingSafeEqual } from "node:crypto";
import express from "express";
import type { Knex } from "knex";
import { nip19 } from "nostr-tools";
import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { resolveAddress } from "../repo.js";
import { domainEntitlements, syncDomainCounters } from "./seats.js";
import { applyWorkspaceCart, CartError, planWorkspaceCart, type WorkspaceDomainRow } from "./cart.js";
import { exposeId, idLookup } from "./ids.js";
import { reconcileMemberGrants, type StorageClient } from "./storage.js";

/**
 * The backend's handoff into the mail service (it keeps payments; the mail
 * service owns what a payment buys). Bearer-key protected (INTERNAL_KEY), not
 * reachable without it. Every call is keyed by the backend's order reference
 * and safe to repeat — the backend delivers from an outbox and retries.
 *
 *   POST /internal/names/reserve      hold a name for an order
 *   POST /internal/names/release      the order can no longer be paid: let the name go
 *   POST /internal/fulfil/name        a paid name: create it (or confirm it)
 *   POST /internal/fulfil/seats       a legacy seat pack: add member seats
 *   POST /internal/workspace/validate check a cart (quantities + assignments)
 *   POST /internal/workspace/apply    a paid workspace cart: credit and assign
 *   GET  /internal/domains/:domain    a domain, its managers and entitlements
 *   GET  /internal/addresses          held addresses of a pubkey (backend views)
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

const DOMAIN_COLUMNS = [
  "id",
  "legacy_id",
  "domain",
  "owner_pubkey",
  "status",
  "seats_total",
  "member_seats_total",
  "alias_credits_total",
] as const;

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
    db("domains").where({ domain: name }).first(...DOMAIN_COLUMNS) as Promise<
      (WorkspaceDomainRow & { legacy_id: number | null }) | undefined
    >;

  const managersOf = async (domainId: number): Promise<string[]> => {
    const rows: Array<{ pubkey: string }> = await db("workspace_members")
      .where({ domain_id: domainId, status: "active" })
      .whereIn("role", ["owner", "admin"])
      .orderBy("id")
      .select("pubkey");
    return rows.map((r) => r.pubkey);
  };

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
  // member seats on the named domain. New deployments use /internal/workspace/apply.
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
          return db("domains").where(lookup.column, lookup.value).first(...DOMAIN_COLUMNS) as Promise<
            (WorkspaceDomainRow & { legacy_id: number | null }) | undefined
          >;
        }
        const owned = await db("domains").where({ owner_pubkey }).select(...DOMAIN_COLUMNS);
        return owned.length === 1 ? (owned[0] as WorkspaceDomainRow) : undefined;
      })();
      if (!target) return bad(res, "domain or domain_id is required");
      if (target.owner_pubkey !== owner_pubkey) return res.status(409).json({ error: "Domain is not owned by this pubkey" });

      const credited = await db.transaction(async (trx) => {
        const inserted = await trx("workspace_order_credits")
          .insert({ order_ref, domain_id: target.id, seats, aliases: 0, cart: null })
          .onConflict("order_ref")
          .ignore()
          .returning("id");
        if (!inserted.length) return false;
        await trx("domains")
          .where({ id: target.id })
          .increment("member_seats_total", seats)
          .update({ updated_at: trx.fn.now() });
        await syncDomainCounters(trx, target.id);
        return true;
      });
      res.json({ credited: true, already: !credited, domain: target.domain });
    } catch (error) {
      console.error("mail-service: fulfil seats failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Validate a cart against a domain before the backend charges for it.
  router.post("/internal/workspace/validate", ...pre, async (req, res) => {
    try {
      const name = normalizeDomain(req.body?.domain);
      const seats = Number(req.body?.seats ?? 0);
      const aliases = Number(req.body?.aliases ?? 0);
      if (!Number.isInteger(seats) || seats < 0 || !Number.isInteger(aliases) || aliases < 0) {
        return bad(res, "seats and aliases must be non-negative integers");
      }
      if (seats + aliases <= 0) return bad(res, "seats or aliases must be positive");
      const domain = await domainByName(name);
      if (!domain) return res.status(404).json({ error: "Domain not registered" });
      if (domain.status === "suspended") return res.status(400).json({ error: "Domain is suspended; contact support" });
      const plan = await planWorkspaceCart(db, domain, req.body?.cart, { seats, aliases });
      res.json({
        ok: true,
        needed: { seats: plan.neededSeats, aliases: plan.neededAliases },
        entitlements: await domainEntitlements(db, domain.id),
      });
    } catch (error) {
      if (error instanceof CartError) {
        return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      console.error("mail-service: validate workspace cart failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Apply one paid workspace cart. The order reference is the idempotency key.
  router.post("/internal/workspace/apply", ...pre, async (req, res) => {
    try {
      const order_ref = String(req.body?.order_ref ?? "");
      const name = normalizeDomain(req.body?.domain);
      const seats = Number(req.body?.seats ?? 0);
      const aliases = Number(req.body?.aliases ?? 0);
      const rawCart = req.body?.cart ?? { members: [], aliases: [] };
      if (!order_ref) return bad(res, "order_ref is required");
      if (!Number.isInteger(seats) || seats < 0 || !Number.isInteger(aliases) || aliases < 0) {
        return bad(res, "seats and aliases must be non-negative integers");
      }
      if (seats + aliases <= 0) return bad(res, "seats or aliases must be positive");
      const domain = await domainByName(name);
      if (!domain) return res.status(404).json({ error: "Domain not registered" });

      const outcome = await db.transaction(async (trx) => {
        const inserted = await trx("workspace_order_credits")
          .insert({
            order_ref,
            domain_id: domain.id,
            seats,
            aliases,
            cart: JSON.stringify(rawCart),
          })
          .onConflict("order_ref")
          .ignore()
          .returning("id");
        if (!inserted.length) {
          const existing = await trx("workspace_order_credits").where({ order_ref }).first("domain_id");
          if (existing && existing.domain_id !== domain.id) {
            throw Object.assign(new Error("order belongs to another domain"), { http: 409 });
          }
          return { applied: false, already: true, addedPubkeys: [] as string[] };
        }

        const current = (await trx("domains")
          .where({ id: domain.id })
          .forUpdate()
          .first(...DOMAIN_COLUMNS)) as WorkspaceDomainRow;
        const plan = await planWorkspaceCart(trx, current, rawCart, { seats, aliases }, { mode: "apply" });
        const next = {
          ...current,
          member_seats_total: Number(current.member_seats_total) + seats,
          alias_credits_total: Number(current.alias_credits_total) + aliases,
        };
        await trx("domains")
          .where({ id: domain.id })
          .update({
            member_seats_total: next.member_seats_total,
            alias_credits_total: next.alias_credits_total,
            updated_at: trx.fn.now(),
          });
        // The owner's first seat is included in the first cart without being
        // listed in cart.members; link that seat to the same credit too.
        // Check the domain before applying the cart, while its active
        // addresses are still the pre-purchase ones.
        const [activeAddresses, owner] = await Promise.all([
          trx("addresses")
            .where({ domain_id: domain.id, status: "active" })
            .count<{ count: string }[]>("id as count")
            .first(),
          trx("workspace_members")
            .where({ domain_id: domain.id, pubkey: current.owner_pubkey, status: "active" })
            .first("id"),
        ]);
        const firstPurchase =
          Number(current.member_seats_total ?? 0) === 0 &&
          Number(current.alias_credits_total ?? 0) === 0 &&
          Number(current.seats_total ?? 0) === 0 &&
          Number(activeAddresses?.count ?? 0) === 0;

        const applied = await applyWorkspaceCart(trx, next, plan.cart, inserted[0].id);
        if (firstPurchase && owner && seats > 0) {
          await trx("workspace_members")
            .where({ id: owner.id })
            .update({ order_credit_id: inserted[0].id, updated_at: trx.fn.now() });
        }

        await trx("workspace_order_credits")
          .where({ id: inserted[0].id })
          .update({ cart: JSON.stringify(plan.cart) });
        await syncDomainCounters(trx, domain.id);
        return { applied: true, already: false, addedPubkeys: applied.addedPubkeys };
      });

      if (outcome.applied) {
        for (const pubkey of outcome.addedPubkeys) {
          await reconcileMemberGrants(db, deps.storage, domain.owner_pubkey, pubkey, {
            hintDomainId: domain.id,
          }).catch((error) =>
            console.error("mail-service: seat grant move failed:", (error as Error).message),
          );
        }
      }
      res.json({
        applied: outcome.applied,
        already: outcome.already,
        domain: domain.domain,
        entitlements: await domainEntitlements(db, domain.id),
      });
    } catch (error) {
      if (error instanceof CartError) {
        return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      if ((error as { http?: number }).http === 409) {
        return res.status(409).json({ error: "This order belongs to another domain" });
      }
      console.error("mail-service: apply workspace cart failed:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Domain checkout: the backend validates purchases against the domain as the
  // mail service has it, including who may manage it.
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
        managers: await managersOf(d.id),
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
      res.json({
        domain: d.domain,
        owner_pubkey: d.owner_pubkey,
        member_seats: e.member_seats,
        aliases: e.aliases,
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
