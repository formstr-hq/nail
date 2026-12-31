import dns, { Resolver } from "node:dns/promises";
import type { Db } from "../db.js";
import { ensureDkimKey } from "./dkim.js";

/**
 * Domain verification and onboarding, as the backend does it
 * (services/domainDns.ts `verifyDomain` / `completeDomainOnboarding`):
 *
 * 1. The owner publishes `_mailstr-verify.<domain>` TXT = their token. Found
 *    → the domain becomes active (and verified_at is set).
 * 2. Onboarding, on every verify of an active domain (so a domain activated
 *    before this logic still gets them):
 *    - the bridge identity `_smtp@<domain>`, copied from the platform's
 *      `_smtp`, so one shared bridge cannot drift between domains;
 *    - a DKIM key in mailcow's Redis, so outbound mail is signed.
 *
 * Outcomes are results, not errors: "not verified yet" is the normal state
 * while DNS propagates. A resolver failure is `error` (503, try again).
 */

export type TxtResolver = (name: string) => Promise<string[][]>;

/** Public resolvers by default, so a cached negative answer nearby cannot block verification. */
export function makeResolver(servers: string[]): TxtResolver {
  if (servers.length === 0) return (name) => dns.resolveTxt(name);
  const resolver = new Resolver({ timeout: 5000, tries: 2 });
  resolver.setServers(servers);
  return (name) => resolver.resolveTxt(name);
}

export interface OnboardingOutcome {
  bridgeIdentity: "created" | "exists" | "failed";
  dkim: "created" | "exists" | "unavailable";
  dkimTxtValue?: string;
  problems: string[];
}

export type VerifyOutcome =
  | { status: "verified"; onboarding?: OnboardingOutcome }
  | { status: "no-token"; expected: string; found: string[] }
  | { status: "not-found"; expected: string }
  | { status: "error"; message: string };

export async function checkDomainDns(domain: string, token: string, resolve: TxtResolver): Promise<VerifyOutcome> {
  let records: string[][];
  try {
    records = await resolve(`_mailstr-verify.${domain}`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return { status: "not-found", expected: token };
    return { status: "error", message: (err as Error).message };
  }
  // A long TXT value arrives split into chunks; join each record first.
  const found = records.map((chunks) => chunks.join(""));
  if (found.includes(token)) return { status: "verified" };
  return { status: "no-token", expected: token, found };
}

/** Live holder of `_smtp@<domain>`, if any. */
async function smtpHolder(db: Db, domain: string): Promise<string | null> {
  const row = await db("addresses as a")
    .join("address_holders as h", function () {
      this.on("h.address_id", "=", "a.id").andOnVal("h.status", "=", "active");
    })
    .where({ "a.local_part": "_smtp", "a.domain": domain, "a.status": "active" })
    .first("h.pubkey");
  return row?.pubkey ?? null;
}

export async function completeOnboarding(db: Db, domain: { id: number; domain: string }, platformDomain: string): Promise<OnboardingOutcome> {
  const problems: string[] = [];

  let bridgeIdentity: OnboardingOutcome["bridgeIdentity"] = "failed";
  try {
    if (await smtpHolder(db, domain.domain)) {
      bridgeIdentity = "exists";
    } else {
      const bridgePubkey = platformDomain ? await smtpHolder(db, platformDomain) : null;
      if (!bridgePubkey) {
        problems.push(`no _smtp record for ${platformDomain || "the platform domain"} to copy`);
      } else {
        await db.transaction(async (trx) => {
          const [address] = await trx("addresses")
            .insert({ local_part: "_smtp", domain: domain.domain, domain_id: domain.id, status: "active" })
            .returning("id");
          await trx("address_holders").insert({ address_id: address.id, pubkey: bridgePubkey, is_public: true });
        });
        bridgeIdentity = "created";
      }
    }
  } catch (err) {
    problems.push(`bridge identity failed: ${(err as Error).message}`);
  }

  const dkim = await ensureDkimKey(domain.domain);
  if (dkim.status === "unavailable") problems.push(`DKIM unavailable: ${dkim.reason}`);

  return {
    bridgeIdentity,
    dkim: dkim.status,
    dkimTxtValue: dkim.status === "unavailable" ? undefined : dkim.key.dnsTxtValue,
    problems,
  };
}

export async function verifyDomain(
  db: Db,
  domain: { id: number; domain: string; status: string; dns_token: string | null; verified_at: Date | null },
  resolve: TxtResolver,
  platformDomain: string,
): Promise<VerifyOutcome> {
  if (domain.status === "active" && domain.verified_at) {
    return { status: "verified", onboarding: await completeOnboarding(db, domain, platformDomain) };
  }
  if (!domain.dns_token) return { status: "error", message: "no verification token; rotate one first" };

  const outcome = await checkDomainDns(domain.domain, domain.dns_token, resolve);
  if (outcome.status !== "verified") return outcome;

  await db("domains").where({ id: domain.id }).update({ verified_at: db.fn.now(), status: "active", updated_at: db.fn.now() });
  return { status: "verified", onboarding: await completeOnboarding(db, domain, platformDomain) };
}
