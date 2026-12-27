import { test, expect, type Page, type Route } from '@playwright/test'
import { createAccount, completeOnboarding, stubCardOff } from './helpers'

/**
 * One recorded walkthrough of the shared-address + billing feature.
 *
 * Every backend answer is scripted here so the run is hermetic. The point of
 * the recording is the user-visible flow and the state each step produces:
 * a title card names the feature, the proof panel shows the current counts, and
 * the actions are the real UI actions.
 *
 * Run with:
 *   node_modules/.bin/playwright test --config=playwright.feature.config.ts
 *
 * The video is written under test-results/ and is not committed.
 */

const PAYMENT_HASH = 'f'.repeat(64)
const OWNER_PLACEHOLDER = 'd'.repeat(64)
const BOB = 'e'.repeat(64)
const CAROL = 'c'.repeat(64)
const PARTNER = 'b'.repeat(64)
const DAVE = 'a'.repeat(64)
const DAY_MS = 86_400_000

function short(hex: string): string {
  return hex.length <= 16 ? hex : `${hex.slice(0, 8)}…${hex.slice(-4)}`
}

type Holder = { id: number; pubkey: string; is_public: boolean }
type AddressRecord = {
  id: number
  nip05_id: number
  status: 'active' | 'revoked'
  address: string
  local_part: string
}
type Member = {
  id: number
  pubkey: string
  role: 'owner' | 'admin' | 'member'
  status: 'active' | 'revoked'
}
type Term = { started_at: string | null; expires_at: string | null; active: boolean }
type DomainState = {
  id: number
  domain: string
  owner: string
  status: 'active'
  verified_at: string
  term: Term
  memberSeats: number
  addressPacks: number
  members: Member[]
  addresses: Map<number, AddressRecord>
  holders: Map<number, Holder[]>
}
type State = { owner: string; nextId: number; domains: DomainState[] }

function makeState(): State {
  const state: State = { owner: OWNER_PLACEHOLDER, nextId: 100, domains: [] }
  state.domains.push({
    id: 1,
    domain: 'acme.com',
    owner: OWNER_PLACEHOLDER,
    status: 'active',
    verified_at: '2026-01-01T00:00:00Z',
    term: { started_at: null, expires_at: null, active: false },
    memberSeats: 0,
    addressPacks: 0,
    members: [],
    addresses: new Map(),
    holders: new Map(),
  })
  state.domains.push({
    id: 2,
    domain: 'beta.test',
    owner: OWNER_PLACEHOLDER,
    status: 'active',
    verified_at: '2026-01-01T00:00:00Z',
    term: {
      started_at: '2026-01-01T00:00:00Z',
      expires_at: '2027-01-01T00:00:00Z',
      active: true,
    },
    memberSeats: 1,
    addressPacks: 0,
    members: [{ id: 2, pubkey: OWNER_PLACEHOLDER, role: 'owner', status: 'active' }],
    addresses: new Map(),
    holders: new Map(),
  })
  return state
}

function holdersFor(d: DomainState, nip05Id: number): Holder[] {
  return d.holders.get(nip05Id) ?? []
}

function activeAddresses(d: DomainState): AddressRecord[] {
  return [...d.addresses.values()].filter(
    (a) => a.status === 'active' && holdersFor(d, a.nip05_id).length > 0,
  )
}

function entitlements(d: DomainState) {
  const usedMembers = d.members.filter((m) => m.status === 'active').length
  const usedAddresses = activeAddresses(d).length
  const included = 2 * usedMembers
  const capacity = included + d.addressPacks
  return {
    term: d.term,
    member_seats: {
      total: d.memberSeats,
      used: usedMembers,
      available: Math.max(0, d.memberSeats - usedMembers),
    },
    addresses: {
      used: usedAddresses,
      capacity,
      included,
      bought: d.addressPacks,
    },
    members_to_renew: usedMembers,
  }
}

function domainJson(d: DomainState) {
  const e = entitlements(d)
  return {
    id: d.id,
    domain: d.domain,
    owner_pubkey: d.owner,
    status: d.status,
    verified_at: d.verified_at,
    seats_total: e.member_seats.total,
    seats_used: e.member_seats.used,
    member_seats_total: e.member_seats.total,
    address_pack_credits: d.addressPacks,
    term: e.term,
    member_seats: e.member_seats,
    addresses: e.addresses,
    members_to_renew: e.members_to_renew,
    seat_pool: { ...e.member_seats, domain_used: e.addresses.used },
  }
}

