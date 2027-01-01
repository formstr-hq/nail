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

## Account API

The backend's authenticated NIP-05 / workspace endpoints, wire-compatible
(same paths, status codes, error messages and fields): **dormant until the
backend forwards to them.** Spec and decisions:
`docs/plans/mail-service-account-api.md`.

| Endpoint | Auth |
|---|---|
| `GET /api/nip-05/get-nip05` | NIP-98 |
| `GET /api/domains/mine`, `GET /api/workspace/seats` | NIP-98 |
| `GET /api/domains/:domain/dns` | NIP-98, owner |
| `GET /api/domains/:domain/members` | NIP-98, owner/admin |
| `POST /api/domains/:domain/members`, `DELETE …/members/:pubkey`, `DELETE …/addresses/:nip05Id` | NIP-98, owner/admin |
| `POST /api/domains/:domain/addresses`, `POST …/addresses/:nip05Id/holders`, `DELETE …/holders/:pubkey` | NIP-98, owner/admin |
| `POST /api/domains`, `DELETE /api/domains/:domain`, `POST …/rotate-token` | NIP-98 (owner for the last two) |
| `POST /api/domains/:domain/verify` | NIP-98, owner |
| `POST /api/mails/send-wrap` | NIP-98 |
| `GET /api/domains/admin/all`, `PUT /api/domains/admin/:domain/status`, `DELETE /api/domains/admin/:domain`, `PUT /api/nip-05` | NIP-98, operator |
| `GET /api/mails/discovery` | public |
| `POST /internal/names/reserve`, `POST /internal/names/release`, `POST /internal/fulfil/name`, `POST /internal/fulfil/seats` | bearer `INTERNAL_KEY` (the backend only) |
| `POST /internal/workspace/validate`, `POST /internal/workspace/apply` | bearer `INTERNAL_KEY` |
| `GET /internal/addresses`, `GET /internal/domains/:domain`, `GET /internal/domains/:domain/quote` | bearer `INTERNAL_KEY` |
| `PUT /api/wkd` | NIP-98, the address's public holder |
| `GET /api/domains/check`, `GET /api/domains/served`, `GET /api/nip-05/get-pubkey/:nip05`, `GET\|HEAD /api/wkd/hu/:hash`, `GET /api/wkd/policy` | public |

- **NIP-98** checks match the backend's exactly. A `u` tag may also name a
  host in `AUTH_HOSTS`. **Before enabling the backend proxy, set
  `MAILSVC_AUTH_HOSTS` to the backend's public hostname(s)** (bare hosts, not
  URLs): the backend forwards clients' headers unchanged, and a signed
  `api.formstr.app/...` URL is otherwise rejected as a host mismatch. Empty
  `AUTH_HOSTS` is safe for direct/local use but makes every proxied
  authenticated request a 401.
- **Ids** are the backend's for imported rows, in responses and paths; rows
  created here start at 10,000,000, so the two never collide.
- **User seats and aliases** are domain-scoped and sold separately. A user
  seat is one active npub on the domain; an alias is one active address
  (shared addresses use one alias). A fresh domain's first cart requires at
  least one alias (the owner seat is included); later carts, and migrated
  domains with existing seats/aliases, may add any number of users or aliases,
  and every new unique user/alias is charged. A paid cart credits the purchased
  seats and aliases and applies the staged users/aliases in one idempotent call
  keyed by the backend order reference. There are no included credits, packs,
  terms or pro-rata charges; addresses resolve while the domain is active.
- **Storage grants** (500 MiB per member seat) move between owner and member in
  the storage-plans service, best-effort as in the backend, signed with this
  service's own key (`STORAGE_PLANS_URL`, `STORAGE_SERVICE_KEY`). New grants
  carry the domain in their reference (`workspace:{domain}-member-grant:`), so
  removing a seat on one domain returns only that domain's grant. That key's
  npub **must be registered in the storage orchestrator's `service_account`
  table** (Deploying, step 6). Unset: the move is skipped and logged.
- **Domain verification** (`verify`): checks `_mailstr-verify.<domain>` TXT
  against the owner's token through public resolvers (`VERIFY_DNS_SERVERS`);
  found → the domain is active. Then, on every verify of an active domain,
  onboarding: the bridge identity `_smtp@<domain>` (copied from the platform's
  `_smtp`) and a **DKIM key written to mailcow's Redis**
  (`DKIM_SELECTORS` / `DKIM_PUB_KEYS` / `DKIM_PRIV_KEYS`, what rspamd signs
  with). 200 verified, 400 not yet (`not-found` / `no-token`), 503 resolver
  failure. Same module as the backend's (`account/dkim.ts`).
