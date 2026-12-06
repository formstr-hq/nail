/**
 * Turn a snapshot of the backend's tables into the rows the mail service
 * should hold. Pure: the rules live here, the database work in apply.ts.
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
 *   64 hex characters, an unknown status) are skipped, never dropped
 *   silently: every one is in the report.
 *
 * Members, their address links and seat pools are carried over as they are
 * (with the backend's ids), since the account API answers with them.
 */

type Time = Date | string | null;

export interface LegacyDomain {
  id: number;
  domain: string;
  owner_pubkey: string;
  status: string;
  dns_token: string | null;
  verified_at: Time;
  created_at: Time;
  seats_total?: number | null;
  seats_used?: number | null;
}

export interface LegacyNip05 {
  id: number;
  pubkey: string;
  nip05: string;
  domain: string | null;
  wkd_hash?: string | null;
  pgp_pubkey_b64?: string | null;
}

export interface LegacyMember {
  id: number;
  domain_id: number;
  pubkey: string;
  role: string;
  status: string;
  nip05_id: number | null;
  invited_by: string | null;
  claimed_at: Time;
  revoked_at: Time;
  created_at: Time;
}

/** A `domain_member_addresses` row, with its member's status. */
export interface LegacyLink {
  id?: number;
  member_id?: number;
  nip05_id: number;
  link_status: string;
  member_status: string;
  claimed_at?: Time;
  created_at?: Time;
}

export interface LegacySeatPool {
  owner_pubkey: string;
  seats_total: number;
  seats_used: number;
}

export interface LegacySnapshot {
  domains: LegacyDomain[];
  nip05: LegacyNip05[];
  links: LegacyLink[];
  members?: LegacyMember[];
  seatPools?: LegacySeatPool[];
  /** Operator pubkeys (`users.role = 'admin'`). */
  admins?: string[];
}

export interface PlannedDomain {
  legacy_id: number;
  domain: string;
  owner_pubkey: string;
  status: "pending" | "active" | "suspended";
  dns_token: string | null;
  verified_at: Time;
  created_at: Time;
  seats_total: number;
  seats_used: number;
}

export interface PlannedAddress {
  legacy_nip05_id: number;
  local_part: string;
  domain: string;
  pubkey: string;
  live: boolean;
  wkd_hash: string | null;
  pgp_pubkey_b64: string | null;
  /** The backend link that holds (or last held) this address, if any. */
  link: { legacy_link_id: number; legacy_member_id: number; claimed_at: Time; created_at: Time } | null;
}

export interface PlannedMember {
  legacy_id: number;
  legacy_domain_id: number;
  pubkey: string;
  role: "owner" | "admin" | "member";
  status: "invited" | "active" | "revoked";
  legacy_nip05_id: number | null;
  invited_by: string | null;
  claimed_at: Time;
  revoked_at: Time;
  created_at: Time;
}

export interface ImportReport {
  domains: number;
  addresses: number;
  live: number;
  revoked: number;
  members: number;
  seatPools: number;
  admins: number;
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
  members: PlannedMember[];
  seatPools: LegacySeatPool[];
  admins: string[];
  report: ImportReport;
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/;
const DOMAIN_STATUSES = new Set(["pending", "active", "suspended"]);
const ROLES = new Set(["owner", "admin", "member"]);
const MEMBER_STATUSES = new Set(["invited", "active", "revoked"]);

const isHeldLink = (l: LegacyLink) => l.link_status !== "revoked" && l.member_status !== "revoked";

function isHeld(links: LegacyLink[] | undefined): boolean {
  if (!links || links.length === 0) return true;
  return links.some(isHeldLink);
}

export function planImport(snapshot: LegacySnapshot): ImportPlan {
  const report: ImportReport = {
    domains: 0,
    addresses: 0,
    live: 0,
    revoked: 0,
    members: 0,
    seatPools: 0,
    admins: 0,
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
      seats_total: Number(d.seats_total ?? 0),
      seats_used: Number(d.seats_used ?? 0),
    });
  }
  report.domains = domains.length;
  const plannedDomainIds = new Set(domains.map((d) => d.legacy_id));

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
    const links = linksByNip05.get(n.id) ?? [];
    // The link that holds it, else the most recent one (history).
    const link = links.find(isHeldLink) ?? links[links.length - 1];
    candidates.push({
      legacy_nip05_id: n.id,
      local_part: n.nip05.trim().toLowerCase(),
      domain: n.domain.trim().toLowerCase(),
      pubkey: n.pubkey,
      live: isHeld(links),
      wkd_hash: n.wkd_hash ?? null,
      pgp_pubkey_b64: n.pgp_pubkey_b64 ?? null,
      link:
        link?.id != null && link.member_id != null
          ? {
              legacy_link_id: link.id,
              legacy_member_id: link.member_id,
              claimed_at: link.claimed_at ?? null,
              created_at: link.created_at ?? null,
            }
          : null,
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

  const members: PlannedMember[] = [];
  for (const m of snapshot.members ?? []) {
    const row = `member ${m.pubkey.slice(0, 8)} of domain ${m.domain_id}`;
    if (!plannedDomainIds.has(m.domain_id)) {
      report.skipped.push({ legacy_id: m.id, row, reason: "its domain was not imported" });
      continue;
    }
    if (!HEX_PUBKEY.test(m.pubkey) || !ROLES.has(m.role) || !MEMBER_STATUSES.has(m.status)) {
      report.skipped.push({ legacy_id: m.id, row, reason: `invalid pubkey, role "${m.role}" or status "${m.status}"` });
      continue;
    }
    members.push({
      legacy_id: m.id,
      legacy_domain_id: m.domain_id,
      pubkey: m.pubkey,
      role: m.role as PlannedMember["role"],
      status: m.status as PlannedMember["status"],
      legacy_nip05_id: m.nip05_id,
      invited_by: m.invited_by,
      claimed_at: m.claimed_at,
      revoked_at: m.revoked_at,
      created_at: m.created_at,
    });
  }
  report.members = members.length;

  const seatPools = (snapshot.seatPools ?? []).map((p) => ({
    owner_pubkey: p.owner_pubkey,
    seats_total: Number(p.seats_total ?? 0),
    seats_used: Number(p.seats_used ?? 0),
  }));
  report.seatPools = seatPools.length;

  const admins = [...new Set((snapshot.admins ?? []).map((p) => p.trim().toLowerCase()))].filter((p) => {
    if (HEX_PUBKEY.test(p)) return true;
    report.skipped.push({ legacy_id: 0, row: `admin ${p.slice(0, 12)}`, reason: "pubkey is not 64 lowercase hex characters" });
    return false;
  });
  report.admins = admins.length;

  return { domains, addresses, members, seatPools, admins, report };
}
