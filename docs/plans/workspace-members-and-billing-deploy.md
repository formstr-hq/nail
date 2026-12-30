# Workspace members & billing — deployment checklist (containers)

Assumes services run in containers and all commands run from the host:

- **nail** Compose project: `mail-service`, `mail-service-db`, `mailstr-web-deploy`
- **bridge** container: `nostr-bridge-mailcow` (compose overlay may name it `nostr-bridge`)
- **formstr-backend** Compose project: `formstr-backend`, `formstr-postgres`

Adjust compose `-f` flags (e.g. `-f docker-compose.ghcr.yml`) and image tags to the target environment. All `node dist/...` commands run **inside** the relevant container, so no Node/pnpm is needed on the host.

## 0. Preflight and backups

- [ ] Confirm the deployed containers are on the reviewed images and record them:
  ```sh
  docker ps --format '{{.Names}}\t{{.Image}}' \
    | grep -E 'mail-service|formstr|nostr-bridge|mailstr-web'
  ```
- [ ] Set shell variables for the backup path:
  ```sh
  BACKUP_DIR=/secure/backups
  STAMP=$(date +%F-%H%M)
  mkdir -p "$BACKUP_DIR"
  ```
- [ ] Back up the mail-service database (inside the `mail-service-db` container):
  ```sh
  MS_USER=$(docker exec mail-service-db printenv POSTGRES_USER)
  MS_DB=$(docker exec mail-service-db printenv POSTGRES_DB)
  docker exec mail-service-db pg_dump -U "$MS_USER" -d "$MS_DB" -Fc \
    > "$BACKUP_DIR/mailsvc-pre-workspace-$STAMP.dump"
  ```
- [ ] Back up the backend database (inside the `formstr-postgres` container):
  ```sh
  DB_USER=$(docker exec formstr-postgres printenv POSTGRES_USER)
  DB_NAME=$(docker exec formstr-postgres printenv POSTGRES_DB)
  docker exec formstr-postgres pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc \
    > "$BACKUP_DIR/formstr-pre-workspace-$STAMP.dump"
  ```

## 1. Apply the mail-service schema (migration 007)

Migration 007 is **schema-only**; it does not backfill or modify rows. The old `seat_pools` table is renamed to `legacy_seat_pools` for the data scripts.

- [ ] Deploy the new `mail-service` image/recreate the container; `dist/index.js` runs migrations on start:
  ```sh
  docker compose up -d --force-recreate mail-service
  # or: docker compose pull mail-service && docker compose up -d --force-recreate mail-service
  ```
- [ ] Confirm the migration is recorded (inside the DB container):
  ```sh
  docker exec mail-service-db psql -U "$MS_USER" -d "$MS_DB" -Atc \
    "select name from knex_migrations where name = '007_workspace_sharing_billing';"
  ```
  Expected: one row `007_workspace_sharing_billing`.
- [ ] Confirm the schema rename (inside the DB container):
  ```sh
  docker exec mail-service-db psql -U "$MS_USER" -d "$MS_DB" -Atc \
    "select to_regclass('public.legacy_seat_pools'), to_regclass('public.seat_pools');"
  ```
  Expected: `legacy_seat_pools|<empty>`.

## 2. Run the idempotent data backfill and parity check (inside `mail-service`)

Run these after migration 007 and before enabling traffic on the new workspace code. On a fresh install run the import first (`docker exec mail-service node dist/import/cli.js`), then run these too; both are safe to repeat.

- [ ] Run the backfill and save the report:
  ```sh
  docker exec mail-service node dist/backfill/workspace-cli.js \
    | tee "/tmp/workspace-backfill-$STAMP.json"
  ```
  Review the JSON: counts of public holders, seats copied/distributed, alias credits added and legacy counters synced; `unmatchedPoolSeats` must be `[]` (or investigate any owner with no domain).
- [ ] Re-run it once to prove idempotency (optional but recommended):
  ```sh
  docker exec mail-service node dist/backfill/workspace-cli.js
  ```
  Expected: every counter is `0` and `unmatchedPoolSeats` is `[]`.
- [ ] Run the parity check:
  ```sh
  docker exec mail-service node dist/backfill/workspace-parity-cli.js \
    | tee "/tmp/workspace-parity-$STAMP.log"
  ```
  Expected: exit `0`, JSON `"ok": true`, `"differences": 0`, and no `DIFF` lines. **Stop on any difference.**

## 3. Deploy the other containers

