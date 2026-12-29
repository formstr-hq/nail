import type { Knex } from "knex";

/**
 * Data backfill for migration 007 (workspace sharing and domain-scoped
 * billing). The migration itself only changes schema; this script performs
 * every data transformation and is safe to re-run.
 *
 * What it does:
 * - marks one active holder per address as the public NIP-05/WKD holder
 *   (preferring the member whose primary address it is, else the oldest);
 * - carries old per-domain seats into `member_seats_total`, then redistributes
 *   any excess from the old owner-level `legacy_seat_pools` to a domain owned
 *   by that owner (preferring domains with active addresses, then the oldest);
 * - starts the one-year term for active, verified domains that have no term;
 * - grants enough permanent address credits so existing active addresses fit
 *   in each domain's capacity;
 * - keeps the legacy `seats_total` / `seats_used` mirrors in step.
 */

const BACKFILL_LOCK = "mail-service:workspace-sharing-billing-backfill";

export interface WorkspaceBackfillReport {
  nonActivePublicCleared: number;
  publicHoldersSet: number;
  memberSeatsCopied: number;
  poolSeatsDistributed: number;
  termsStarted: number;
  domainsWithCreditsAdded: number;
  legacyCountersSynced: number;
  unmatchedPoolSeats: Array<{ owner_pubkey: string; seats_total: number }>;
}

async function assertMigrated(db: Knex): Promise<void> {
  const [hasPublic, hasSeats, hasPacks] = await Promise.all([
    db.schema.hasColumn("address_holders", "is_public"),
    db.schema.hasColumn("domains", "member_seats_total"),
    db.schema.hasColumn("domains", "address_pack_credits"),
  ]);
  if (!hasPublic || !hasSeats || !hasPacks) {
    throw new Error("workspace sharing billing schema is not applied; run `pnpm migrate` first");
  }
}