- **Operators** are the backend's `users.role = 'admin'`, copied by the import
  (`admins`). The operator delete, unlike the owner's, does not refuse while
  addresses are held, and those addresses stay resolvable (as in the backend).
- **Payment handoff** (`/internal/*`, the backend only): the backend keeps
  payments and hands over what they buy, keyed by its order reference and
  safe to repeat (it delivers from an outbox and retries). `names/reserve`
  holds a name for an order before the buyer can pay (the public `check` then
  reports it taken). A hold never lapses on a timer: it ends when the order is
  fulfilled, or on `names/release`, which the backend calls only once the
  order can no longer be paid (an expired Lightning invoice past its grace, an
  expired or failed card checkout, an abandoned store hold);
  `fulfil/name` creates the bought name — or confirms it to the same buyer —
  and answers 409 if someone else holds or has reserved it. `fulfil/seats`
  is the legacy seat-pack route: it adds user seats to the named domain.
  New payments use `workspace/validate` before the invoice and
  `workspace/apply` after fulfilment (seats, aliases and the cart's staged
  members/aliases). Every route is idempotent by its order reference.
- **Sending** (`send-wrap`): a client's sealed gift wrap, validated like the
  backend does and handed to the bridge's `/v1/relay` with its bearer key
  (`BRIDGE_SEND_URL`, `BRIDGE_SEND_API_KEY`). The bridge's 400 is passed on;
  anything else is a 502 without internals. **Discovery** advertises the
  bridge pubkey (`_smtp@<platform domain>`), `MAIL_API_BASE_URL/api/mails/send-wrap`
  and `MAIL_DISCOVERY_RELAYS`.
- **DNS view** reads the DKIM value from the same Redis, best-effort; without
  Redis it shows the backend's placeholder.
- `MAIL_HOST`: the mailcow host workspace MX records point at (the backend's
  `MAIL_HOST`).

Not here yet: PGP key sharing for workspace addresses (a later step).

## Data model

- `domains`: workspace domains, status, purchased `member_seats_total` (user
  seats) and `alias_credits_total` (aliases).
- `addresses`: a name (`local_part@domain`), live or revoked. One live address per name.
- `address_holders`: an address's holders. An address may have several active
  holders; one of them is `is_public` and answers NIP-05 and WKD. The database
  enforces one live row per (address, npub) and one public holder per address.
- `workspace_members`: one row per (domain, npub). A user seat is one active
  row on a domain.
- `workspace_order_credits`: the payment handoff's idempotency records (one
  row per fulfilled workspace cart, with the applied cart snapshot).
- `workspace_members.order_credit_id` / `addresses.order_credit_id`: the
  fulfilling order credit for each user seat or alias (null for imported rows
  and capacity-only purchases until a cart assigns them).
- `import_runs`: every import, with its report; the directory serves only
  after one has succeeded. `legacy_id` / `legacy_nip05_id` link rows to the
  backend rows they came from.
- `legacy_seat_pools`: the old owner-level pool, kept only as input for the
  migration 007 data backfill and parity scripts; entitlement code does not
  read it.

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

## Deploying

The service and its own Postgres are part of **nail's root
`docker-compose.yml`** (services `mail-service` and `mail-service-db`, next
to `web-deploy`), configured by `MAILSVC_*` variables in nail's root `.env`.
They run in nail's Compose project, never mailcow's: mailcow's `.env` sets
`COMPOSE_PROJECT_NAME=mailcowdockerized`, and its `update.sh`
(`up -d --remove-orphans`) would delete anything else in that project.

Prerequisites: the backend runs on the same host in Docker, on the external
`formstr` network (its Postgres reachable as `postgres`, its API as
`formstr-backend:5000`).