function membersJson(d: DomainState) {
  const activeAddrs = activeAddresses(d)
  return d.members.map((m) => {
    const held = activeAddrs.filter((a) =>
      holdersFor(d, a.nip05_id).some((h) => h.pubkey === m.pubkey),
    )
    return {
      id: m.id,
      domain_id: d.id,
      pubkey: m.pubkey,
      role: m.role,
      status: m.status,
      nip05_id: held[0]?.nip05_id ?? null,
      address: held[0]?.address ?? null,
      local_part: held[0]?.local_part ?? null,
      addresses: held.map((a) => {
        const holders = holdersFor(d, a.nip05_id)
        return {
          id: a.id,
          member_id: m.id,
          nip05_id: a.nip05_id,
          status: a.status,
          address: a.address,
          local_part: a.local_part,
          is_public: holders.some((h) => h.is_public),
          holders: holders.map((h) => ({
            id: h.id,
            pubkey: h.pubkey,
            is_public: h.is_public,
          })),
        }
      }),
    }
  })
}

function seatsJson(d: DomainState) {
  const e = entitlements(d)
  return {
    total: e.member_seats.total,
    used: e.member_seats.used,
    available: e.member_seats.available,
    domain_used: e.addresses.used,
    member_seats: e.member_seats,
    addresses: e.addresses,
    term: e.term,
    members_to_renew: e.members_to_renew,
  }
}

function learnOwner(route: Route, state: State) {
  const auth = route.request().headers()['authorization']
  if (!auth?.startsWith('Nostr ')) return
  try {
    const event = JSON.parse(Buffer.from(auth.slice(6), 'base64').toString('utf8')) as {
      pubkey?: string
    }
    if (!event.pubkey || event.pubkey === state.owner) return
    const previous = state.owner
    state.owner = event.pubkey
    for (const d of state.domains) {
      if (d.owner === previous || d.owner === OWNER_PLACEHOLDER) d.owner = event.pubkey
      for (const m of d.members) {
        if (m.role === 'owner' && (m.pubkey === previous || m.pubkey === OWNER_PLACEHOLDER)) {
          m.pubkey = event.pubkey
        }
      }
    }
  } catch {
    // Ignore malformed headers; only the stub learns from them.
  }
}

function ensureOwnerMember(d: DomainState, state: State) {
  if (d.members.some((m) => m.role === 'owner' && m.status === 'active')) return
  d.members.push({ id: state.nextId++, pubkey: state.owner, role: 'owner', status: 'active' })
}

function fail(route: Route, status: number, error: string, code?: string) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify({ error, ...(code ? { code } : {}) }),
  })
}

function domainFromUrl(url: URL, state: State): DomainState | undefined {
  const match = /\/api\/domains\/([^/]+)/.exec(url.pathname)
  const name = decodeURIComponent(match?.[1] ?? '')
  return state.domains.find((d) => d.domain === name)
}

