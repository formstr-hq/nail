import { createHash, randomBytes } from "node:crypto";
import { nip19 } from "nostr-tools";
import { finalizeEvent } from "nostr-tools/pure";
import type { Db } from "../db.js";
import { exposeId } from "./ids.js";

/**
 * Workspace storage: one 500 MiB grant per active member seat.
 *
 * A member seat is a membership on one domain, so the grant must say which
 * domain it belongs to. New grants use the prefix
 * `workspace:{domain}-member-grant:`; the storage-plans service copies the
 * prefix into the grant's source reference, which lets a later removal return
 * only that domain's grant.
 *
 * Old deployments moved grants under `workspace:owner:{owner}:`. Those
 * prefixes are still read and returned, so a migration does not strand
 * storage. A seat is never granted twice: the reconcile runs for the whole
 * member across the owner's domains and only moves the difference.
 *
 * Best-effort, exactly as in the backend: the member row is committed first; a
 * failed or unconfigured move is logged, and the idempotent reconcile
 * converges on the next change.
 */

export interface StorageGrant {
  source: string;
  sourceRef: string | null;
  startsAt: string;
  expiresAt: string;
}

export interface StorageClient {
  /** The member's grants; null if storage has no such user. */
  getGrants(pubkey: string): Promise<StorageGrant[] | null>;
  transfer(request: { fromNpub: string; toNpub: string; sourceRefPrefix: string; count: number }): Promise<number>;
}

const npub = (pubkey: string) => (pubkey.startsWith("npub1") ? pubkey : nip19.npubEncode(pubkey));

