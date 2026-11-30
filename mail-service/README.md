# mail-service

Mailstr's own address directory: which npub each address belongs to, and
which workspace domains mail is routed for. It is replacing the formstr
backend as the owner of NIP-05 records, so that mail keeps working when the
backend (which keeps payments) is down.

**Status: not in the mail path yet.** This first version serves the read
endpoints the bridge and the NIP-05 well-known use, with the same paths,
status codes and bodies as the backend. Nothing points at it until its answers
are shown to match the backend's; that switch is a deployment change.

## Endpoints

| Path | Who calls it | Answer |
|---|---|---|
| `GET /.well-known/nostr.json?name=` | NIP-05 clients (via nginx, which sets `X-Forwarded-Host`) | `{"names":{"<name as asked>":"<pubkey>"}}` |
| `GET /api/nip-05?name=` | same; the path nginx proxies the well-known to | same |
| `GET /api/nip-05/resolve?address=` | bridge, and clients, for workspace domains | `{"pubkey","address"}` or 404 |
| `GET /api/domains/resolve?address=` | same handler | same |
| `GET /api/domains/managed` | bridge (Postfix socketmap) | `{"domains":[...]}`, bearer key if `DOMAIN_DIRECTORY_KEY` is set |
| `GET /health` | orchestrator | `{"ok":true}` |

Rules (identical to the backend after its NIP-05 fixes): names match
case-insensitively and are stored lowercase; a revoked address does not
resolve; an unclaimed reserved name answers with `ADMIN_PUBKEY`; a repeated
query parameter is a 400.

## Data model

- `domains`: workspace domains and their status.
- `addresses`: a name (`local_part@domain`), live or revoked. One live address per name.
- `address_holders`: the npub an address routes to. Exactly one live holder
  per address today, enforced by the database. Holders live in their own
  table so group aliases can add holders later without rewriting addresses.

## Running

```sh
cp .env.example .env    # set DATABASE_URL to the service's own Postgres
pnpm install
pnpm dev                # applies migrations on start, then listens on :5070
```

Migrations are additive and run on start (`pnpm migrate` / `pnpm migrate down`
run them by hand).

## Tests

```sh
pnpm test                                   # unit tests; DB suite skipped
TEST_DATABASE_URL=postgresql://…/mailsvc_test pnpm test   # + endpoint tests on real Postgres
```

The DB suite refuses any database whose name does not end in `_test`, and
drops and re-creates the schema each run.