export async function backfillWorkspaceSharingBilling(
  db: Knex,
  options: { now?: Date } = {},
): Promise<WorkspaceBackfillReport> {
  await assertMigrated(db);
  const now = options.now ?? new Date();

  return db.transaction(async (trx) => {
    await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [BACKFILL_LOCK]);

    const report: WorkspaceBackfillReport = {
      nonActivePublicCleared: 0,
      publicHoldersSet: 0,
      memberSeatsCopied: 0,
      poolSeatsDistributed: 0,
      termsStarted: 0,
      domainsWithCreditsAdded: 0,
      legacyCountersSynced: 0,
      unmatchedPoolSeats: [],
    };

    // Only active holders can carry the public flag.
    const cleared = await trx.raw(
      `update address_holders
       set is_public = false, updated_at = now()
       where status <> 'active' and is_public`,
    );
    report.nonActivePublicCleared = cleared.rowCount ?? 0;

    // One public holder per address that has active holders, chosen the same
    // way the old migration did: prefer the holder whose member row names
    // this address as its primary, else the oldest active holder.
    const publicSet = await trx.raw(`
      with chosen as (
        select distinct on (h.address_id) h.id
        from address_holders h
        left join workspace_members m
          on m.id = h.member_id
         and m.address_id = h.address_id
         and m.status <> 'revoked'
        where h.status = 'active'
          and not exists (
            select 1 from address_holders p
            where p.address_id = h.address_id
              and p.status = 'active'
              and p.is_public
          )
        order by h.address_id, (m.id is not null) desc, h.created_at asc, h.id asc
      )
      update address_holders h
      set is_public = true, updated_at = now()
      from chosen c
      where h.id = c.id and not h.is_public
    `);
    report.publicHoldersSet = publicSet.rowCount ?? 0;

    // Old per-domain seat totals become member seats; never lower a value
    // that is already higher (e.g. a native purchase made after migration).
    const copied = await trx.raw(`
      update domains
      set member_seats_total = greatest(member_seats_total, coalesce(seats_total, 0))
      where member_seats_total < coalesce(seats_total, 0)
    `);
    report.memberSeatsCopied = copied.rowCount ?? 0;

    // Preserve paid seats that lived only in the owner-level pool. The sum of
    // member_seats_total already includes any seats distributed on a previous
    // run, so a re-run sees no excess and is a no-op.
    if (await trx.schema.hasTable("legacy_seat_pools")) {
      const pools: Array<{ owner_pubkey: string; seats_total: number }> = await trx("legacy_seat_pools").select(
        "owner_pubkey",
        "seats_total",
      );
      for (const pool of pools) {
        const poolTotal = Number(pool.seats_total ?? 0);
        if (poolTotal <= 0) continue;
        const domains: Array<{ id: number; member_seats_total: number }> = await trx("domains")
          .where({ owner_pubkey: pool.owner_pubkey })
          .orderBy("created_at", "asc")
          .orderBy("id", "asc")
          .select("id", "member_seats_total");
        const assigned = domains.reduce((sum, d) => sum + Number(d.member_seats_total ?? 0), 0);
        const excess = poolTotal - assigned;
        if (excess <= 0) continue;
        if (domains.length === 0) {
          report.unmatchedPoolSeats.push({ owner_pubkey: pool.owner_pubkey, seats_total: excess });
          continue;
        }
        const counts: Array<{ domain_id: number; count: string }> = await trx("addresses")
          .whereIn(
            "domain_id",
            domains.map((d) => d.id),
          )
          .where({ status: "active" })
          .groupBy("domain_id")
          .select("domain_id")
          .count<{ domain_id: number; count: string }[]>("id as count");
        const activeByDomain = new Map(counts.map((c) => [Number(c.domain_id), Number(c.count)]));
        const target = domains.find((d) => (activeByDomain.get(d.id) ?? 0) > 0) ?? domains[0];
        await trx("domains")
          .where({ id: target.id })
          .increment("member_seats_total", excess)
          .update({ updated_at: now });
        report.poolSeatsDistributed += excess;
      }
    }

    // Active verified domains get a one-year term starting now unless a term
    // already exists.
    const termRows = await trx.raw(
      `
      update domains
      set term_started_at = coalesce(term_started_at, ?::timestamptz),
          term_expires_at = coalesce(
            term_expires_at,
            coalesce(term_started_at, ?::timestamptz) + interval '1 year'
          ),
          updated_at = now()
      where status = 'active'
        and verified_at is not null
        and term_expires_at is null
      returning id
      `,
      [now, now],
    );
    report.termsStarted = termRows.rowCount ?? 0;

    // Existing active addresses must stay inside each domain's address credit
    // capacity. Never lower credits already bought or granted.
    const credits = await trx.raw(`
      with needed as (
        select d.id,
               greatest(
                 0,
                 (select count(*) from addresses a where a.domain_id = d.id and a.status = 'active')::int
                 - 2 * (select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active')::int
               ) as required
        from domains d
      )
      update domains d
      set address_pack_credits = greatest(d.address_pack_credits, n.required),
          updated_at = now()
      from needed n
      where n.id = d.id and d.address_pack_credits < n.required
      returning d.id
    `);
    report.domainsWithCreditsAdded = credits.rowCount ?? 0;

    // Keep the legacy mirrors in step with the derived counters.
    const synced = await trx.raw(
      `
      with used as (
        select d.id,
               case
                 when d.term_expires_at > ?::timestamptz then (
                   select count(*) from workspace_members m
                   where m.domain_id = d.id and m.status = 'active'
                 )::int
                 else 0
               end as used
        from domains d
      )
      update domains d
      set seats_total = d.member_seats_total,
          seats_used = u.used,
          updated_at = now()
      from used u
      where u.id = d.id
        and (d.seats_total is distinct from d.member_seats_total or d.seats_used is distinct from u.used)
      `,
      [now],
    );
    report.legacyCountersSynced = synced.rowCount ?? 0;

    return report;
  });
}

export interface WorkspaceParityDifference {
  check: string;
  detail: string;
}

export interface WorkspaceParityResult {
  ok: boolean;
  counts: {
    domains: number;
    addresses: number;
    activeAddresses: number;
    activeHolders: number;
    publicHolders: number;
    members: number;
    legacySeatPools: number;
    memberSeatsTotal: number;
    addressPackCredits: number;
  };
  differences: WorkspaceParityDifference[];
}

