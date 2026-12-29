# Workspace members, member seats, and address credits

**Status:** proposal, 2026-12-14. Replaces ADR-008 ("a seat is an address").

This plan covers two changes:

1. An address may be held by several npubs, and an npub may hold several addresses.
2. Workspace billing moves from address seats to member seats plus address credits.

PGP key sharing for workspace addresses is not part of this plan. It is noted at the end as a later step.

## Decisions

- An address can have several holders. A holder can have several addresses. The join is the existing `address_holders` table.
- A **member seat** is one npub on one domain. It lasts for the domain term. One npub cannot have two seats on the same domain.
- A **member seat** includes 500 MB of storage and two **address credits**.
- **Address credits**, **member seats**, and **expiry** are all scoped to one domain. They are not shared across domains.
- **Address credits** do not expire. Extra credits are bought in packs for a domain and can be used by any member of that domain.
- Every owner and admin of a domain can manage the domain's members, addresses, and credits. A domain may have more than one owner.
- The owner is a member like any other, with extra permissions. The owner's seat starts with the first payment for the domain, and that payment is what gives the owner their two address credits.
- The **domain term** is one year. It starts with the first payment for the domain. Members expire with the domain term. Address packs do not expire.
- Adding a member to an active domain is free while a prepaid seat is available on that domain. Beyond that, the add is charged pro rata for the remaining part of the term. Extending the domain by one year charges for every active member.
- Existing seats become member seats: N old seats become N member seats.
- An address counts against the domain's credit pool once, even when several npubs hold it.

## 1. Many-to-many addresses

### Current limit

`address_holders` has a partial unique index on `address_id` for active rows (`address_holders_one_live`, migration 001). This makes every address route to exactly one npub. The table was designed to relax this; see the comment in migration 001 and `mail-service/README.md`.

### Schema

```sql
drop index address_holders_one_live;

-- One live row per (address, npub).
create unique index address_holders_live_holder
  on address_holders (address_id, pubkey)
  where status = 'active';

-- One holder is the public identity for the address.
alter table address_holders
  add column is_public boolean not null default false;

create unique index address_holders_one_public
  on address_holders (address_id)
  where is_public and status = 'active';
```

`is_public` is needed because NIP-05 and WKD are single-valued. NIP-05 defines `names[name] = pubkey`, and WKD publishes one key per address. Every other surface can use all holders.

Backfill: mark the holder that matches the member's primary address (`workspace_members.address_id`) as public, otherwise the oldest active holder. If an address has no public holder, resolution falls back to the oldest active holder until one is set.

### Resolution and mail flow

- `resolveAddress` keeps its current shape for single-value callers and returns the public holder.
- A new `resolveAddressHolders` returns every active holder with `is_public`.
- `GET /api/nip-05/resolve` returns `{ pubkey, pubkeys }`. `pubkey` is the public holder; `pubkeys` is every holder.
- `.well-known/nostr.json` and `GET /api/nip-05/get-pubkey/:nip05` keep returning one pubkey, because their contracts are single-valued.
- The bridge resolves the recipient once, then sends one NIP-17 wrap per holder, using each holder's DM relays. One dead relay or holder must not bounce the message for the others; deliver to as many holders as possible and log the failures.
- Outbound authorization accepts any holder of the From address, not only the public holder.
- The client resolves a recipient to every holder and creates one wrap per holder. The existing deduplication by pubkey stays.

### Revocation

- Removing one holder revokes only that holder link. The address stays live for the other holders.
- The address itself is revoked when the last holder is removed. That is when its address credit is freed.
- Removing a member revokes their membership and their holder links. Addresses that still have another holder stay live.
- `<npub>@domain` addresses always have exactly one holder, the npub in the local part.

### API

Existing routes keep their shape. New routes:

- `GET /api/domains/:domain/members` includes `holders` on each address.
- `POST /api/domains/:domain/addresses/:nip05Id/holders` attaches a member to an existing address.
- `DELETE /api/domains/:domain/addresses/:nip05Id/holders/:pubkey` removes one holder.
- `POST /api/domains/:domain/addresses` can create an address with several holders in one request. The current member route creates the address and its first holder.

## 2. Member seats and address credits

### Counting

All counts are for one domain.

| Thing | Counted as |
|---|---|
| Member seats used | Active members on the domain |
| Member seats total | Seats already paid for on the domain |
| Address credits included | 2 × active member seats on the domain |
| Address credits bought | Sum of address packs bought for the domain |
| Address capacity | Included credits + bought credits |
| Address credits used | Active addresses on the domain |

A shared address uses one credit. A person on two domains has a seat on each domain, and each domain gets its own two credits for that seat.

The owner is an active member on the domain, so the owner's seat is included in the counts. Two owners on one domain are two member seats and add four included credits to that domain.

### Domain term and credits

Add to `domains`:

```sql
alter table domains
  add column term_started_at timestamptz,
  add column term_expires_at timestamptz,
  add column member_seats_total int not null default 0,
  add column address_pack_credits int not null default 0;
```

- Registering and verifying a domain does not start the term. The domain can be prepared, but no members or addresses can be added until the first payment.
- The first payment sets `term_started_at` and `term_expires_at`, creates the owner membership, sets `member_seats_total` to 1, and adds the two included address credits to the domain.
- A domain with `term_expires_at` in the past has no active members. Addresses stay in the database but stop resolving. Nothing is deleted.
- Extending the term adds 365 days to `max(now, term_expires_at)`. The owner pays the annual member price for each active member. After an extension, `member_seats_total` becomes the number of active members, so unused prepaid seats do not carry over. Address pack credits stay.
- A daily job marks memberships on expired domains as `expired` for display. Resolution and seat counts must check `term_expires_at`, not only the member status.

### Adding a member

- If the domain has a free prepaid seat (`member_seats_total > member_seats_used`), the member is added without another payment.
- If not, the backend creates a pro-rata order for the remaining days of the term. The mail service reserves the pubkey on the domain with status `invited` while the order is open. On payment, the reservation becomes an active member and `member_seats_total` increases by one. If the order expires, the reservation is removed.
- The price is `annual member price × remaining days / 365`, rounded up to the smallest payment unit. A minimum of one month is charged. If less than one month remains, the owner must extend the term first.

### Removing a member

No refund is given. The seat becomes free for the rest of the term. A freed seat can be given to another npub without a new payment. Addresses that lose their last holder are revoked and their credits are freed.

### Expiry

When the term expires:

- Members become inactive. Their rows and holder links stay.
- Addresses held only by inactive members stop resolving.
- The owner can renew and the same members become active again.
- No grace period is included. A short grace period can be added later; it must be an explicit rule, not an accident of caching.

### Address credits and over-capacity

Address capacity can fall when a member is removed or expires. Existing addresses are not revoked automatically. New addresses are blocked while used credits are at or above capacity. The owner can buy a pack or remove addresses to get back under the limit.

### Storage

- Each active member seat carries 500 MB.
- The storage grant moves from the owner to the member when the seat becomes active, and back when it ends.
- A person with seats on two domains has two seats and receives two grants. Each grant must name the domain, so the two allocations can be told apart.
- The grant reference must carry the domain, for example `{domain}-member-grant`. The mail service will pass a per-domain prefix such as `workspace:{domain}-member-grant:` to the storage-plans transfer call, and will only count grants with that prefix when reconciling that domain's seats.
- The domain in the grant also decides what happens on removal. Removing a seat on one domain returns only that domain's grant. It must not touch a grant for another domain.
- Address packs do not add storage. Shared addresses do not add storage.

### Authority and co-owners

