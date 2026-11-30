import type { Db } from "./db.js";

export interface Resolved {
  localPart: string;
  domain: string;
  pubkey: string;
}

/**
 * Live addresses with their live holder. An address only resolves when it is
 * live AND has a live holder; the one-live-holder index guarantees at most one
 * row per address.
 */
function liveResolved(db: Db) {
  return db("addresses as a")
    .join("address_holders as h", function () {
      this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
    })
    .where("a.status", "active")
    .select("a.local_part as localPart", "a.domain", "h.pubkey");
}

/** The npub `localPart@domain` resolves to, if any. Both parts already lowercase. */
export async function resolveAddress(db: Db, localPart: string, domain: string): Promise<Resolved | null> {
  const row = await liveResolved(db).where({ "a.local_part": localPart, "a.domain": domain }).first();
  return row ?? null;
}

/**
 * The oldest live address with this local part on any domain. Only for the
 * well-known reached without a forwarded host (nginx always sets one).
 */
export async function resolveOnAnyDomain(db: Db, localPart: string): Promise<Resolved | null> {
  const row = await liveResolved(db).where("a.local_part", localPart).orderBy("a.id").first();
  return row ?? null;
}

/** Domains the bridge routes mail for: active workspace domains. */
export async function activeDomains(db: Db): Promise<string[]> {
  const rows: Array<{ domain: string }> = await db("domains").where({ status: "active" }).orderBy("id").select("domain");
  return rows.map((r) => r.domain);
}
