# mail-service

Mailstr's own address directory: which npub each address belongs to, and
which workspace domains mail is routed for. It is replacing the formstr
backend as the owner of NIP-05 records, so that mail keeps working when the
backend (which keeps payments) is down.

**Status: not in the mail path yet.** It imports the backend's addresses,
serves the read endpoints the bridge and the NIP-05 well-known use (same
paths, status codes and bodies as the backend), and ships a parity tool that
proves both answer identically. Nothing points at it until parity is clean;
that switch is a deployment change.

## Endpoints

| Path | Who calls it | Answer |
|---|---|---|
| `GET /.well-known/nostr.json?name=` | NIP-05 clients (via nginx, which sets `X-Forwarded-Host`) | `{"names":{"<name as asked>":"<pubkey>"}}` |
| `GET /api/nip-05?name=` | same; the path nginx proxies the well-known to | same |
| `GET /api/nip-05/resolve?address=` | bridge, and clients, for workspace domains | `{"pubkey","address"}` or 404 |
| `GET /api/domains/resolve?address=` | same handler | same |
| `GET /api/domains/managed` | bridge (Postfix socketmap) | `{"domains":[...]}`, bearer key if `DOMAIN_DIRECTORY_KEY` is set |
| `GET /health` | orchestrator | `200 {"ok":true,"ready":true}`; `503` until the first successful import |

**Until an import has succeeded, every lookup answers `503 {"error":"Directory
not loaded yet"}` and `/health` is 503.** An empty directory would otherwise
answer "not found" for every address, which the bridge turns into a permanent
bounce; a 503 makes it retry.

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
- `import_runs`: every import, with its report; the directory serves only
  after one has succeeded. `legacy_id` / `legacy_nip05_id` link rows to the
  backend rows they came from.

## Importing from the backend

```sh
DATABASE_URL=<this service> LEGACY_DATABASE_URL=<backend, read-only role is enough> pnpm import:legacy
# in the image: docker run --rm -e DATABASE_URL=… -e LEGACY_DATABASE_URL=… <image> node dist/import/cli.js
```

- Reads the backend in one READ ONLY, REPEATABLE READ transaction, and
  refuses to write into a database that has a `nip05` table (the backend's).
- Applies the backend's rules: an address is live if it has no workspace
  links or a held one; names are lowercased; on a case collision the spelling
  a lowercase lookup reaches in the backend stays live.
- Safe to re-run at any time: rows are matched by backend id, addresses the
  backend revoked or deleted are revoked here, deleted domains are removed.
  Rows created natively in this service are never touched. One transaction
  under an advisory lock, recorded in `import_runs` (failures too).
- Prints a report: rows it could not import (no domain, non-hex pubkey),
  case collisions, and names that were lowercased.

## Parity

```sh
BACKEND_URL=http://127.0.0.1:5000 SERVICE_URL=http://127.0.0.1:5070 \
  DATABASE_URL=<this service> PLATFORM_DOMAINS=mailstr.app pnpm parity
# in the image: node dist/parity/cli.js
```

GETs only. Probes every name the service knows (as stored, upper-cased and
capitalised), every row the last import skipped, reserved and unknown names on
every domain, and the domain directory — against both, and compares. Exits 1
on any difference. A `/resolve` that returns the same pubkey but echoes the
address in another case (`Carol@` from a legacy backend row) is reported as a
note, not a difference. `PARITY_CONCURRENCY` (default 4) bounds the load;
`DOMAIN_DIRECTORY_KEY` if the directory needs it.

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