- `workspace_members.role` decides who can manage a domain. `owner` and `admin` can add and remove members, attach and detach holders, and use address credits.
- A domain may have several rows with `role = 'owner'`. The current code assumes one owner through `domains.owner_pubkey`; that field stays as the registrant and billing contact, but management checks must use the role.
- The last owner on a domain cannot be removed. Any other owner or admin can be removed by an owner.
- Domain registration, DNS verification, and domain deletion can stay with the registrant. If they should be open to every owner, that is a separate permission change.

## 3. Payment handoff

The backend keeps payments and creates orders. The mail service keeps the entitlement state. All calls are keyed by the backend order reference and are safe to repeat.

New internal routes:

- `POST /internal/domains/:domain/term` — first payment or extension. Body: `order_ref`, `period_start`, `period_end`. Sets the term and the owner membership.
- `POST /internal/members/reserve` — holds a pubkey on a domain while the pro-rata order is open.
- `POST /internal/members` — fulfils a paid member. Body: `order_ref`, `domain`, `pubkey`, `period_start`, `period_end`. Activates the reservation, adds a member seat to the domain, and adds the two included credits.
- `POST /internal/address-packs` — fulfils an address pack. Body: `order_ref`, `domain`, `quantity`. Adds permanent credits to that domain.
- `GET /internal/domains/:domain/quote` — returns the remaining term and the pro-rata member price inputs for the backend.

Tables:

- `member_seat_credits` replaces the use of `seat_credits` for new orders: `order_ref` unique, `domain_id`, `pubkey`, `kind` (`onboarding`, `pro_rata`, `renewal`), `period_start`, `period_end`.
- `address_pack_credits`: `order_ref` unique, `domain_id`, `quantity`.
- `domains.member_seats_total` and `domains.address_pack_credits` hold the current totals.
- `seat_pools` is dropped after migration. The owner-level pool no longer exists.

The backend needs two products: a member seat and an address pack, both tied to a domain. The payment rails and the app store catalog need the same split. The current client order type `{ product: 'workspace', seats }` is replaced by orders that name the product and the domain.

## 4. Client changes

- **Billing tab:** it already works on the selected domain, which matches the new scope. Member seats show the domain term, used and prepaid seats, the renewal price for active members, and an extend action. Address packs show that domain's permanent credits and the purchase action. The current copy "one seat per address" is removed.
- **Participants tab:** an address shows its holders. "Add member" is free when a prepaid seat exists on the domain and paid pro rata otherwise. "Add holder to this address" is free and available to any member of the domain.
- **Expiry:** a banner on the domain when the term is close to ending or has ended, with the renewal price.
- **Storage and seat copy:** a seat includes 500 MB and two addresses. Address packs add addresses only.

## 5. Migration

The schema migration (`mail-service` migration 007) only changes schema; it does not update, backfill or rewrite data. It renames the old owner-level `seat_pools` table to `legacy_seat_pools` so the data scripts can still read it.

Data changes are done separately by an idempotent backfill script (`pnpm backfill:workspace` / `node dist/backfill/workspace-cli.js`), safe to re-run at any time:

1. **Addresses:** mark one active holder per address as `is_public`, preferring the holder whose member row names the address as its primary, else the oldest active holder.
2. **Member seats:** carry old per-domain `domains.seats_total` into `domains.member_seats_total`. If an old owner pool (`legacy_seat_pools.seats_total`) is larger than the sum of that owner's per-domain totals, distribute the difference to a domain the owner has with active addresses, else the oldest domain, so no paid seat is lost. Keep the legacy `seats_total` / `seats_used` mirrors in step.
3. **Address credits:** give each domain enough permanent `domains.address_pack_credits` so existing active addresses fit: `max(0, active_addresses - 2 × active_members)`. Never lower existing credits; revoked addresses do not count.
4. **Terms:** for active verified domains that have no term, set `term_started_at` and `term_expires_at` one year later. Domains with a term keep it.
5. **Roles:** no data change is required to allow several owners. Management checks use `workspace_members.role` instead of `domains.owner_pubkey`.
6. **Audit:** keep old `seat_credits` rows as history. New orders go to the new credit tables.
7. **Parity:** run `pnpm parity:workspace` / `node dist/backfill/workspace-parity-cli.js` after the backfill. It checks public holder counts and choice, domain term and counter consistency, address credit capacity, and conservation of the old owner pool, and exits non-zero on any difference. Record the counts in the deployment notes.