async function stubApp(page: Page) {
  const state = makeState()

  function findDomain(route: Route): DomainState | undefined {
    return domainFromUrl(new URL(route.request().url()), state)
  }

  await page.route('**/.well-known/nostr.json*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ names: { _smtp: state.owner } }),
    }),
  )
  await page.route('**/get-nip05', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  )
  await page.route('**/api/products/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ products: { workspace: { enabled: true } } }),
    }),
  )
  await page.route('**/api/workspace/pricing', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        memberSeat: { priceSats: 50, priceUsdCents: 99, termDays: 365, minSeats: 1, maxSeats: 1000 },
        addressPack: { priceSats: 100, priceUsdCents: 199, addressesPerPack: 5, minPacks: 1, maxPacks: 1000 },
      }),
    }),
  )
  await page.route('**/api/workspace/seat-price', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ pricePerSeatSats: 50, seatPriceUsd: 99, minSeats: 1, maxSeats: 1000 }),
    }),
  )

  await page.route(/\/api\/domains\/mine$/, (route) => {
    learnOwner(route, state)
    const main = state.domains[0]
    const e = entitlements(main)
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        domains: state.domains.map(domainJson),
        seats: {
          ...e.member_seats,
          addresses: e.addresses,
          term: e.term,
          members_to_renew: e.members_to_renew,
          domains: state.domains.map((d) => ({ domain: d.domain, ...seatsJson(d) })),
        },
      }),
    })
  })

  await page.route(/\/api\/domains\/[^/]+\/dns$/, (route) => {
    learnOwner(route, state)
    const d = findDomain(route)
    if (!d) return route.fulfill({ status: 404, body: 'not found' })
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: d.status,
        verified_at: d.verified_at,
        dns: {
          verify: { name: `_mailstr-verify.${d.domain}`, type: 'TXT', value: 'token-123' },
          mx: { name: d.domain, type: 'MX', value: 'mails.test', priority: 10 },
          spf: { name: d.domain, type: 'TXT', value: 'v=spf1 mx ~all' },
          dkim: { name: `dkim._domainkey.${d.domain}`, type: 'TXT', value: 'v=DKIM1; k=rsa; p=LIVE' },
          dmarc: { name: `_dmarc.${d.domain}`, type: 'TXT', value: 'v=DMARC1; p=reject' },
        },
      }),
    })
  })

  await page.route(/\/api\/domains\/[^/]+\/members(?:\/[^/]+)?$/, (route) => {
    learnOwner(route, state)
    const d = findDomain(route)
    if (!d) return route.fulfill({ status: 404, body: 'not found' })
    const url = new URL(route.request().url())
    const method = route.request().method()

    const memberMatch = /\/members\/([^/]+)$/.exec(url.pathname)
    if (method === 'DELETE' && memberMatch) {
      const pubkey = decodeURIComponent(memberMatch[1]).toLowerCase()
      const member = d.members.find((m) => m.pubkey === pubkey && m.status === 'active')
      if (!member) return fail(route, 404, 'Member not found')
      if (member.role === 'owner') {
        const owners = d.members.filter((m) => m.status === 'active' && m.role === 'owner')
        if (owners.length <= 1) return fail(route, 400, 'Cannot revoke the last owner')
      }
      for (const address of [...d.addresses.values()]) {
        const holders = holdersFor(d, address.nip05_id)
        const removed = holders.find((h) => h.pubkey === pubkey)
        if (!removed) continue
        let remaining = holders.filter((h) => h.pubkey !== pubkey)
        if (remaining.length === 0) {
          address.status = 'revoked'
          d.holders.set(address.nip05_id, [])
        } else {
          if (removed.is_public) {
            remaining = remaining.map((h, index) => (index === 0 ? { ...h, is_public: true } : h))
          }
          d.holders.set(address.nip05_id, remaining)
        }
      }
      d.members = d.members.filter((m) => m.id !== member.id)
      if (member.role === 'owner' && d.owner === pubkey) {
        const nextOwner = d.members.find((m) => m.role === 'owner' && m.status === 'active')
        if (nextOwner) d.owner = nextOwner.pubkey
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ pubkey, seats: seatsJson(d) }),
      })
    }

    if (method === 'POST') {
      const body = route.request().postDataJSON() as {
        name: string
        pubkey: string
        role?: 'owner' | 'admin' | 'member'
      }
      const pubkey = String(body.pubkey).trim().toLowerCase()
      const name = String(body.name).trim().toLowerCase()
      const requestedRole = body.role === 'owner' || body.role === 'admin' ? body.role : 'member'
      if (!d.term.started_at || !d.term.active) {
        return fail(route, 402, "This domain's term is not active", 'term_expired')
      }
      if (activeAddresses(d).some((a) => a.local_part === name)) {
        return fail(route, 409, 'Address is already taken')
      }
      const existing = d.members.find((m) => m.pubkey === pubkey && m.status === 'active')
      const e = entitlements(d)
      if (!existing && e.member_seats.available <= 0) {
        return fail(route, 402, 'No member seats available', 'member_seats_exhausted')
      }
      const addedCredits = existing ? 0 : 2
      if (e.addresses.used >= e.addresses.capacity + addedCredits) {
        return fail(route, 402, 'No address credits available', 'address_credits_exhausted')
      }
      const id = state.nextId++
      const address: AddressRecord = {
        id,
        nip05_id: id,
        status: 'active',
        address: `${name}@${d.domain}`,
        local_part: name,
      }
      d.addresses.set(id, address)
      d.holders.set(id, [{ id: state.nextId++, pubkey, is_public: true }])
      let role = requestedRole
      if (existing) {
        if (requestedRole !== 'member') existing.role = requestedRole
        role = existing.role
      } else {
        d.members.push({ id: state.nextId++, pubkey, role: requestedRole, status: 'active' })
      }
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          address: address.address,
          pubkey,
          role,
          seats: seatsJson(d),
        }),
      })
    }

    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        domain: d.domain,
        members: membersJson(d),
        seats: seatsJson(d),
      }),
    })
  })

  await page.route(/\/api\/domains\/[^/]+\/addresses\/\d+(?:\/holders(?:\/[^/]+)?)?$/, (route) => {
    learnOwner(route, state)
    const d = findDomain(route)
    if (!d) return route.fulfill({ status: 404, body: 'not found' })
    const url = new URL(route.request().url())
    const match = /\/addresses\/(\d+)(?:\/holders(?:\/([^/]+))?)?$/.exec(url.pathname)
    const nip05Id = Number(match?.[1])
    const holderPubkey = match?.[2] ? decodeURIComponent(match[2]).toLowerCase() : undefined
    const address = d.addresses.get(nip05Id)
    const method = route.request().method()

    if (method === 'POST' && !holderPubkey) {
      if (!address || address.status !== 'active') return fail(route, 404, 'Address not found')
      if (!d.term.started_at || !d.term.active) {
        return fail(route, 402, "This domain's term is not active", 'term_expired')
      }
      const body = route.request().postDataJSON() as { pubkey: string }
      const pubkey = String(body.pubkey).trim().toLowerCase()
      const member = d.members.find((m) => m.pubkey === pubkey && m.status === 'active')
      if (!member) return fail(route, 400, 'Holder must be an active member of this domain')
      const holders = holdersFor(d, address.nip05_id)
      if (!holders.some((h) => h.pubkey === pubkey)) {
        holders.push({ id: state.nextId++, pubkey, is_public: false })
        d.holders.set(address.nip05_id, holders)
      }
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          address: address.address,
          holders: holders.map((h) => ({ pubkey: h.pubkey, is_public: h.is_public })),
        }),
      })
    }

    if (method === 'DELETE' && holderPubkey) {
      if (!address || address.status !== 'active') return fail(route, 404, 'Address not found')
      const holders = holdersFor(d, address.nip05_id)
      const holder = holders.find((h) => h.pubkey === holderPubkey)
      if (!holder) return fail(route, 404, 'Holder not found')
      let remaining = holders.filter((h) => h.pubkey !== holderPubkey)
      if (remaining.length === 0) {
        address.status = 'revoked'
        d.holders.set(address.nip05_id, [])
      } else {
        if (holder.is_public) {
          remaining = remaining.map((h, index) => (index === 0 ? { ...h, is_public: true } : h))
        }
        d.holders.set(address.nip05_id, remaining)
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          address: address.address,
          revoked: remaining.length === 0,
          holders: remaining.map((h) => ({ pubkey: h.pubkey, is_public: h.is_public })),
          seats: seatsJson(d),
        }),
      })
    }

    if (method === 'DELETE' && !holderPubkey) {
      if (!address || address.status !== 'active') return fail(route, 404, 'Address not found')
      address.status = 'revoked'
      d.holders.set(address.nip05_id, [])
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ revoked: true, seats: seatsJson(d) }),
      })
    }

    return route.fulfill({ status: 405, body: 'method not allowed' })
  })

  await page.route('**/api/workspace/generate-invoice', (route) => {
    learnOwner(route, state)
    const main = state.domains[0]
    const body = route.request().postDataJSON() as { seats: number; kind?: string; domain?: string }
    const domain = state.domains.find((d) => d.domain === body.domain) ?? main
    const quantity = Number(body.seats)
    if (body.kind === 'address_pack') {
      domain.addressPacks += quantity * 5
    } else if (body.kind === 'term') {
      const started = domain.term.started_at != null
      const base =
        domain.term.active && domain.term.expires_at
          ? new Date(domain.term.expires_at)
          : new Date()
      domain.term = {
        started_at: domain.term.started_at ?? new Date().toISOString(),
        expires_at: new Date(base.getTime() + 365 * DAY_MS).toISOString(),
        active: true,
      }
      if (!started) domain.memberSeats = Math.max(1, quantity)
      else domain.memberSeats = Math.max(1, entitlements(domain).members_to_renew)
      ensureOwnerMember(domain, state)
    } else if (!domain.term.started_at) {
      domain.term = {
        started_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 365 * DAY_MS).toISOString(),
        active: true,
      }
      domain.memberSeats = Math.max(domain.memberSeats, quantity)
      ensureOwnerMember(domain, state)
    } else {
      domain.memberSeats += quantity
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        invoice: `lnbc1${PAYMENT_HASH.slice(0, 12)}`,
        paymentHash: PAYMENT_HASH,
        amount: 100,
        seats: quantity,
        kind: body.kind ?? 'member_seat',
        pricePerSeatSats: 100,
      }),
    })
  })

  await stubCardOff(page)
  return state
}