1. **Read-only role for the import**, in the backend's database:

   ```sh
   READER_PW=$(openssl rand -hex 24)
   docker exec -i formstr-postgres psql -U <backend DB_USER> -d <backend DB_NAME> -v pw="$READER_PW" <<'SQL'
   create role mailsvc_reader login password :'pw';
   grant connect on database <backend DB_NAME> to mailsvc_reader;
   grant usage on schema public to mailsvc_reader;
   grant select on nip05, domains, domain_members, domain_member_addresses, workspace_seat_pools to mailsvc_reader;
   -- the backend computes seat pools for owners without one from seat orders:
   grant select on workspace_orders to mailsvc_reader;
   grant select (id, product, pubkey, product_id) on invoices to mailsvc_reader;
   -- operators (users.role = 'admin'):
   grant select (pubkey, role) on users to mailsvc_reader;
   SQL
   ```

   An existing role only needs the four new grants (`workspace_seat_pools`,
   `workspace_orders`, `invoices (...)`, `users (pubkey, role)`). Without them
   the import stops and names the missing one.

2. **Nail's root `.env`**: add

   | Variable | Value |
   |---|---|
   | `MAILSVC_DB_PASSWORD` | new: `openssl rand -hex 24` |
   | `MAILSVC_PLATFORM_DOMAINS` | the backend's `PLATFORM_DOMAINS` |
   | `MAILSVC_ADMIN_PUBKEY` | the backend's `ADMIN_PUBKEY` |
   | `MAILSVC_DOMAIN_DIRECTORY_KEY` | the backend's `DOMAIN_DIRECTORY_KEY` |
   | `MAILSVC_LEGACY_DATABASE_URL` | `postgresql://mailsvc_reader:$READER_PW@postgres:5432/<backend DB_NAME>` |
   | `MAILSVC_AUTH_HOSTS` | the backend's public hostname(s), e.g. `api.formstr.app` — **required once the backend proxies** |

   Remaining account API settings: `MAILSVC_MAIL_HOST`,
   `MAILSVC_STORAGE_PLANS_URL`, `MAILSVC_STORAGE_SERVICE_KEY`,
   `MAILSVC_VERIFY_DNS_SERVERS` (see "Account API"), and for domain
   verification's DKIM keys:

   | Variable | Value |
   |---|---|
   | `MAILSVC_MAILCOW_REDIS_HOST` | `redis-mailcow` |
   | `MAILSVC_MAILCOW_REDIS_PASSWORD` | `REDISPASS` from mailcow's `mailcow.conf` |
   | `MAILSVC_MAILCOW_NETWORK` | only if mailcow's project isn't `mailcowdockerized`: `<COMPOSE_PROJECT_NAME>_mailcow-network` |

   For the payment handoff: `MAILSVC_INTERNAL_KEY` — a new secret
   (`openssl rand -hex 32`), the same value as the backend's
   `MAIL_SERVICE_KEY`.

   And for sending (send-wrap, discovery):

   | Variable | Value |
   |---|---|
   | `MAILSVC_BRIDGE_SEND_URL` | `http://nostr-bridge:2500` (the bridge on mailcow's network) |
   | `MAILSVC_BRIDGE_SEND_API_KEY` | the bridge's `SEND_API_KEY` (the backend's `BRIDGE_SEND_API_KEY`) |
   | `MAILSVC_MAIL_API_BASE_URL` | the public API base clients post send-wrap to (the backend's `MAIL_API_BASE_URL`) |
   | `MAILSVC_MAIL_DISCOVERY_RELAYS` | the backend's `MAIL_DISCOVERY_RELAYS`, if set |

   The service joins mailcow's Docker network (and the backend's `formstr`
   network); both must exist on the host.

   The first three are required: Compose checks the whole file, so without
   them **every** `docker compose` command in nail's root — the web deploy
   too — stops with "set … in .env". Only these variables reach the
   container (`DATABASE_URL` and `PORT` are set by the compose file).

3. **Start.** From nail's root; it reports *not ready* until the first import:

   ```sh
   docker compose up -d --build mail-service     # just the mail service (and its DB)
   # or `docker compose up -d --build` for everything, including the web build
   curl -s -i localhost:5070/health              # 503 {"ok":false,"ready":false}
   ```

   Upgrading an existing database to migration 007: the schema migration is
   schema-only. After it has run, run the idempotent data backfill and the data
   parity check once:

   ```sh
   docker exec mail-service node dist/backfill/workspace-cli.js
   docker exec mail-service node dist/backfill/workspace-parity-cli.js
   ```

   Both are safe to repeat; parity exits non-zero if any public holder, domain
   counter, alias capacity or legacy seat-pool invariant is wrong.
   Full container deployment checklist: [`docs/plans/workspace-members-and-billing-deploy.md`](../docs/plans/workspace-members-and-billing-deploy.md).