async function assertSchema(db: Knex): Promise<void> {
  const [hasPublic, hasSeats, hasPacks, hasLegacyPools] = await Promise.all([
    db.schema.hasColumn("address_holders", "is_public"),
    db.schema.hasColumn("domains", "member_seats_total"),
    db.schema.hasColumn("domains", "address_pack_credits"),
    db.schema.hasTable("legacy_seat_pools"),
  ]);
  if (!hasPublic || !hasSeats || !hasPacks || !hasLegacyPools) {
    throw new Error("workspace sharing billing schema is not applied; run `pnpm migrate` first");
  }
}

export async function checkWorkspaceSharingBillingParity(
  db: Knex,
  options: { now?: Date } = {},
): Promise<WorkspaceParityResult> {
  await assertSchema(db);
  const now = options.now ?? new Date();
  const differences: WorkspaceParityDifference[] = [];

  // 1. Non-active holders must never carry the public flag.
  const nonActivePublic: Array<{ id: number; address_id: number }> = await db("address_holders")
    .whereNot("status", "active")
    .where("is_public", true)
    .select("id", "address_id");
  for (const row of nonActivePublic) {
    differences.push({
      check: "public-holder-inactive",
      detail: `holder ${row.id} on address ${row.address_id} is not active but is_public is true`,
    });
  }

  // 2. Every address with active holders has exactly one active public holder,
  // and active addresses have at least one active holder.
  const holderIssues: Array<{
    id: number;
    local_part: string;
    domain: string;
    status: string;
    active_holders: number;
    public_holders: number;
  }> = (
    await db.raw(`
      select a.id, a.local_part, a.domain, a.status,
        (select count(*) from address_holders h where h.address_id = a.id and h.status = 'active')::int as active_holders,
        (select count(*) from address_holders h where h.address_id = a.id and h.status = 'active' and h.is_public)::int as public_holders
      from addresses a
      where (a.status = 'active' and (select count(*) from address_holders h where h.address_id = a.id and h.status = 'active') = 0)
         or (select count(*) from address_holders h where h.address_id = a.id and h.status = 'active') > 0
            and (select count(*) from address_holders h where h.address_id = a.id and h.status = 'active' and h.is_public) <> 1
    `)
  ).rows;
  for (const row of holderIssues) {
    differences.push({
      check: "public-holder-count",
      detail: `${row.local_part}@${row.domain} (${row.status}) has ${row.active_holders} active holders and ${row.public_holders} public`,
    });
  }

  // 3. The public holder must be the deterministic choice (primary member
  // holder, else oldest active holder).
  const wrongPublic: Array<{ id: number; local_part: string; domain: string; expected_id: number; actual_id: number | null }> =
    (
      await db.raw(`
        with chosen as (
          select distinct on (h.address_id) h.address_id, h.id
          from address_holders h
          left join workspace_members m
            on m.id = h.member_id
           and m.address_id = h.address_id
           and m.status <> 'revoked'
          where h.status = 'active'
          order by h.address_id, (m.id is not null) desc, h.created_at asc, h.id asc
        )
        select a.id, a.local_part, a.domain, c.id as expected_id,
          (select h.id from address_holders h where h.address_id = a.id and h.status = 'active' and h.is_public limit 1) as actual_id
        from addresses a
        join chosen c on c.address_id = a.id
        where (select h.id from address_holders h where h.address_id = a.id and h.status = 'active' and h.is_public limit 1)
              is distinct from c.id
      `)
    ).rows;
  for (const row of wrongPublic) {
    differences.push({
      check: "public-holder-choice",
      detail: `${row.local_part}@${row.domain} public holder is ${row.actual_id ?? "none"}, expected ${row.expected_id}`,
    });
  }

  // 4. Domain counters, term consistency and address credit capacity.
  type DomainRow = {
    id: number;
    domain: string;
    status: string;
    verified_at: Date | string | null;
    term_started_at: Date | string | null;
    term_expires_at: Date | string | null;
    member_seats_total: number;
    address_pack_credits: number;
    seats_total: number;
    seats_used: number;
    active_members: number;
    active_addresses: number;
  };
  const domains: DomainRow[] = (
    await db.raw(`
      select d.*,
        (select count(*) from workspace_members m where m.domain_id = d.id and m.status = 'active')::int as active_members,
        (select count(*) from addresses a where a.domain_id = d.id and a.status = 'active')::int as active_addresses
      from domains d
      order by d.id
    `)
  ).rows;
  for (const d of domains) {
    const label = `${d.domain} (id ${d.id})`;
    const seats = Number(d.member_seats_total ?? 0);
    const packs = Number(d.address_pack_credits ?? 0);
    const activeMembers = Number(d.active_members ?? 0);
    const activeAddresses = Number(d.active_addresses ?? 0);
    if (seats < 0) differences.push({ check: "member-seats-negative", detail: `${label} member_seats_total=${seats}` });
    if (packs < 0) differences.push({ check: "address-credits-negative", detail: `${label} address_pack_credits=${packs}` });
    if (Number(d.seats_total ?? 0) !== seats) {
      differences.push({
        check: "legacy-seats-total",
        detail: `${label} seats_total=${d.seats_total} member_seats_total=${seats}`,
      });
    }
    const termActive = d.term_expires_at != null && new Date(d.term_expires_at).getTime() > now.getTime();
    const expectedUsed = termActive ? activeMembers : 0;
    if (Number(d.seats_used ?? 0) !== expectedUsed) {
      differences.push({
        check: "legacy-seats-used",
        detail: `${label} seats_used=${d.seats_used}, expected ${expectedUsed} (term ${termActive ? "active" : "inactive"})`,
      });
    }
    const hasStart = d.term_started_at != null;
    const hasEnd = d.term_expires_at != null;
    if (hasStart !== hasEnd) {
      differences.push({
        check: "term-pair",
        detail: `${label} term_started_at=${d.term_started_at ?? "null"} term_expires_at=${d.term_expires_at ?? "null"}`,
      });
    }
    if (hasStart && hasEnd && new Date(d.term_expires_at!).getTime() <= new Date(d.term_started_at!).getTime()) {
      differences.push({
        check: "term-order",
        detail: `${label} term ends at or before it starts`,
      });
    }
    if (d.status === "active" && d.verified_at != null && (!hasStart || !hasEnd)) {
      differences.push({
        check: "term-missing",
        detail: `${label} is active and verified but has no term`,
      });
    }
    const requiredCredits = Math.max(0, activeAddresses - 2 * activeMembers);
    if (packs < requiredCredits) {
      differences.push({
        check: "address-capacity",
        detail: `${label} has ${activeAddresses} active addresses, ${
          2 * activeMembers
        } included credits and ${packs} pack credits; needs at least ${requiredCredits}`,
      });
    }
  }

  // 5. Every paid seat from the legacy owner-level pool must still be
  // represented on a domain owned by that owner.
  const pools: Array<{
    owner_pubkey: string;
    seats_total: number;
    assigned: number;
  }> = (
    await db.raw(`
      select p.owner_pubkey, p.seats_total,
             coalesce(sum(d.member_seats_total), 0)::int as assigned
      from legacy_seat_pools p
      left join domains d on d.owner_pubkey = p.owner_pubkey
      group by p.owner_pubkey, p.seats_total
    `)
  ).rows;
  for (const pool of pools) {
    const expected = Number(pool.seats_total ?? 0);
    const assigned = Number(pool.assigned ?? 0);
    if (assigned < expected) {
      differences.push({
        check: "legacy-pool-conservation",
        detail: `owner ${pool.owner_pubkey} has ${assigned} member seats on domains but legacy pool has ${expected}`,
      });
    }
  }

  const count = async (query: Knex.QueryBuilder) => Number((await query.count<{ count: string }[]>("* as count").first())?.count ?? 0);
  const totals = await db("domains")
    .select(
      db.raw("coalesce(sum(member_seats_total), 0)::int as seats"),
      db.raw("coalesce(sum(address_pack_credits), 0)::int as credits"),
    )
    .first();

  const counts = {
    domains: await count(db("domains")),
    addresses: await count(db("addresses")),
    activeAddresses: await count(db("addresses").where({ status: "active" })),
    activeHolders: await count(db("address_holders").where({ status: "active" })),
    publicHolders: await count(db("address_holders").where({ is_public: true })),
    members: await count(db("workspace_members")),
    legacySeatPools: await count(db("legacy_seat_pools")),
    memberSeatsTotal: Number(totals?.seats ?? 0),
    addressPackCredits: Number(totals?.credits ?? 0),
  };

  return { ok: differences.length === 0, counts, differences };
}