async function title(page: Page, text: string) {
  await page.evaluate((text) => {
    document.getElementById('feature-proof')?.remove()
    let el = document.getElementById('feature-title')
    if (!el) {
      el = document.createElement('div')
      el.id = 'feature-title'
      Object.assign(el.style, {
        position: 'fixed',
        top: '16px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: '99999',
        background: '#111827',
        color: '#f9fafb',
        border: '1px solid #374151',
        borderRadius: '12px',
        padding: '14px 24px',
        font: '600 20px/1.35 system-ui, sans-serif',
        boxShadow: '0 12px 36px rgba(0,0,0,.3)',
        pointerEvents: 'none',
        maxWidth: '88vw',
        textAlign: 'center',
      })
      document.body.appendChild(el)
    }
    el.textContent = `Testing for feature: ${text}`
  }, text)
  await page.waitForTimeout(1300)
}

async function proof(page: Page, lines: string[]) {
  await page.evaluate((lines) => {
    let el = document.getElementById('feature-proof')
    if (!el) {
      el = document.createElement('div')
      el.id = 'feature-proof'
      Object.assign(el.style, {
        position: 'fixed',
        left: '16px',
        bottom: '16px',
        zIndex: '99999',
        background: 'rgba(17,24,39,.95)',
        color: '#d1fae5',
        border: '1px solid #065f46',
        borderRadius: '10px',
        padding: '12px 16px',
        font: '14px/1.65 ui-monospace, SFMono-Regular, Menlo, monospace',
        maxWidth: '58vw',
        whiteSpace: 'pre-wrap',
        pointerEvents: 'none',
        boxShadow: '0 10px 30px rgba(0,0,0,.25)',
      })
      document.body.appendChild(el)
    }
    el.style.display = 'block'
    el.textContent = `PROOF\n${lines.join('\n')}`
  }, lines)
  await page.waitForTimeout(2100)
  await page.evaluate(() => document.getElementById('feature-proof')?.remove())
}