4. **Import** (read-only on the backend; safe to repeat):

   ```sh
   docker exec mail-service node dist/import/cli.js
   curl -s localhost:5070/health                 # {"ok":true,"ready":true}
   ```

5. **Parity**: must end with `0 differences`:

   ```sh
   docker exec -e BACKEND_URL=http://formstr-backend:5000 -e SERVICE_URL=http://localhost:5070 \
     -e PARITY_CONCURRENCY=2 mail-service node dist/parity/cli.js
   ```

6. **Storage service key** (for moving seat storage grants; without it the
   moves are skipped and logged). The mail service signs its storage-plans
   calls with **its own key**, which the storage orchestrator must know:

   ```sh
   # a) generate the key pair (prints the nsec once — keep it only in .env)
   docker exec mail-service node -e "const p=require('nostr-tools/pure'),n=require('nostr-tools/nip19');const sk=p.generateSecretKey();console.log(n.nsecEncode(sk));console.log(n.npubEncode(p.getPublicKey(sk)))"

   # b) register the npub in the orchestrator's service_account table — on the
   #    orchestrator host, in its repo's packages/db, with db-api's DATABASE_URL:
   npm run register:service -- <npub> --label mail-service

   # c) nail's root .env, then recreate the container
   MAILSVC_STORAGE_PLANS_URL=<the backend's BLOSSOM_URL>
   MAILSVC_STORAGE_SERVICE_KEY=<the nsec from a>
   docker compose up -d mail-service
   ```

   Revoke it later with `npm run register:service -- <npub> --disable`.
   Only the npub is stored in the orchestrator; the nsec lives only in this
   `.env`.

There is no scheduled sync: when addresses change in the backend, re-run steps
4 and 5. To update: pull nail, then `docker compose up -d --build mail-service`
(migrations run on start; only what changed is rebuilt and recreated). To roll
back: `docker compose rm -sf mail-service mail-service-db` and
`docker volume rm <project>_mail-service-db`, then `drop role mailsvc_reader`
in the backend's database.

## Rollback (after the switch-over)

Once the backend forwards to this service, writes land here only. To hand
NIP-05 / workspace management back to the backend without losing them:

1. Drain, then stop writes. Paid orders still on their way here must arrive
   first: on the backend database,
   `select order_ref, attempts, last_error from mail_service_outbox where status = 'pending';`
   must be empty (a row that keeps failing was alerted; resolve it, or
   provision it by hand after the rollback). Then unset the backend's
   `MAIL_SERVICE_URL` and restart it: it stops forwarding and reads its own
   tables. Name holds for open orders are not exported; an order paid after
   the rollback is provisioned by the backend as before.
2. Export this service's state into the backend's tables — one transaction,
   all or nothing:

   ```sh
   # a role that may write nip05, domains, domain_members,
   # domain_member_addresses, workspace_seat_pools (NOT the import's reader):
   docker exec -e LEGACY_WRITE_DATABASE_URL=postgresql://<writer>@postgres:5432/<backend DB_NAME> \
     mail-service node dist/import/export-cli.js --yes
   ```

   Every row keeps the id the API handed out; revoked addresses become the
   backend's revoked links; domains and members deleted here are deleted
   there (`export_tombstones`); rows this service does not know are left
   alone; the backend's id sequences move past every id written.
3. Point the bridge and nginx back at the backend if they were moved.
4. Parity (backend vs this service) must show 0 differences.

Proven locally: after a stretch of post-switch changes, the backend's real
handlers on the exported tables answer all 371 parity probes exactly like
this service.

## Running locally

```sh
cp .env.example .env    # set DATABASE_URL to a local Postgres for the service
pnpm install
pnpm dev                # loads .env, applies migrations, listens on :5070
```

`pnpm dev`, `pnpm migrate`, `pnpm backfill:workspace`, `pnpm parity:workspace`,
`pnpm import:legacy` and `pnpm parity` all load `.env` when it exists.
Migrations are schema-only and run on start (`pnpm migrate` / `pnpm migrate down`
run them by hand); migration 007's data backfill and parity check are separate
scripts (`pnpm backfill:workspace`, `pnpm parity:workspace`).

## Tests

```sh
pnpm test                                   # unit tests; DB suite skipped
TEST_DATABASE_URL=postgresql://…/mailsvc_test pnpm test   # + endpoint tests on real Postgres
```

The DB suite refuses any database whose name does not end in `_test`, and
drops and re-creates the schema each run.
