# Mail service: account API (Phase 1, PRs 6+7)

**Status:** implemented on `pr/mail-service-account-api` (2026-12-02). The
open points below are deployment decisions; the code reads its settings from
the environment and degrades as described when they are unset.

The authenticated read and write endpoints that let the formstr backend hand
NIP-05 and workspace management to the mail service. Deployed dormant: nothing
calls them until the backend proxies to them (a later PR), and writes switch
over together with reads.

Every endpoint is wire-compatible with the backend on `main` (`f964164`):
same path, method, status codes and JSON shape. Where the backend returns raw
database rows, the mail service returns the same fields.

## Decisions (agreed 2026-12-02)

- **Storage seat grants**: the mail service calls the storage-plans service
  itself, best-effort exactly as the backend does today (option a).
- **No end-to-end parity for authenticated endpoints**: covered by tests
  against the backend's documented behaviour instead.
- **Identifiers**: the API speaks the backend's numeric ids for imported rows
  (`legacy_*` columns), in responses and in path parameters. Rows created
  natively by the mail service take ids from 10,000,000 up, so the two ranges
  never collide while the backend still creates rows. The real identifier of
  an address is `(local_part, domain)`; a later client change can move the API
  to names and retire numeric ids.

## Authentication: NIP-98

Same checks as the backend's `validateNostrAuth`: `Authorization: Nostr
<base64 event>`, kind 27235, `created_at` within 60 s, `u` tag hostname + path
+ query equal to the request, `method` tag equal, `payload` tag (when present
on POST/PUT/PATCH) equal to sha256(JSON body), id and Schnorr signature valid.

One difference, required for the proxy step: the `u` tag may name any host in
`AUTH_HOSTS` (empty unless configured; set it to the backend's public host(s)
before the proxy is enabled). The backend will forward the
client's original header unchanged, so the signed URL is the backend's public
one (`api.formstr.app/...`). Accepting it is safe because the signature still
binds method, path, query, body and a 60 s window; the host list only says
which public names this service answers for.

## Endpoints

### Public reads (no auth) — added to the existing public surface

| Endpoint | Backend source | Answer |
|---|---|---|
| `GET /api/domains/check?address=` | `checkAddressHandler` | `{available: !held}` (case-insensitive, revoked = available) |
| `GET /api/domains/served?domain=` | `checkDomainServedHandler` | `{served, platform}`: platform domain, or an active workspace domain |
| `GET /api/nip-05/get-pubkey/:nip05` | `getPubkeyByNip05Handler` | `{pubkey, nip05}` or 404 |
| `GET /api/wkd/hu/:hash` (+ HEAD), `/api/wkd/policy` | `serveWkdKeyHandler`, policy | binary key / 404 by `X-Forwarded-Host` domain; policy `auth-submit\n` |

These are public, so the existing parity tool covers them.

### Authenticated reads

| Endpoint | Backend source | Data |
|---|---|---|
| `GET /api/nip-05/get-nip05` | raw `nip05` rows of the caller's held addresses, 404 if none | `id` (backend id), `pubkey`, `nip05`, `domain`, `wkd_hash`, `pgp_pubkey_b64` |
| `GET /api/domains/mine` | owner's domain rows + `seat_pool` (pool view + this domain's `seats_used`), and `seats` (owner view with per-domain usage) | raw domain columns incl. legacy `seats_total`/`seats_used`, `dns_token` |
| `GET /api/domains/:domain/dns` | owner only; `buildDnsRecords` with the DKIM value read from mailcow's Redis | needs Redis read access (see open points) |
| `GET /api/domains/:domain/members` | owner/admin; members (not revoked) with primary `address`/`local_part`, `addresses[]` (held links), and the domain's seat view | member rows + link rows with backend ids |
| `GET /api/workspace/seats` | `getOwnerSeats(caller)` | pool view + per-domain usage |

### Authenticated writes

| Endpoint | Backend source | Side effects |
|---|---|---|
| `POST /api/domains/:domain/members` | assign: validations (hex pubkey, local part charset, npub binding, domain active, name free), consume a seat, clear a revoked name, create the address, add/reactivate the member and link | seat pool + per-domain counter; storage grant reconcile (best-effort) |
| `DELETE /api/domains/:domain/members/:pubkey` | revoke a member and every address they hold | release seats; storage grant return (best-effort) |
| `DELETE /api/domains/:domain/addresses/:nip05Id` | revoke one address (owner's address refused) | release a seat; storage grant return |
| `POST /api/domains` | register / take over a pending claim; owner member row; DNS records | — |
| `DELETE /api/domains/:domain` | owner; refused while addresses are held; revoked addresses deleted first | seat pool recount; storage grant return |
| `POST /api/domains/:domain/rotate-token` | owner; new DNS token | — |
| `PUT /api/wkd` | publish a PGP key on an address the caller holds (by row) | — |

## Out of this PR

- **Domain verify / onboarding** (`POST /api/domains/:domain/verify`): live DNS
  lookups, DKIM keypair in mailcow's Redis, bridge identity (`_smtp`). Next PR.
- **Payment fulfilment**: buying a name, crediting seats, admin mailbox
  creation — live in the backend's payment code. The handoff (idempotent, by
  order id) is its own PR.
- **Admin endpoints** (`admin/all`, admin domain status / delete, admin
  `PUT /api/nip-05`): later.
- **Mail discovery and `send-wrap`**: discovery points clients at the
  backend's `/api/mails/send-wrap` for *sending*; that is on the mail path and
  must move too, in its own PR.

## Data (migration 003)

- `addresses`: `wkd_hash`, `pgp_pubkey_b64` (WKD + `get-nip05`).
- `domains`: legacy per-domain `seats_total`, `seats_used` (returned raw and
  used for `domain_used`).
- `workspace_members`: the backend's `domain_members` columns + `legacy_id`.
- `address_holders`: `member_id` (link to the member), `legacy_link_id` (the
  backend `domain_member_addresses.id`, exposed as the link `id`), `claimed_at`.
- `seat_pools`: `owner_pubkey`, `seats_total`, `seats_used` — imported from the
  backend's effective view (pool row, or the seed it would compute).
- Sequences of every table whose id is exposed restart at 10,000,000.

The import extends to members, links and seat pools; the existing rule set is
unchanged.

## Open points (need a decision before deploy, not before code)

1. **Seat pool seeds read payment tables.** For an owner without a pool row the
   backend computes one from `domains` plus active `workspace_orders` and
   `invoices`. To import that exactly, the read-only role needs SELECT on
   `workspace_orders` and on `invoices (product, pubkey, product_id)` too.
2. **The DNS view reads DKIM keys from mailcow's Redis.** **Decided:** the
   mail service joins mailcow's network (it will also write DKIM keys when it
   owns domain onboarding). The mail service
   would need the Redis host/password and to join mailcow's Docker network
   (read-only use; writing keys is the onboarding PR). Best-effort in the
   backend too: without Redis the DKIM record shows the same placeholder the
   backend shows when Redis is unreachable.
3. **Storage-plans authenticates its callers.** The backend signs NIP-98
   requests with its `SERVICE_IDENTITY`, and the storage orchestrator only
   accepts keys enabled in its `service_account` table. **Decided:** the mail
   service gets its own key, and its npub must be **registered in the
   orchestrator's `service_account` table** before deploy
   (`npm run register:service -- <npub> --label mail-service` in the
   orchestrator's `packages/db`; README "Deploying", step 6). Without it,
   grant moves are skipped and logged — best-effort, as they are today.

## Tests

No end-to-end parity for these, so each endpoint is tested against a real
Postgres for: the success shape field by field, every error status the backend
returns, authorization (owner / admin / member / stranger), id exposure
(backend ids in, backend ids out; native ids ≥ 10,000,000), and side effects
(seat counters, storage-plans calls, best-effort failure).
