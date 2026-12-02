// Same list as formstr-backend src/utils/reservedNames.ts, which still owns it.
// Kept identical so both answer reserved names the same way; this copy
// becomes the owner when the backend proxies NIP-05 to the mail service.
/**
 * Localparts nobody may purchase or register. These are role/system and
 * brand addresses: letting a user buy `postmaster@` or `hello@` would lock the
 * operator out of its own routing and let someone impersonate the service.
 *
 * The check is case-insensitive and subaddress-agnostic — `Hello`, `hello`, and
 * `hello+tag` all collapse to `hello`, mirroring how NIP-05 lookup and the
 * bridge normalize a localpart.
 */
const RESERVED = new Set<string>([
  // RFC 2142 role mailboxes + common admin aliases
  "postmaster",
  "abuse",
  "hostmaster",
  "webmaster",
  "noc",
  "security",
  "admin",
  "administrator",
  "root",
  // service / support
  "hello",
  "hi",
  "support",
  "help",
  "contact",
  "info",
  "sales",
  "billing",
  "payments",
  "team",
  "staff",
  "office",
  // no-reply style senders
  "noreply",
  "no-reply",
  "donotreply",
  "do-not-reply",
  "mailer-daemon",
  "daemon",
  // brand / product
  "formstr",
  "mailstr",
  "mail",
  "nostr",
  "official",
]);

/** Collapse an address or localpart to the name a reservation matches against. */
export function normalizeReservedName(name: string): string {
  const at = name.indexOf("@");
  const local = at > 0 ? name.slice(0, at) : name;
  const plus = local.indexOf("+");
  return (plus > 0 ? local.slice(0, plus) : local).trim().toLowerCase();
}

export function isReservedName(name: string): boolean {
  return RESERVED.has(normalizeReservedName(name));
}
