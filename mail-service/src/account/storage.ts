import { createHash, randomBytes } from "node:crypto";
import { nip19 } from "nostr-tools";
import { finalizeEvent } from "nostr-tools/pure";
import type { Db } from "../db.js";
import { exposeId } from "./ids.js";

/**
 * Workspace seats carry storage: each seat is a 500 MiB grant in the
 * storage-plans service, held by the owner until an address is assigned, then
 * moved to the member, and back when the address is revoked. Ported from the
 * backend's services/mailstrSeats.ts + storagePlansClient.ts.
 *
 * Best-effort, exactly as in the backend: the address and seat are committed
 * first; a failed or unconfigured grant move is logged, and because the
 * reconcile is idempotent (it moves the difference), the next change for that
 * member converges.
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

/** Grant refs this owner's seats can carry: the npub form, and per-domain legacy refs. */
async function grantPrefixes(db: Db, owner: string, extraDomainIds: number[]): Promise<string[]> {
  const domains: Array<{ id: number; legacy_id: number | null }> = await db("domains")
    .where({ owner_pubkey: owner })
    .select("id", "legacy_id");
  const prefixes = [
    `workspace:owner:${owner}:`,
    ...domains.map((d) => `workspace:${exposeId(d.legacy_id, d.id)}:`),
    ...extraDomainIds.map((id) => `workspace:${id}:`),
  ];
  return prefixes.filter((p, i, all) => all.indexOf(p) === i);
}

/** Addresses this member holds across every domain the owner owns = seats. */
async function activeSeats(db: Db, owner: string, member: string): Promise<number> {
  const row = await db("address_holders as h")
    .join("workspace_members as m", "m.id", "h.member_id")
    .join("domains as d", "d.id", "m.domain_id")
    .where("d.owner_pubkey", owner)
    .where("m.pubkey", member)
    .where("h.status", "active")
    .count<{ count: string }[]>("h.id as count")
    .first();
  return Number(row?.count ?? 0);
}

/**
 * Make a member's workspace grants match their held addresses: one grant per
 * address, surplus back to the owner. `extraDomainIds` (exposed ids) lets a
 * domain delete reclaim grants that carry the deleted domain's legacy ref.
 */
export async function reconcileMemberGrants(
  db: Db,
  client: StorageClient | null,
  owner: string,
  member: string,
  extraDomainIds: number[] = [],
): Promise<{ seats: number; held: number; moved: number }> {
  const seats = await activeSeats(db, owner, member);
  if (!client) {
    console.warn(`mail-service: storage-plans not configured; grant move for ${member.slice(0, 8)} skipped`);
    return { seats, held: 0, moved: 0 };
  }
  const prefixes = await grantPrefixes(db, owner, extraDomainIds);
  const grants = await client.getGrants(member).catch(() => null);
  const now = Date.now();
  const held = (grants ?? []).filter(
    (g) =>
      g.source === "workspace" &&
      prefixes.some((p) => (g.sourceRef ?? "").startsWith(p)) &&
      new Date(g.startsAt).getTime() <= now &&
      new Date(g.expiresAt).getTime() > now,
  ).length;

  // The owner already holds every unassigned grant.
  if (member === owner) return { seats, held, moved: 0 };
  const diff = seats - held;
  if (diff === 0) return { seats, held, moved: 0 };

  const [from, to] = diff > 0 ? [owner, member] : [member, owner];
  let remaining = Math.abs(diff);
  let moved = 0;
  for (const prefix of prefixes) {
    if (remaining <= 0) break;
    const n = await client.transfer({ fromNpub: npub(from), toNpub: npub(to), sourceRefPrefix: prefix, count: remaining });
    moved += n;
    remaining -= n;
  }
  return { seats, held, moved };
}
