# Workspace members, seats and aliases (cart pricing)

**Status:** updated 2026-12-29. Replaces the earlier per-seat-credits/packs/
pro-rata model.

## Decisions

- An address (alias) may have several holders. A holder (user) may hold
  several aliases. The join is `address_holders`; one holder per address is
  marked `is_public` for NIP-05 and WKD.
- **User seats and aliases are sold separately.** A user seat is one active
  member (`workspace_members` row) on one domain. An alias is one active
  address on one domain. A shared alias uses one alias credit.
- Both are **domain-scoped** one-time purchases with no term, no included
  credits, no packs, no pro-rata charge and no renewal product.
- **Pricing rule:** every cart charges for its new unique users and new unique
  aliases. A **fresh domain's first cart** must contain at least one alias (the
  owner's own seat is included); after that, or on a migrated domain with
  existing seats/aliases, a cart can add any number of users or aliases
  (including only one kind). Adding any new unique user or alias requires
  payment.
- Each added user seat still gets a 500 MiB Blossom/storage grant (moved from
  the domain owner to that member by the mail service).
- Every owner and admin of a domain can manage the domain's members, aliases
  and purchases. A domain may have more than one owner; the last owner cannot
  be removed.
- The owner is a member like any other. Registering a domain creates the owner
  membership; the owner's user seat is part of the cart until paid.
- Removing a member or revoking the last holder of an alias frees that seat or
  alias for reuse. No refund is given.
- Each active user seat still carries a best-effort 500 MiB storage grant,
  scoped to its domain via `workspace:{domain}-member-grant:`.

## Cart flow (client + backend)

1. Participants shows the read-only mapping of existing users, aliases and who
   holds each alias. After the domain is verified, **Manage users and
   addresses** opens a modal containing the add/remove controls, cart and
   payment flow.
2. In the modal, an owner or admin adds users and assigns aliases to them.
   Those additions stay **staged in the cart** until paid. As they are added,
   the side panel updates the breakup:
   - new user seats = new users in the cart (+ the owner's seat on the first
     cart);
   - new aliases = new aliases in the cart;
   - lines show count × unit price and the combined total.
3. The cart is the only access path: there is no separate Billing tab.
   Generating an invoice pays for the cart and applying it is what grants
   access.
4. Each cart generates **one invoice** for x user seats and y aliases in the
   same order. Lightning and card both use the same order snapshot (seats,
   aliases, cart assignments).
5. When the invoice is fulfilled, the backend outbox calls the mail service
   `POST /internal/workspace/apply` (keyed by the order reference). In one
   transaction the mail service credits the seats/aliases and creates the
   staged members/aliases/holders. Replays are idempotent.

## Schema and payment handoff

Mail service (`mail-service` migration 007, schema only; `backfill:workspace`
does the data work):

- `address_holders.is_public`, one live holder per (address, npub), one public
  holder per address.
- `domains.member_seats_total` (user seats) and
  `domains.alias_credits_total` (aliases). Legacy `seats_total`/`seats_used`
  stay as mirrors for older clients and rollback export.
- `workspace_order_credits`: one row per fulfilled workspace cart (`order_ref`
  unique, domain, seats, aliases, applied cart snapshot).
- `workspace_members.order_credit_id` and `addresses.order_credit_id`: link
  each user seat and alias created/re-activated by a paid cart (including the
  owner's first seat) back to its `workspace_order_credits` row.

Internal routes:

- `POST /internal/workspace/validate` — validates a cart against current
  members/aliases, enforces the first-cart alias minimum on a fresh domain
  (owner seat included) and requires the order quantity to cover the cart's
  new entries.
- `POST /internal/workspace/apply` — credits seats/aliases and applies the cart
  assignments transactionally; idempotent by `order_ref`; only requires paid
  quantities to cover the cart's new entries (so a store pack is not refused
  retroactively).
- `GET /internal/domains/:domain` — includes `managers` (active owners/admins)
  and the domain's seat/alias entitlements.
- `GET /api/domains/mine` — lists domains the caller owns **or** actively
  administers, so non-owner admins can use the Workspace UI and buy.

Backend (`formstr-backend`):

- Workspace orders carry `seats`, `aliases` and a `cart` JSON snapshot.
- `GET /api/workspace/pricing` reports `seat` and `alias` unit prices
  (`priceSatsPerSeat` / `priceSatsPerAlias` in `config/products.yaml`).
- Invoice requests, Stripe checkout and payment quotes accept `seats` and
  `aliases` together; owners and admins may buy.
- The outbox payload carries `seats`, `aliases`, `cart` and calls
  `/internal/workspace/apply`.

## Migration / backfill

Migration 007 only changes schema. Run:

```sh
pnpm backfill:workspace   # idempotent
pnpm parity:workspace     # exits non-zero on differences
```

The backfill marks public holders, carries old per-domain and owner-level seat
totals into `member_seats_total`, grants enough `alias_credits_total` so
existing active addresses fit, and syncs the legacy seat mirrors.

## Test plan

- Mail-service DB tests: cart validation (needs/underpaid/duplicate/taken),
  idempotent apply (seats+aliases+members+aliases/holders), direct cart apply
  using prepaid capacity, shared alias one-credit counting, domain isolation,
  co-owner authority, backfill and parity.
- Backend unit tests: combined seat/alias pricing, admin purchase
  authorization, cart validation pass-through, order/outbox payload, receipt
  validation tags.
- Client tests: cart arithmetic/breakup, first-cart minimum, alias-only later
  additions, cart UI updates as users/aliases are added, payment request
  carrying cart/aliases.
- Feature walkthrough: updated Playwright flow in
  `client/web/e2e/app/workspace.spec.ts` (desktop + mobile viewport) and
  `workspace-feature.spec.ts` (fulfilment only applies state after payment).
- Backend history backfill: `backfill:legacy-mail` and `parity:legacy-mail` for
  the schema-only `20261212120000_retire_legacy_mail_tables` migration.

Not in this release: PGP key sharing for workspace aliases.
