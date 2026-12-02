import { isReservedName } from "./reservedNames.js";

/**
 * Resolution rules, pure so they are testable without a database.
 *
 * They match what the backend answers after its NIP-05 fixes (revoked
 * addresses do not resolve; names match case-insensitively), because the
 * bridge and every client read these answers and must not notice the switch.
 */

/**
 * Split `local@domain` at the FIRST '@' (as the backend does), lowercased for
 * lookup. Null when there is no '@' to split on.
 */
export function parseAddress(address: string): { localPart: string; domain: string } | null {
  const at = address.indexOf("@");
  if (at === -1) return null;
  return { localPart: address.slice(0, at).toLowerCase(), domain: address.slice(at + 1).toLowerCase() };
}

/**
 * The well-known's `names` map for one requested name.
 *
 * Keyed by the name exactly as asked: a client reads `names[<what it asked
 * for>]`, so answering under a different spelling would look like a miss. An
 * unclaimed reserved name answers with the operator key, so it reads as taken
 * and its mail reaches the operator instead of bouncing.
 */
export function wellKnownNames(
  name: string,
  pubkey: string | null,
  adminPubkey: string,
): Record<string, string> {
  if (pubkey) return { [name]: pubkey };
  if (adminPubkey && isReservedName(name)) return { [name]: adminPubkey };
  return {};
}

/** A query parameter that must appear exactly once; a repeat arrives as an array. */
export function single(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
