/**
 * Turn a snapshot of the backend's address tables into the rows the mail
 * service should hold. Pure: the rules live here, the database work in
 * apply.ts.
 *
 * The rules are the backend's own, as of its NIP-05 fixes, so both answer
 * every lookup the same way:
 *
 * - An address is live when it has no workspace links at all (platform names,
 *   `_smtp`) or at least one link that is held (neither the link nor its
 *   member revoked). Otherwise it is revoked.
 * - Names are stored lowercase. When several live rows share a name once case
 *   is ignored (`Carol` and `carol`), the one a lowercase lookup reaches in
 *   the backend stays live — the exact lowercase spelling, else the oldest —
 *   and the rest are imported as revoked.
 * - Rows the mail service cannot represent (no domain, a pubkey that is not
 *   64 hex characters, an unknown domain status) are skipped, never dropped
 *   silently: every one is in the report.
 */

export interface LegacyDomain {
  id: number;
  domain: string;
  owner_pubkey: string;
  status: string;
  dns_token: string | null;
  verified_at: Date | string | null;
  created_at: Date | string | null;
}

export interface LegacyNip05 {
  id: number;
  pubkey: string;
  nip05: string;
  domain: string | null;
}

export interface LegacyLink {
  nip05_id: number;
  link_status: string;
  member_status: string;
}

export interface LegacySnapshot {
  domains: LegacyDomain[];
  nip05: LegacyNip05[];
  links: LegacyLink[];
}

export interface PlannedDomain {
  legacy_id: number;
  domain: string;
  owner_pubkey: string;
  status: "pending" | "active" | "suspended";
  dns_token: string | null;
  verified_at: Date | string | null;
  created_at: Date | string | null;
}

export interface PlannedAddress {
  legacy_nip05_id: number;
  local_part: string;
  domain: string;
  pubkey: string;
  live: boolean;
}

export interface ImportReport {
  domains: number;
  addresses: number;
  live: number;
  revoked: number;
  /** Rows not imported, with why. */
  skipped: Array<{ legacy_id: number; row: string; reason: string }>;
  /** Names held live by more than one row once case is ignored. */
  collisions: Array<{ name: string; kept: number; demoted: number[] }>;
  /** Live rows whose stored spelling was not lowercase (now lowercased). */
  lowercased: Array<{ legacy_nip05_id: number; stored: string }>;
}

export interface ImportPlan {
  domains: PlannedDomain[];
  addresses: PlannedAddress[];
  report: ImportReport;
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/;
const DOMAIN_STATUSES = new Set(["pending", "active", "suspended"]);

function isHeld(links: LegacyLink[] | undefined): boolean {
  if (!links || links.length === 0) return true;
  return links.some((l) => l.link_status !== "revoked" && l.member_status !== "revoked");
}

export function planImport(snapshot: LegacySnapshot): ImportPlan {
  const report: ImportReport = {
    domains: 0,
    addresses: 0,
    live: 0,
    revoked: 0,
    skipped: [],
    collisions: [],
    lowercased: [],
  };

  const domains: PlannedDomain[] = [];
  for (const d of snapshot.domains) {
    if (!DOMAIN_STATUSES.has(d.status)) {
      report.skipped.push({ legacy_id: d.id, row: `domain ${d.domain}`, reason: `unknown status "${d.status}"` });
      continue;
    }
    domains.push({
      legacy_id: d.id,
      domain: d.domain.trim().toLowerCase(),
      owner_pubkey: d.owner_pubkey,
      status: d.status as PlannedDomain["status"],
      dns_token: d.dns_token,
      verified_at: d.verified_at,
      created_at: d.created_at,
    });
  }
  report.domains = domains.length;

  const linksByNip05 = new Map<number, LegacyLink[]>();
  for (const link of snapshot.links) {
    linksByNip05.set(link.nip05_id, [...(linksByNip05.get(link.nip05_id) ?? []), link]);
  }

  const candidates: Array<PlannedAddress & { stored: string }> = [];
  for (const n of snapshot.nip05) {
    const row = `${n.nip05}@${n.domain ?? "(no domain)"}`;
    if (!n.domain || !n.domain.trim()) {
      report.skipped.push({ legacy_id: n.id, row, reason: "no domain" });
      continue;
    }
    if (!HEX_PUBKEY.test(n.pubkey)) {
      report.skipped.push({ legacy_id: n.id, row, reason: "pubkey is not 64 lowercase hex characters" });
      continue;
    }
    candidates.push({
      legacy_nip05_id: n.id,
      local_part: n.nip05.trim().toLowerCase(),
      domain: n.domain.trim().toLowerCase(),
      pubkey: n.pubkey,
      live: isHeld(linksByNip05.get(n.id)),
      stored: n.nip05,
    });
  }

  // One live row per name. Prefer the spelling a lowercase lookup matches
  // exactly in the backend, then the oldest row — the backend's own order.
  const liveByName = new Map<string, Array<(typeof candidates)[number]>>();
  for (const c of candidates) {
    if (!c.live) continue;
    const key = `${c.local_part}@${c.domain}`;
    liveByName.set(key, [...(liveByName.get(key) ?? []), c]);
  }
  for (const [name, rows] of liveByName) {
    if (rows.length < 2) continue;
    const ranked = [...rows].sort(
      (a, b) =>
        Number(b.stored === b.local_part) - Number(a.stored === a.local_part) || a.legacy_nip05_id - b.legacy_nip05_id,
    );
    for (const demoted of ranked.slice(1)) demoted.live = false;
    report.collisions.push({ name, kept: ranked[0].legacy_nip05_id, demoted: ranked.slice(1).map((r) => r.legacy_nip05_id) });
  }

  const addresses: PlannedAddress[] = candidates.map(({ stored, ...address }) => {
    if (address.live && stored !== address.local_part) {
      report.lowercased.push({ legacy_nip05_id: address.legacy_nip05_id, stored });
    }
    return address;
  });
  report.addresses = addresses.length;
  report.live = addresses.filter((a) => a.live).length;
  report.revoked = report.addresses - report.live;

  return { domains, addresses, report };
}
