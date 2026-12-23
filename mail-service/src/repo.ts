import type { Db } from "./db.js";

export interface Resolved {
  localPart: string;
  domain: string;
  pubkey: string;
}

export interface HolderView {
  pubkey: string;
  isPublic: boolean;
}

export interface ResolvedHolders {
  localPart: string;
  domain: string;
  holders: HolderView[];
}

/**
 * Live addresses with a live holder, for a domain whose term is still active.
 *
 * Platform names have no `domain_id`; workspace names must point at a domain
 * with a term in the future. Operator-deleted domains set `domain_id` to null
 * and keep their addresses resolvable, as the backend does.
 */
function liveResolved(db: Db) {
  return db("addresses as a")
    .leftJoin("domains as d", "d.id", "a.domain_id")
    .join("address_holders as h", function () {
      this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
    })
    .where("a.status", "active")
    .where(function () {
      this.whereNull("a.domain_id")
        .orWhereRaw("d.term_expires_at > now()")
        // The bridge identity is infrastructure, not a paid mailbox. It must
        // resolve as soon as the domain is verified, or onboarding cannot
        // complete before the first payment.
        .orWhere("a.local_part", "_smtp");
    })
    .select("a.local_part as localPart", "a.domain", "h.pubkey", "h.is_public");
}

/** The public npub `localPart@domain` resolves to, if any. */
export async function resolveAddress(db: Db, localPart: string, domain: string): Promise<Resolved | null> {
  const base = liveResolved(db).where({ "a.local_part": localPart, "a.domain": domain });
  const publicHolder = await base.clone().where("h.is_public", true).first();
  const row = publicHolder ?? (await base.clone().orderBy("h.id").first());
  return row ? { localPart: row.localPart, domain: row.domain, pubkey: row.pubkey } : null;
}

/** Every active holder of `localPart@domain`, public first. */
export async function resolveAddressHolders(
  db: Db,
  localPart: string,
  domain: string,
): Promise<ResolvedHolders | null> {
  const rows = await liveResolved(db)
    .where({ "a.local_part": localPart, "a.domain": domain })
    .orderBy("h.is_public", "desc")
    .orderBy("h.id", "asc");
  if (rows.length === 0) return null;
  return {
    localPart,
    domain,
    holders: rows.map((r) => ({ pubkey: r.pubkey as string, isPublic: Boolean(r.is_public) })),
  };
}

/**
 * The oldest live address with this local part on any domain. Only for the
 * well-known reached without a forwarded host (nginx always sets one).
 */
export async function resolveOnAnyDomain(db: Db, localPart: string): Promise<Resolved | null> {
  const base = liveResolved(db).where("a.local_part", localPart);
  const publicHolder = await base.clone().where("h.is_public", true).orderBy("a.id").first();
  const row = publicHolder ?? (await base.clone().orderBy("a.id").first());
  return row ? { localPart: row.localPart, domain: row.domain, pubkey: row.pubkey } : null;
}

/** Domains the bridge routes mail for: active workspace domains. */
export async function activeDomains(db: Db): Promise<string[]> {
  const rows: Array<{ domain: string }> = await db("domains").where({ status: "active" }).orderBy("id").select("domain");
  return rows.map((r) => r.domain);
}
