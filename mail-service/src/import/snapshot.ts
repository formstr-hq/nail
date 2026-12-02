import type { Knex } from "knex";
import type { LegacySnapshot } from "./plan.js";

/**
 * Read the backend's address tables as one consistent snapshot.
 *
 * READ ONLY + REPEATABLE READ: the import cannot write to the backend even by
 * mistake, and the three reads see the same moment, so a member revoked
 * between them cannot produce a half-applied state.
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
          .select("id", "domain", "owner_pubkey", "status", "dns_token", "verified_at", "created_at"),
        nip05: await trx("nip05").orderBy("id").select("id", "pubkey", "nip05", "domain"),
        links: await trx("domain_member_addresses as dma")
          .join("domain_members as dm", "dm.id", "dma.member_id")
          .select("dma.nip05_id", "dma.status as link_status", "dm.status as member_status"),
      };
    },
    { readOnly: true },
  );
}