/** The storage-plans proxy, authenticated with this service's own key (NIP-98). */
export function httpStorageClient(baseUrl: string, serviceKey: string): StorageClient {
  const base = baseUrl.replace(/\/$/, "");
  const sk = serviceKey.startsWith("nsec1")
    ? (nip19.decode(serviceKey).data as Uint8Array)
    : Uint8Array.from(Buffer.from(serviceKey, "hex"));

  const auth = (method: string, path: string, body?: unknown) => {
    const tags = [
      ["u", `${base}${path}`],
      ["method", method],
      ["nonce", randomBytes(16).toString("hex")],
    ];
    if (body !== undefined) tags.push(["payload", createHash("sha256").update(JSON.stringify(body)).digest("hex")]);
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, sk);
    return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;
  };

  return {
    async getGrants(pubkey) {
      const path = `/internal/users/${encodeURIComponent(npub(pubkey))}`;
      const res = await fetch(base + path, { headers: { authorization: auth("GET", path) }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`storage-plans GET user: HTTP ${res.status}`);
      return ((await res.json()) as { grants?: StorageGrant[] }).grants ?? [];
    },
    async transfer(request) {
      const body = { ...request, source: "workspace" };
      const path = "/internal/grants/transfer";
      const res = await fetch(base + path, {
        method: "POST",
        headers: { authorization: auth("POST", path, body), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`storage-plans transfer: HTTP ${res.status}`);
      return Number(((await res.json()) as { moved?: number }).moved ?? 0);
    },
  };
}

export interface DomainRef {
  id: number;
  legacy_id: number | null;
  domain: string;
}

/** The grant prefix for one domain. */
export function domainGrantPrefix(domain: string): string {
  return `workspace:${domain}-member-grant:`;
}

/** Prefixes that may carry this owner's workspace grants (new and legacy). */
async function grantPrefixes(db: Db, owner: string, domains: DomainRef[]): Promise<string[]> {
  const prefixes = [
    ...domains.map((d) => domainGrantPrefix(d.domain)),
    // Legacy: every workspace transfer used the owner prefix.
    `workspace:owner:${owner}:`,
    // Legacy: domain deletion reclaims used the exposed domain id.
    ...domains.map((d) => `workspace:${exposeId(d.legacy_id, d.id)}:`),
  ];
  return prefixes.filter((p, i, all) => all.indexOf(p) === i);
}

async function ownerDomains(db: Db, owner: string): Promise<DomainRef[]> {
  return db("domains")
    .where({ owner_pubkey: owner })
    .orderBy("id")
    .select("id", "legacy_id", "domain");
}

/** Domains where this pubkey has an active member seat. */
async function memberDomains(db: Db, owner: string, member: string): Promise<DomainRef[]> {
  return db("workspace_members as m")
    .join("domains as d", "d.id", "m.domain_id")
    .where("d.owner_pubkey", owner)
    .where("m.pubkey", member)
    .where("m.status", "active")
    .orderBy("d.id")
    .select("d.id", "d.legacy_id", "d.domain");
}

function liveGrants(grants: StorageGrant[] | null, prefixes: string[]): StorageGrant[] {
  const now = Date.now();
  return (grants ?? []).filter(
    (g) =>
      g.source === "workspace" &&
      prefixes.some((p) => (g.sourceRef ?? "").startsWith(p)) &&
      new Date(g.startsAt).getTime() <= now &&
      new Date(g.expiresAt).getTime() > now,
  );
}

/**
 * Make a member's workspace grants match their active member seats across the
 * owner's domains.
 *
 * `hintDomainId` is the domain whose seat just ended; its grant is returned
 * first so the allocation that paid for that seat is the one released.
 * `extraPrefixes` lets a caller reclaim grants for a domain that has already
 * been deleted.
 */
export async function reconcileMemberGrants(
  db: Db,
  client: StorageClient | null,
  owner: string,
  member: string,
  options: { hintDomainId?: number; extraPrefixes?: string[] } = {},
): Promise<{ seats: number; held: number; moved: number }> {
  const [domains, seatsOn] = await Promise.all([ownerDomains(db, owner), memberDomains(db, owner, member)]);
  const seats = seatsOn.length;
  if (!client) {
    console.warn(`mail-service: storage-plans not configured; grant move for ${member.slice(0, 8)} skipped`);
    return { seats, held: 0, moved: 0 };
  }

  const prefixes = await grantPrefixes(db, owner, domains);
  const allPrefixes = [...prefixes, ...(options.extraPrefixes ?? [])].filter(
    (p, i, all) => all.indexOf(p) === i,
  );
  const grants = await client.getGrants(member).catch(() => null);
  const live = liveGrants(grants, allPrefixes);
  const held = live.length;

  // The owner already holds every unassigned grant.
  if (member === owner) return { seats, held, moved: 0 };
  const diff = seats - held;
  if (diff === 0) return { seats, held, moved: 0 };

  const [from, to] = diff > 0 ? [owner, member] : [member, owner];
  let remaining = Math.abs(diff);
  let moved = 0;

  // Give new seats the domain label. Return the hinted domain first.
  const preferred = [
    ...(options.hintDomainId != null
      ? domains.filter((d) => d.id === options.hintDomainId)
      : []),
    ...seatsOn,
    ...domains,
  ];
  const ordered = preferred.filter((d, i, all) => all.findIndex((x) => x.id === d.id) === i);
  for (const domain of ordered) {
    if (remaining <= 0) break;
    const n = await client.transfer({
      fromNpub: npub(from),
      toNpub: npub(to),
      sourceRefPrefix: domainGrantPrefix(domain.domain),
      count: remaining,
    });
    moved += n;
    remaining -= n;
  }

  // Older grants only carry the owner/legacy prefixes. Return those if the
  // domain-labelled grants did not cover the whole difference.
  const fallback = [
    ...prefixes.filter((p) => p === `workspace:owner:${owner}:`),
    ...(options.extraPrefixes ?? []),
  ];
  for (const prefix of fallback) {
    if (remaining <= 0) break;
    const n = await client.transfer({ fromNpub: npub(from), toNpub: npub(to), sourceRefPrefix: prefix, count: remaining });
    moved += n;
    remaining -= n;
  }

  return { seats, held, moved };
}