## 6. Rollout

1. Schema and entitlement model, with database tests. No visible change while every address still has one holder.
2. Many-to-many resolution and holder routes. Bridge and client fan-out. Publish behind a flag.
3. Billing terms, pro-rata quotes, the payment handoff, and renewal.
4. Client billing and participants screens.

Container deployment steps and verification commands: [workspace-members-and-billing-deploy.md](./workspace-members-and-billing-deploy.md).

## 7. Test plan

### Automated tests

- Database tests for the new holder index, the public holder index, revocation of one holder, and last-holder revocation.
- Entitlement tests for member seats, included credits, packs, over-capacity, removal, expiry, and renewal. Every test uses two domains to prove that credits and terms do not leak across domains.
- Tests for two owners on one domain: both can manage members and addresses, and the last owner cannot be removed.
- Pure tests for the pro-rata calculation, including rounding and the one-month minimum.
- Idempotency tests for every internal payment route.
- Storage grant tests: each grant carries the domain in its reference, a removal on one domain returns only that domain's grant, and a replay does not move a grant twice.
- Bridge tests for fan-out to several holders, one holder failing, and sender authorization for any holder.
- Client tests for one wrap per holder and one credit per shared address.

### Feature video

The feature is not accepted until there is one continuous walkthrough video that covers the whole release, including the failure cases. The video is a test deliverable, not a marketing video.

**Environment**

- A staging-like environment. No production data.
- Two test domains, `alpha.test` and `beta.test`, both verified through DNS.
- Three test npubs: A is the owner of both domains at the start, B becomes a second owner on `alpha.test`, and C is a member.
- Two or three mail clients signed in as different npubs, so a shared address can be shown arriving in every mailbox.
- A Nostr relay and the mail bridge.
- A minimal Blossom stack, with one Blossom server and the storage-plans service, configured with the mail service key. The stack is used to show the 500 MB grants and their allocations. The video shows the grant list from the storage-plans internal endpoint and the allocation view from the Blossom server.
- A test clock or a short domain term for the expiry scenario. This is a test-only setting; the released product uses one year.

**Recording rules**

- 1080p or higher, screen plus voice, captions.
- Before each scenario, a title card and a spoken line: "Testing for feature X". The feature name is written exactly as in the scenario list.
- No cuts inside a scenario. If a step fails, keep it in the recording and add a separate take labelled "re-run after fix". The failure is part of the proof.
- After each action, show the proof: the screen, the API response, the database row, the storage grant, the mail in each client, and the relevant log line.
- Reset state between scenarios and show the reset command or SQL where it is safe. Never show environment values or private keys.
- End each scenario with a result card: pass or fail, and the invariant that was checked.
- End the video with a card for what is not in this release, including PGP key sharing.

**Scenarios**

