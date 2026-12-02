import type { Knex } from "knex";
import type { LegacySeatPool, LegacySnapshot } from "./plan.js";

/**
 * Read the backend's tables as one consistent snapshot.
 *
 * READ ONLY + REPEATABLE READ: the import cannot write to the backend even by
 * mistake, and every read sees the same moment, so a member revoked between
 * two reads cannot produce a half-applied state.
 */
export async function readLegacySnapshot(legacy: Knex): Promise<LegacySnapshot> {
  if (!(await legacy.schema.hasTable("nip05"))) {
    throw new Error("legacy database has no `nip05` table — is LEGACY_DATABASE_URL the backend database?");
  }
  return legacy.transaction(
    async (trx) => {
      await trx.raw("set transaction isolation level repeatable read read only");
      return {
        domains: await trx("domains")
          .orderBy("id")
          .select(
            "id",
            "domain",
            "owner_pubkey",
            "status",
            "dns_token",
            "verified_at",
            "created_at",
            "seats_total",
            "seats_used",
          ),
        nip05: await trx("nip05").orderBy("id").select("id", "pubkey", "nip05", "domain", "wkd_hash", "pgp_pubkey_b64"),
        links: await trx("domain_member_addresses as dma")
          .join("domain_members as dm", "dm.id", "dma.member_id")
          .orderBy("dma.id")
          .select(
            "dma.id",
            "dma.member_id",
            "dma.nip05_id",
            "dma.claimed_at",
            "dma.created_at",
            "dma.status as link_status",
            "dm.status as member_status",
          ),
        members: await trx("domain_members")
          .orderBy("id")
          .select(
            "id",
            "domain_id",
            "pubkey",
            "role",
            "status",
            "nip05_id",
            "invited_by",
            "claimed_at",
            "revoked_at",
            "created_at",
          ),
        seatPools: await readSeatPools(trx),
        admins: await readAdmins(trx),
      };
    },
    { readOnly: true },
  );
}

/** The backend's operators: `users.role = 'admin'`. */
async function readAdmins(trx: Knex.Transaction): Promise<string[]> {
  try {
    const rows: Array<{ pubkey: string }> = await trx("users").where({ role: "admin" }).select("pubkey");
    return rows.map((r) => r.pubkey);
  } catch (error) {
    if ((error as { code?: string }).code === "42501") {
      throw new Error(
        "the import's database role cannot read the backend's operators. Grant: " +
          "`grant select (pubkey, role) on users to mailsvc_reader;`",
      );
    }
    throw error;
  }
}

/**
 * Every owner's seat pool as the backend would report it.
 *
 * Owners with a `workspace_seat_pools` row: that row. Owners without one: the
 * seed the backend computes on read (`computeSeatPoolSeed`) — the sum of the
 * legacy per-domain counters on the domains they own, plus active seat orders
 * whose domain no longer exists (owned by them directly, or, for orders from
 * before owners were recorded, through the paying invoice). The backend never
 * stores that seed until a write needs the pool, so the import computes it the
 * same way.
 */
async function readSeatPools(trx: Knex.Transaction): Promise<LegacySeatPool[]> {
  try {
    return await readSeatPoolsOrThrow(trx);
  } catch (error) {
    if ((error as { code?: string }).code === "42501") {
      throw new Error(
        "the import's database role cannot read the seat tables. Grant: " +
          "`grant select on workspace_seat_pools, workspace_orders to mailsvc_reader; " +
          "grant select (id, product, pubkey, product_id) on invoices to mailsvc_reader;`",
      );
    }
    throw error;
  }
}

async function readSeatPoolsOrThrow(trx: Knex.Transaction): Promise<LegacySeatPool[]> {
  const pools: LegacySeatPool[] = await trx("workspace_seat_pools").select("owner_pubkey", "seats_total", "seats_used");
  const pooled = new Set(pools.map((p) => p.owner_pubkey));

  let seeds: LegacySeatPool[];
  {
    const result = await trx.raw(
      `
      with legacy as (
        select owner_pubkey, coalesce(sum(seats_total), 0)::int as total, coalesce(sum(seats_used), 0)::int as used
        from domains group by owner_pubkey
      ),
      owned_orphans as (
        select owner_pubkey, coalesce(sum(seats), 0)::int as seats
        from workspace_orders wo
        where status = 'active' and owner_pubkey is not null
          and not exists (select 1 from domains d where d.id = wo.domain_id)
        group by owner_pubkey
      ),
      unowned_orphans as (
        select i.pubkey as owner_pubkey, coalesce(sum(wo.seats), 0)::int as seats
        from workspace_orders wo join invoices i on i.product_id = wo.id
        where i.product = 'workspace' and wo.owner_pubkey is null and wo.status = 'active'
          and not exists (select 1 from domains d where d.id = wo.domain_id)
        group by i.pubkey
      ),
      owners as (
        select owner_pubkey from legacy
        union select owner_pubkey from owned_orphans
        union select owner_pubkey from unowned_orphans
      )
      select o.owner_pubkey,
             coalesce(l.total, 0) + coalesce(oo.seats, 0) + coalesce(uo.seats, 0) as seats_total,
             coalesce(l.used, 0) as seats_used
      from owners o
      left join legacy l on l.owner_pubkey = o.owner_pubkey
      left join owned_orphans oo on oo.owner_pubkey = o.owner_pubkey
      left join unowned_orphans uo on uo.owner_pubkey = o.owner_pubkey
      `,
    );
    seeds = result.rows;
  }

  return [...pools, ...seeds.filter((s) => !pooled.has(s.owner_pubkey))];
}