- [ ] **formstr-backend** (from the backend repo/Compose project): build/pull and recreate; the entrypoint runs its migration on start:
  ```sh
  docker compose up -d --force-recreate backend
  docker logs --tail 100 formstr-backend | grep -E 'Migrations completed|listening'
  ```
  Verify the workspace order migration inside the DB container:
  ```sh
  docker exec formstr-postgres psql -U "$DB_USER" -d "$DB_NAME" -Atc \
    "select name from knex_migrations where name like '%workspace_order_kinds%';"
  ```
- [ ] If selling app-store alias packs, seed the store SKUs inside the backend image (from the backend repo):
  ```sh
  docker compose run --rm --no-deps --entrypoint sh backend -c \
    'npx tsx src/scripts/seedStoreProducts.ts'
  ```
- [ ] **web** (`web-deploy` writes the new dist + runtime `config.js` to `${WEB_DIST_PATH}`):
  ```sh
  docker compose up --force-recreate web-deploy
  docker logs --tail 20 mailstr-web-deploy
  ```
  Expected log: `Deployed web dist to /output`.
- [ ] **nostr-bridge** (deployed from the bridge Compose project/overlay):
  ```sh
  docker compose -f docker-compose.bridge.yml -f docker-compose.bridge.ghcr.yml \
    pull nostr-bridge
  docker compose -f docker-compose.bridge.yml -f docker-compose.bridge.ghcr.yml \
    up -d --force-recreate nostr-bridge
  docker logs --tail 100 nostr-bridge-mailcow | grep -iE 'workspace|holder|resolver|error'
  ```

## 4. Verify from inside the containers

- [ ] mail-service health (inside `mail-service`):
  ```sh
  docker exec mail-service node -e \
    "fetch('http://127.0.0.1:5070/health').then(r=>r.text()).then(console.log)"
  ```
  Expected: `{"ok":true,"ready":true}`.
- [ ] API parity gate against the backend (inside `mail-service`), when the backend proxies to it:
  ```sh
  docker exec \
    -e BACKEND_URL=http://formstr-backend:5000 \
    -e SERVICE_URL=http://127.0.0.1:5070 \
    -e PARITY_CONCURRENCY=2 \
    mail-service node dist/parity/cli.js
  ```
  Expected: `parity: N probes, N match, 0 notes, 0 differences`.
- [ ] Backend product status (inside `formstr-backend`):
  ```sh
  docker exec formstr-backend node -e \
    "fetch('http://localhost:5000/api/products/status').then(r=>r.json()).then(x=>console.log(JSON.stringify(x)))"
  ```
- [ ] Staging workspace smoke test:
  - create a domain, verify DNS, add a user and alias in the cart (first cart needs both), pay one invoice for x user seats + y aliases;
  - add an alias-only follow-up cart, add a second member (shared alias holder), remove one holder;
  - verify seats/aliases counts, cart breakup and 500 MiB grants in Participants;
  - check backend outbox/fulfilment for errors:
    ```sh
    docker exec formstr-postgres psql -U "$DB_USER" -d "$DB_NAME" -c \
      "select status, count(*) from mail_service_outbox group by status;"
    ```

## 5. Rollback

- [ ] Stop the new services before restoring data:
  ```sh
  docker compose stop mail-service web-deploy
  # in the backend repo: docker compose stop backend
  ```
- [ ] Restore the mail-service database from the pre-deploy dump (inside the DB container):
  ```sh
  docker exec -i mail-service-db pg_restore -U "$MS_USER" -d "$MS_DB" \
    --clean --if-exists --no-owner --no-privileges \
    < "$BACKUP_DIR/mailsvc-pre-workspace-$STAMP.dump"
  ```
- [ ] Restore the backend database if backend data changed, from inside `formstr-postgres`:
  ```sh
  docker exec -i formstr-postgres pg_restore -U "$DB_USER" -d "$DB_NAME" \
    --clean --if-exists --no-owner --no-privileges \
    < "$BACKUP_DIR/formstr-pre-workspace-$STAMP.dump"
  ```
- [ ] Recreate the previous images/tags, then re-run the API parity check inside `mail-service`.
- [ ] Do not rely on `pnpm migrate down` after production has multiple active holders: migration 007's `down` is schema-only and cannot recreate the old `address_holders_one_live` unique index if duplicates exist. Restore the backup/previous data instead.
- [ ] Keep `legacy_seat_pools` in place until a later cleanup migration; the backfill/parity scripts still read it.