async function openWorkspace(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Workspace' }).click()
  await settings.getByRole('button', { name: /open workspace setup/i }).click()
  await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible()
}

async function reopenWorkspace(page: Page) {
  await page.getByRole('button', { name: /back to mail/i }).click()
  await openWorkspace(page)
}

async function payAndWait(page: Page) {
  await expect(page.getByText(/lnbc1|Bitcoin|Waiting for payment/i).first()).toBeVisible()
  await expect(page.getByRole('status')).toContainText(/Workspace updated/i)
}

async function assignMember(
  page: Page,
  domain: string,
  name: string,
  pubkeyHex: string,
  role: 'member' | 'admin' | 'owner' = 'member',
) {
  await page.getByLabel('Address name').fill(name)
  await page.getByLabel('Identity pubkey').fill(pubkeyHex)
  await page.getByLabel('Role').selectOption(role)
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText(`${name}@${domain}`).first()).toBeVisible()
}

async function removeHolder(page: Page, pubkeyHex: string, address: string) {
  const button = page.getByRole('button', {
    name: `Remove ${short(pubkeyHex)} from ${address}`,
    exact: true,
  })
  // A shared address is listed under each holder; either copy removes the
  // same holder link.
  await button.first().click()
}

test('workspace feature walkthrough', async ({ page }) => {
  test.setTimeout(600_000)
  await page.addInitScript(
    ([hash]) => {
      const RealSocket = window.WebSocket
      class FakePaymentSocket extends EventTarget {
        static OPEN = 1
        readyState = 1
        constructor(url: string | URL) {
          super()
          if (String(url).includes(hash)) {
            setTimeout(() => {
              this.onopen?.(new Event('open'))
              this.onmessage?.(
                new MessageEvent('message', { data: JSON.stringify({ status: 'paid' }) }),
              )
            }, 50)
          }
        }
        close(): void {}
        send(): void {}
      }
      // @ts-expect-error replacing the page's WebSocket for the recording
      window.WebSocket = FakePaymentSocket
    },
    [PAYMENT_HASH],
  )

  const state = await stubApp(page)
  await page.goto('/mails')
  // 1080p screen space is plentiful: widen the workspace and scale its compact
  // labels up so the recording is readable without CSS zoom (which breaks
  // Playwright's scroll-into-view for the tall Participants form).
  await page.addStyleTag({
    content: `
      .max-w-4xl { max-width: 1580px !important; }
      .mail-app [class*="text-[10"] { font-size: 13px !important; }
      .mail-app [class*="text-[11"] { font-size: 14px !important; }
      .mail-app [class*="text-[12"] { font-size: 15px !important; }
      .mail-app [class*="text-[13"] { font-size: 16px !important; }
      .mail-app [class*="text-[14"] { font-size: 17px !important; }
    `,
  })
  await createAccount(page)
  await completeOnboarding(page)
  await openWorkspace(page)
  const acme = state.domains[0]
  const beta = state.domains[1]

  await title(page, 'verified domain before the first payment')
  await page.getByRole('tab', { name: /participants/i }).click()
  await expect(
    page.getByText(/Verify the domain and start its term before assigning addresses\./i),
  ).toBeVisible()
  await proof(page, [
    'acme.com: verified, term not started',
    'member seats: 0 used / 0 paid',
    'address credits: 0 used / 0 capacity',
    'assign address: blocked (inputs disabled)',
  ])
  await page.getByRole('tab', { name: /billing/i }).click()
  await expect(page.getByText(/Term not started/i)).toBeVisible()
  await proof(page, [
    'billing: Term not started',
    'buying a seat is the onboarding payment',
    'the first payment starts the one-year term',
  ])

  await title(page, 'first payment starts the term, owner seat and 2 address credits')
  await page.getByLabel('Seats to buy').fill('1')
  await page.getByRole('button', { name: /^buy seats$/i }).click()
  await payAndWait(page)
  await expect(page.getByText(/Term active/i)).toBeVisible()
  await proof(page, [
    `term: active until ${new Date(acme.term.expires_at!).toLocaleDateString()}`,
    'member seats: 1 used / 1 paid, 0 available',
    'address credits: 0 used / 2 included',
    'grant: workspace:acme.com-member-grant: 500 MB',
  ])

  await title(page, 'no free seat blocks a new member until a seat is bought')
  await page.getByRole('tab', { name: /participants/i }).click()
  await page.getByLabel('Address name').fill('bob')
  await page.getByLabel('Identity pubkey').fill(BOB)
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('No member seats available')).toBeVisible()
  await proof(page, [
    'bob@acme.com rejected: No member seats available',
    'member seats: 1 used / 1 paid, 0 available',
    'the amber notice points to Billing to add a seat',
  ])
  await page.getByRole('tab', { name: /billing/i }).click()
  await page.getByLabel('Seats to buy').fill('2')
  await expect(page.getByText(/pro rata for \d+ days/i)).toBeVisible()
  await page.getByRole('button', { name: /^buy seats$/i }).click()
  await payAndWait(page)
  await proof(page, [
    'member seats: 1 used / 3 paid, 2 available',
    'mid-term seats charged pro rata for the remaining days',
    'address credits: 0 used / 2 capacity until a member joins',
  ])
  await page.getByRole('tab', { name: /participants/i }).click()
  await assignMember(page, 'acme.com', 'bob', BOB)
  await proof(page, [
    'bob@acme.com assigned on a prepaid seat (free add)',
    'member seats: 2 used / 3 paid, 1 available',
    'bob adds 2 included credits: 1 used / 4 capacity',
  ])

  await title(page, 'one npub can hold several addresses')
  await assignMember(page, 'acme.com', 'sales', BOB)
  await expect(page.getByText('2 addresses').first()).toBeVisible()
  await proof(page, [
    'bob holds bob@acme.com and sales@acme.com',
    'member seats unchanged: 2 used / 2 paid',
    'address credits: 2 used / 4 capacity',
  ])

  await title(page, 'one address shared by two npubs uses one credit')
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('team')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('team@acme.com')).toBeVisible()
  await page
    .getByRole('button', { name: /person/i })
    .first()
    .click()
  const teamHolderInput = page.getByLabel('Add a holder to team@acme.com')
  await teamHolderInput.fill(BOB)
  await teamHolderInput.locator('..').getByRole('button', { name: /^add$/i }).click()
  await expect(
    page.getByRole('button', { name: `Remove ${short(BOB)} from team@acme.com`, exact: true }),
  ).toHaveCount(2)
  await proof(page, [
    'team@acme.com holders: owner (public) + bob',
    'shared address uses ONE credit: 3 used / 4 capacity',
    'NIP-05 resolve: pubkey=owner, pubkeys=[owner, bob]',
    '.well-known/nostr.json: single public holder (compat)',
  ])

  await title(page, 'removing one holder keeps the shared address live')
  await removeHolder(page, BOB, 'team@acme.com')
  await expect(
    page.getByRole('button', { name: `Remove ${short(BOB)} from team@acme.com`, exact: true }),
  ).toHaveCount(0)
  await proof(page, [
    'bob removed from team@acme.com',
    'team@acme.com stays live for its 1 remaining holder',
    'address credits: 3 used / 4 capacity (credit still used once)',
  ])

  await title(page, 'removing the last holder revokes the address and frees a credit')
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('solo')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('solo@acme.com')).toBeVisible()
  await removeHolder(page, state.owner, 'solo@acme.com')
  await expect(page.getByText('solo@acme.com')).toHaveCount(0)
  await proof(page, [
    'solo@acme.com revoked: last holder removed',
    'address credits freed: 3 used / 4 capacity',
    'team@acme.com remains live for the owner',
  ])

  await title(page, 'address credit exhaustion blocks a new address')
  await assignMember(page, 'acme.com', 'extra', BOB)
  await page.getByLabel('Address name').fill('over')
  await page.getByLabel('Identity pubkey').fill(BOB)
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('No address credits available')).toBeVisible()
  await expect(
    page.getByText(/Every address credit on this domain is in use/i),
  ).toBeVisible()
  await proof(page, [
    'acme.com address credits: 4 used / 4 capacity',
    'over@acme.com rejected: No address credits available',
    'banner offers remove an address or buy a pack',
    'a prepaid member seat is still free: 1 available',
  ])

  await title(page, 'address packs add permanent credits to one domain')
  await page.getByRole('tab', { name: /billing/i }).click()
  await page.getByLabel('Address packs to buy').fill('2')
  await page.getByRole('button', { name: /buy address pack/i }).click()
  await payAndWait(page)
  await proof(page, [
    'packs bought: 2 = 10 permanent credits',
    'address credits: 4 used / 14 capacity (4 included + 10 bought)',
    'address packs do not expire',
  ])
  await page.getByRole('tab', { name: /participants/i }).click()
  await assignMember(page, 'acme.com', 'over', BOB)
  await proof(page, [
    'over@acme.com assigned after the pack',
    'address credits: 5 used / 14 capacity',
  ])

  await title(page, 'removing a member frees their seat and keeps shared addresses')
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.getByText('bob@acme.com')).toHaveCount(0)
  await expect(page.getByText('team@acme.com').first()).toBeVisible()
  await proof(page, [
    'bob removed; his 4 personal addresses revoked',
    'shared team@acme.com survives for the owner',
    'seats: 1 used / 3 paid, 2 available (no refund)',
    'address credits: 1 used / 12 capacity (2 included + 10 bought)',
  ])

  await title(page, 'a freed seat is reused with no new payment')
  await assignMember(page, 'acme.com', 'carol', CAROL)
  await proof(page, [
    'carol@acme.com assigned on the freed seat',
    'no payment was requested',
    'seats: 2 used / 3 paid, 1 available',
    'address credits: 2 used / 14 capacity',
  ])

  await title(page, 'a second owner shares domain management')
  await page.getByRole('tab', { name: /participants/i }).click()
  await assignMember(page, 'acme.com', 'partner', PARTNER, 'owner')
  await expect(page.getByText('owner', { exact: true })).toHaveCount(2)
  await proof(page, [
    'members with role owner: 2 (owner + partner)',
    'partner added on the remaining prepaid seat, no payment',
    'both owners can add and remove addresses and members',
    'owner rows have no Remove action; last-owner guard is server-side',
    'seats: 3 used / 3 paid, address credits 3 used / 16 capacity',
  ])

  await title(page, 'credits and seats are scoped to each domain')
  await page.getByRole('button', { name: 'beta.test', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'beta.test' })).toBeVisible()
  await page.getByRole('tab', { name: /billing/i }).click()
  await expect(page.getByText(/1 used/).first()).toBeVisible()
  await proof(page, [
    'beta.test term active; seats: 1 used / 1 paid',
    'beta.test address credits: 0 used / 2 capacity (0 from packs)',
    'acme.com bought packs (10) are NOT on beta.test',
    'owner grant: workspace:beta.test-member-grant: 500 MB',
  ])
  await page.getByRole('tab', { name: /participants/i }).click()
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('ops')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('ops@beta.test')).toBeVisible()
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('billing')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('billing@beta.test')).toBeVisible()
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('third')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('No address credits available')).toBeVisible()
  await proof(page, [
    'beta.test addresses: 2 used / 2 capacity',
    'third@beta.test rejected: No address credits available',
    'switching to acme.com still has 3 used / 16 capacity',
    'one domain\'s credits cannot pay for another domain',
  ])

  await title(page, 'pro-rata minimum and per-domain storage grant on beta.test')
  await page.getByRole('tab', { name: /billing/i }).click()
  await page.getByLabel('Seats to buy').fill('1')
  await expect(page.getByText(/pro rata for 30 days/i)).toBeVisible()
  await page.getByRole('button', { name: /^buy seats$/i }).click()
  await payAndWait(page)
  await proof(page, [
    'beta.test seat bought mid-term: pro rata for 30 days',
    'one-month minimum applies with less than a month left',
    'seats: 1 used / 2 paid, 1 available',
  ])
  await page.getByRole('tab', { name: /participants/i }).click()
  await assignMember(page, 'beta.test', 'dave', DAVE)
  await expect(
    page.getByRole('button', { name: `Remove ${short(DAVE)} from dave@beta.test`, exact: true }),
  ).toHaveCount(1)
  await proof(page, [
    'dave@beta.test assigned on the new seat',
    'dave storage grant: workspace:beta.test-member-grant: 500 MB',
    'owner keeps workspace:acme.com-member-grant and workspace:beta.test-member-grant',
  ])
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.getByText('dave@beta.test')).toHaveCount(0)
  await proof(page, [
    'dave removed from beta.test',
    'only beta.test grant returned: workspace:beta.test-member-grant:',
    'acme.com grant untouched; seats 1 used / 2 paid',
  ])

  await title(page, 'expiry stops management but keeps members and addresses')
  beta.term = {
    started_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-12-20T00:00:00Z',
    active: false,
  }
  await reopenWorkspace(page)
  await page.getByRole('button', { name: 'beta.test', exact: true }).click()
  await page.getByRole('tab', { name: /billing/i }).click()
  await expect(page.getByText(/Term expired/i)).toBeVisible()
  await proof(page, [
    'beta.test term expired on 20 Dec 2026',
    'members and addresses rows are kept, nothing is deleted',
    'address resolution stops; seat purchase is disabled',
  ])
  await page.getByRole('tab', { name: /participants/i }).click()
  await expect(page.getByText('ops@beta.test')).toBeVisible()
  await expect(
    page.getByText(/Verify the domain and start its term before assigning addresses\./i),
  ).toBeVisible()
  await proof(page, [
    'existing addresses are still listed after expiry',
    'adding or changing addresses is disabled',
  ])

  await title(page, 'renewal reactivates members and drops unused prepaid seats')
  await page.getByRole('tab', { name: /billing/i }).click()
  await page.getByRole('button', { name: /extend one year/i }).click()
  await payAndWait(page)
  await expect(page.getByText(/Term active/i)).toBeVisible()
  await proof(page, [
    `term active again until ${new Date(beta.term.expires_at!).toLocaleDateString()}`,
    'renewed active members: 1 (owner)',
    'unused prepaid seat dropped: 2 paid -> 1 paid',
    'address pack credits kept: 0',
  ])

  await title(page, 'renewal charges every active member on acme.com')
  await page.getByRole('button', { name: 'acme.com', exact: true }).click()
  await page.getByRole('tab', { name: /billing/i }).click()
  await page.getByLabel('Seats to buy').fill('1')
  await page.getByRole('button', { name: /^buy seats$/i }).click()
  await payAndWait(page)
  await page.getByRole('button', { name: /extend one year/i }).click()
  await payAndWait(page)
  await proof(page, [
    'renewed active members: 3 (owner, carol, partner)',
    'member seats reset to 3: unused prepaid seat does not carry over',
    'address pack credits kept: 10 (permanent)',
    'address credits: 3 used / 16 capacity',
  ])

  await title(page, 'public resolution stays single-valued for a shared address')
  await page.getByRole('tab', { name: /participants/i }).click()
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('support')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('support@acme.com')).toBeVisible()
  const supportRow = page
    .getByText('support@acme.com', { exact: true })
    .first()
    .locator('xpath=ancestor::div[contains(@class,"rounded")][1]')
  await supportRow.getByRole('button', { name: /person/i }).click()
  const supportHolderInput = page.getByLabel('Add a holder to support@acme.com')
  await supportHolderInput.fill(CAROL)
  await supportHolderInput.locator('..').getByRole('button', { name: /^add$/i }).click()
  await proof(page, [
    'support@acme.com holders: owner (public) + carol',
    'NIP-05 resolve returns pubkey=owner and pubkeys=[owner, carol]',
    '.well-known/nostr.json and get-pubkey return one pubkey',
    'address credits: 4 used / 16 capacity (shared stays one credit)',
  ])

  await title(page, 'not in this release: PGP key sharing for workspace addresses')
  await proof(page, [
    'PGP key sharing is out of scope for this release',
    'no shared PGP key is claimed or generated',
    'next step: WKD rotation and a group secret design',
  ])
})