| # | Feature title | What is done | Proof shown | Edge case |
|---|---|---|---|---|
| 1 | Domain onboarding and first payment | Register `alpha.test`, verify DNS, try to add an address before payment, then pay for the first member seat | Blocked address action, term start and expiry, owner seat, 2 address credits, `alpha.test-member-grant` | Verified domain with no term |
| 2 | Shared address, two holders | Create `team@alpha.test`, add C, attach C to the same address | One address row, two active holder rows, one credit used, NIP-05 resolve returns both pubkeys | Attaching an existing member must not use a second credit |
| 3 | Delivery to every holder | Send external mail to `team@alpha.test`, then reply from C as the address | Mail arrives in both clients, bridge logs two wraps, relay events | One holder offline or one relay failing; the other holder still receives |
| 4 | Send as any holder | A sends as `team`, C sends as `team`, a non-holder tries the same | Accepted sends for A and C, refused send for the non-holder | Sender authorization must accept any holder |
| 5 | Remove one holder | Remove C from `team` | C stops receiving, A still receives, address stays live, credit still used once | Removing a holder must not revoke the address |
| 6 | Remove the last holder | Remove A from `team` | Address revoked, credit freed, resolve returns not found | Last-holder revocation |
| 7 | Domain-scoped credits | Pay for `beta.test`, create an address there, then try to use `alpha.test` capacity on `beta.test` | Credits and used counts are separate per domain, blocked action on the domain without capacity | A pack on one domain must not help another domain |
| 8 | Two owners on one domain | Add B as owner on `alpha.test`, B adds and removes an address, B attaches a holder | Both owners see and manage the same members and addresses, last owner cannot be removed, one owner can be removed while another remains | Co-owner authority and last-owner guard |
| 9 | Prepaid seat and pro-rata add | Add a member with a free prepaid seat, then exhaust the seats and add another member | Free add for the first, pro-rata quote and payment for the second, term unchanged, seat count increases | Free seat must not create a payment |
| 10 | Pro-rata rules | Add a member mid-term, add with less than one month left, add at the one-month boundary | Correct pro-rata amounts, blocked add with less than one month, minimum one-month charge, rounding shown | Time boundaries and rounding |
| 11 | Remove a member and reuse the seat | Remove a member, then add a different npub to the free seat | No refund, free seat used by the new member, counts correct | Seat reuse and no refund |
| 12 | Expiry | Let the domain term pass, then inspect members, addresses, resolution and mail | Members inactive, addresses stop resolving, mail defers or bounces as designed, rows remain, UI shows the expiry | Nothing is deleted at expiry |
| 13 | Renewal | Extend the domain by one year | Payment for active members, new term, members active again, unused prepaid seats do not carry over, address packs remain | Renewal after expiry, not only before |
| 14 | Address packs | Buy a pack for `alpha.test`, use the credits, exceed capacity, remove an address, buy a second pack | Credits increase, blocked add at capacity, allowed again after removal, `beta.test` credits unchanged | Pack is permanent and domain-scoped |
| 15 | Storage grants per domain | Show A's grants on both domains, remove A from `beta.test`, add a second member on `alpha.test` | Two grants named `alpha.test-member-grant` and `beta.test-member-grant`, beta grant returns on removal, alpha grant moves to the new member | One domain's removal must not touch another domain's grant |
| 16 | Payment replay | Send the same fulfilment call twice for a member add and for an address pack | Second call reports already applied, no double seat, no double credit, no double grant | Idempotency of every internal route |
| 17 | Migration | Run the migration on a copy of the old data | N old seats become N member seats, existing addresses are covered by permanent credits, terms come from the first paid order, no address is lost | Old shared pool to per-domain seats |
| 18 | Public resolution compatibility | Query `.well-known/nostr.json` and `get-pubkey` for a shared address | Both return one pubkey (the public holder), older clients still resolve | Single-value contract |
| 19 | npub address cannot be shared | Try to attach another holder to `<npub>@alpha.test` | Request rejected with the npub binding error | Bound local part |
| 20 | Not in this release | Show the PGP settings screen and the workspace key state | PGP key sharing is not part of this release and no shared key is claimed | Out of scope, stated plainly |

The video is stored with the release notes. The description lists the chapter timestamps and the scenario numbers, so a reviewer can jump to any proof.

## 8. Later: PGP keys for workspace addresses

PGP in workspaces is still being worked out, so it is not part of this plan. Two points to keep for that step:

- A public key may need to be rotated at any time, not only when a member leaves. A leaked key, an expiring key, or a key change by the holder are all reasons to rotate. Any future announcement design must support rotation on its own, separate from member changes.
- WKD can stay the public source of truth. A signed replaceable Nostr event can announce changes to the members who hold the address. MLS is not needed for public keys, because they are public and WKD is already a public directory. The hard part is the private key for a shared address; that is where MLS or another group secret mechanism may be considered.

## 9. Open questions

- Is a short grace period needed after the term ends? The default in this plan is none.
- Is the one-month minimum for a pro-rata add acceptable?
- Should unused prepaid seats be lost at renewal? This plan says yes.
- Is one 500 MB grant per seat correct when one npub has seats on two domains? This plan says yes, and each grant names its domain.
- Should removing a member refund the unused part of a pro-rata payment? This plan says no.
- Should domain registration, DNS verification, and domain deletion also be open to every owner, or stay with the registrant? This plan keeps them with the registrant.
- Should a new owner added after the first payment pay pro rata like any other member? This plan says yes.

## 10. Implementation status (2026-12-24)

Implemented on branch `feat/workspace-many-to-many-billing` (nail) and
`feat/workspace-member-seats-address-packs` (formstr-backend):

- `mail-service`: schema-only migration 007 (many-to-many holders, one public
  holder, domain terms, member seats, address credits), idempotent
  `backfill:workspace` data script and `parity:workspace` check, domain
  entitlement counts, public-holder resolution, holder add/remove routes,
  co-owner authority, domain-scoped storage grants named
  `workspace:{domain}-member-grant:`, the internal term/member/reservation/
  address-pack routes, and the import/export changes. The old owner-level pool
  is kept as `legacy_seat_pools` for the backfill/parity scripts.
- `nostr-bridge`: the tenant resolver is consulted first for managed domains,
  inbound mail fans out to every holder, and sender authorization accepts any
  holder.
- `client/web`: plural NIP-05 resolution and recipient fan-out, sender checks
  against every holder, domain entitlements in the workspace API, holder
  management in the Participants tab, a role selector for co-owners, and the
  member-seat, address-pack and term-renewal purchase panels.
- `formstr-backend`: migration for workspace order kinds and periods; pro-rata
  member-seat pricing with the one-month minimum; address-pack pricing and
  store SKUs; term renewal; and the outbox hand-off of each kind to the matching
  mail-service endpoint. The client contract is
  `GET /api/workspace/pricing` plus `kind`/`quantity` on the existing invoice,
  checkout and quote calls.

The feature walkthrough is a Playwright test, not a committed video:

```sh
cd client/web
npm run video
# or: node_modules/.bin/playwright test --config=playwright.feature.config.ts
```

It records `test-results/.../video.webm`; the directory is git-ignored. The
recording names each feature before the action, shows the UI action, and keeps
a proof panel of the counts and the storage-grant label. It uses scripted
backend answers, so it does not take money or require the mail service.

Not in this branch:

- PGP key sharing for workspace addresses, as described in section 8.

Checks run on 2026-12-24 and updated 2026-12-29:

- `mail-service`: `tsc --noEmit` clean; 164 tests pass against a disposable
  Postgres (including migration-007 schema-only, idempotent backfill and parity
  tests).
- `nostr-bridge`: `tsc --noEmit` reports only the existing `@formstr/drive-sdk`
  type errors; 206 tests pass. Two tooling tests need `pnpm`, which is not
  installed in this environment.
- `formstr-backend`: `tsc --noEmit` clean; 363 tests pass. The four failures
  are the existing `mailer/welcome` and `mailer/storageGift` copy tests; they
  fail the same way on the base branch.
- `client/web`: `tsc -b` clean; 661 tests pass with
  `VITE_BRIDGE_DOMAIN=mailstr.app` (the checked-in `.env` sets the staging
  domain, which otherwise fails the existing address normalization test).
- The feature walkthrough passes and produces the video.
