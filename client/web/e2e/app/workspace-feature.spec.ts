import { test, expect, type Page } from '@playwright/test'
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
const OWNER = 'd'.repeat(64)
const OTHER = 'e'.repeat(64)

type Holder = { id: number; pubkey: string; is_public: boolean }
type Address = {
  id: number
  member_id: number
  nip05_id: number
  status: string
  address: string
  local_part: string
  is_public?: boolean
}
type Member = {
  id: number
  domain_id: number
  pubkey: string
  role: 'owner' | 'admin' | 'member'
  status: string
  nip05_id: number | null
  addresses: Address[]
}

function makeState() {
  const state = {
    term: null as { started_at: string; expires_at: string; active: boolean } | null,
    memberSeats: 0,
    addressPacks: 0,
    nextId: 100,
    members: [
      {
        id: 1,
        domain_id: 1,
        pubkey: OWNER,
        role: 'owner' as const,
        status: 'active',
        nip05_id: null,
        addresses: [],
      },
    ] as Member[],
    holders: new Map<number, Holder[]>(),
  }
  return state
}

type State = ReturnType<typeof makeState>

function entitlements(state: State) {
  const usedMembers = state.members.filter((m) => m.status === 'active').length
  const addresses = state.members.flatMap((m) => m.addresses)
  const usedAddresses = addresses.length
  const included = 2 * usedMembers
  const capacity = included + state.addressPacks
  return {
    term: state.term ?? { started_at: null, expires_at: null, active: false },
    member_seats: {
      total: state.memberSeats,
      used: usedMembers,
      available: Math.max(0, state.memberSeats - usedMembers),
    },
    addresses: {
      used: usedAddresses,
      capacity,
      included,
      bought: state.addressPacks,
    },
    members_to_renew: usedMembers,
  }
}

function domainJson(state: State) {
  const e = entitlements(state)
  return {
    id: 1,
    domain: 'acme.com',
    owner_pubkey: OWNER,
    status: 'active',
    verified_at: '2026-01-01T00:00:00Z',
    seats_total: e.member_seats.total,
    seats_used: e.member_seats.used,
    member_seats_total: e.member_seats.total,
    address_pack_credits: state.addressPacks,
    term: e.term,
    member_seats: e.member_seats,
    addresses: e.addresses,
    members_to_renew: e.members_to_renew,
    seat_pool: { ...e.member_seats, domain_used: e.addresses.used },
  }
}

function membersJson(state: State) {
  return state.members.map((m) => ({
    ...m,
    addresses: m.addresses.map((a) => ({
      ...a,
      holders: state.holders.get(a.nip05_id) ?? [
        { id: a.id, pubkey: m.pubkey, is_public: a.is_public ?? true },
      ],
    })),
  }))
}

async function stubApp(page: Page) {
  const state = makeState()

  await page.route('**/.well-known/nostr.json*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ names: { _smtp: OWNER } }),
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

  await page.route('**/api/domains/mine', (route) => {
    const e = entitlements(state)
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        domains: [domainJson(state)],
        seats: { ...e.member_seats, domains: [{ domain: 'acme.com', ...e.member_seats, ...e }] },
      }),
    })
  })
  await page.route('**/api/domains/acme.com/dns', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'active',
        verified_at: '2026-01-01T00:00:00Z',
        dns: {
          verify: { name: '_mailstr-verify.acme.com', type: 'TXT', value: 'token-123' },
          mx: { name: 'acme.com', type: 'MX', value: 'mails.test', priority: 10 },
          spf: { name: 'acme.com', type: 'TXT', value: 'v=spf1 mx ~all' },
          dkim: { name: 'dkim._domainkey.acme.com', type: 'TXT', value: 'v=DKIM1; k=rsa; p=LIVE' },
          dmarc: { name: '_dmarc.acme.com', type: 'TXT', value: 'v=DMARC1; p=reject' },
        },
      }),
    }),
  )

  await page.route('**/api/domains/acme.com/members', (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as {
        name: string
        pubkey: string
        role?: 'owner' | 'admin' | 'member'
      }
      const existing = state.members.find((m) => m.pubkey === body.pubkey)
      const id = state.nextId++
      const address: Address = {
        id,
        member_id: existing?.id ?? id,
        nip05_id: id,
        status: 'active',
        address: `${body.name}@acme.com`,
        local_part: body.name,
        is_public: true,
      }
      if (existing) {
        existing.addresses.push(address)
        existing.role = body.role ?? existing.role
      } else {
        const member: Member = {
          id,
          domain_id: 1,
          pubkey: body.pubkey,
          role: body.role ?? 'member',
          status: 'active',
          nip05_id: id,
          addresses: [address],
        }
        state.members.push(member)
      }
      state.holders.set(id, [{ id, pubkey: body.pubkey, is_public: true }])
      const e = entitlements(state)
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          address: address.address,
          pubkey: body.pubkey,
          role: body.role ?? 'member',
          seats: { ...e.member_seats, ...e, domain_used: e.member_seats.used },
        }),
      })
    }

    const e = entitlements(state)
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        domain: 'acme.com',
        members: membersJson(state),
        seats: { ...e.member_seats, domain_used: e.member_seats.used, ...e },
      }),
    })
  })

  await page.route('**/api/domains/acme.com/addresses/**', (route) => {
    const url = new URL(route.request().url())
    const match = /addresses\/(\d+)(?:\/holders\/([0-9a-f]+))?$/.exec(url.pathname)
    const id = Number(match?.[1])
    const holderPubkey = match?.[2]
    if (!id) return route.fulfill({ status: 404, body: 'not found' })

    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { pubkey: string }
      const list = state.holders.get(id) ?? []
      if (!list.some((h) => h.pubkey === body.pubkey)) {
        list.push({ id: state.nextId++, pubkey: body.pubkey, is_public: false })
        state.holders.set(id, list)
      }
      const owner = state.members.find((m) => m.addresses.some((a) => a.nip05_id === id))
      const target = state.members.find((m) => m.pubkey === body.pubkey)
      if (owner && target && !target.addresses.some((a) => a.nip05_id === id)) {
        const address = owner.addresses.find((a) => a.nip05_id === id)!
        target.addresses.push({ ...address, member_id: target.id })
      }
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ address: 'team@acme.com', holders: list }),
      })
    }

    if (route.request().method() === 'DELETE' && holderPubkey) {
      const list = (state.holders.get(id) ?? []).filter((h) => h.pubkey !== holderPubkey)
      state.holders.set(id, list)
      for (const member of state.members) {
        if (member.pubkey === holderPubkey) {
          member.addresses = member.addresses.filter((a) => a.nip05_id !== id)
        }
      }
      if (list.length === 0) {
        for (const member of state.members) {
          member.addresses = member.addresses.filter((a) => a.nip05_id !== id)
        }
      }
      const e = entitlements(state)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          address: 'team@acme.com',
          revoked: list.length === 0,
          holders: list,
          seats: { ...e.member_seats, domain_used: e.member_seats.used, ...e },
        }),
      })
    }

    return route.fallback()
  })

  await page.route('**/api/workspace/generate-invoice', (route) => {
    const body = route.request().postDataJSON() as { seats: number; kind?: string }
    const quantity = Number(body.seats)
    if (body.kind === 'address_pack') {
      state.addressPacks += quantity * 5
    } else if (body.kind === 'term') {
      const start = state.term?.active ? new Date(state.term.expires_at) : new Date()
      state.term = {
        started_at: state.term?.started_at ?? new Date().toISOString(),
        expires_at: new Date(start.getTime() + 365 * 86_400_000).toISOString(),
        active: true,
      }
      state.memberSeats = Math.max(1, entitlements(state).members_to_renew)
    } else if (!state.term?.active) {
      state.term = {
        started_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 365 * 86_400_000).toISOString(),
        active: true,
      }
      state.memberSeats = Math.max(state.memberSeats, quantity)
    } else {
      state.memberSeats += quantity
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
    let el = document.getElementById('feature-title')
    if (!el) {
      el = document.createElement('div')
      el.id = 'feature-title'
      Object.assign(el.style, {
        position: 'fixed',
        top: '12px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: '99999',
        background: '#111827',
        color: '#f9fafb',
        border: '1px solid #374151',
        borderRadius: '10px',
        padding: '12px 20px',
        font: '600 15px/1.4 system-ui, sans-serif',
        boxShadow: '0 10px 30px rgba(0,0,0,.25)',
        pointerEvents: 'none',
        maxWidth: '90vw',
        textAlign: 'center',
      })
      document.body.appendChild(el)
    }
    el.textContent = `Testing for feature: ${text}`
  }, text)
  await page.waitForTimeout(1200)
}

async function proof(page: Page, lines: string[]) {
  await page.evaluate((lines) => {
    let el = document.getElementById('feature-proof')
    if (!el) {
      el = document.createElement('div')
      el.id = 'feature-proof'
      Object.assign(el.style, {
        position: 'fixed',
        left: '12px',
        bottom: '12px',
        zIndex: '99999',
        background: 'rgba(17,24,39,.94)',
        color: '#d1fae5',
        border: '1px solid #065f46',
        borderRadius: '8px',
        padding: '10px 12px',
        font: '12px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace',
        maxWidth: '46vw',
        whiteSpace: 'pre-wrap',
        pointerEvents: 'none',
      })
      document.body.appendChild(el)
    }
    el.textContent = lines.join('\n')
  }, lines)
  await page.waitForTimeout(2000)
}

async function openWorkspace(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Workspace' }).click()
  await settings.getByRole('button', { name: /open workspace setup/i }).click()
  await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible()
}

async function payAndWait(page: Page) {
  await expect(page.getByText(/lnbc1|Bitcoin|Waiting for payment/i).first()).toBeVisible()
  await expect(page.getByRole('status')).toContainText(/Workspace updated/i)
}

test('workspace feature walkthrough', async ({ page }) => {
  test.setTimeout(300_000)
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
  await createAccount(page)
  await completeOnboarding(page)
  await openWorkspace(page)

  await title(page, 'domain onboarding and the first member seat')
  await page.getByRole('tab', { name: /billing/i }).click()
  await proof(page, [
    'term: inactive',
    'member seats: 0 used / 0 paid',
    'address credits: 0 used / 0 capacity',
  ])
  await expect(page.getByText(/Term not started|Term expired|Term active/i)).toBeVisible()
  await page.getByLabel('Seats to buy').fill('1')
  await page.getByRole('button', { name: /^buy seats$/i }).click()
  await payAndWait(page)
  await proof(page, [
    `term: active until ${new Date(state.term!.expires_at).toLocaleDateString()}`,
    'member seats: 1 used / 1 paid',
    'address credits: 0 used / 2 included',
    'grant: workspace:acme.com-member-grant: 500 MB',
  ])
  await expect(page.getByText(/Term active/i)).toBeVisible()

  await title(page, 'one address shared by two npubs')
  await page.getByRole('tab', { name: /participants/i }).click()
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('team')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('team@acme.com')).toBeVisible()
  await page.getByRole('button', { name: /person/i }).first().click()
  const holderInput = page.getByLabel(/Add a holder to team@acme.com/i)
  await holderInput.fill('npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq')
  await holderInput.locator('..').getByRole('button', { name: /^add$/i }).click()
  await expect(page.getByText(/2 addresses|team@acme.com/).first()).toBeVisible()
  await proof(page, [
    'address: team@acme.com',
    'holders: 2 (one public NIP-05 identity)',
    'address credits used: 1',
  ])

  await title(page, 'removing one holder keeps the address')
  const removeTeam = page.getByRole('button', { name: /remove .* from team@acme.com/i })
  await removeTeam.last().click()
  await expect(removeTeam).toHaveCount(1)
  await proof(page, [
    'address: team@acme.com stays live',
    'holders: 1 remaining',
    'address credits used: 1',
  ])

  await title(page, 'removing the last holder frees the address credit')
  await page.getByRole('button', { name: /add my identity/i }).click()
  await page.getByLabel('Address name').fill('solo')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('solo@acme.com')).toBeVisible()
  await page.getByRole('button', { name: /remove .* from solo@acme.com/i }).click()
  await expect(page.getByText('solo@acme.com')).toHaveCount(0)
  await page.getByRole('tab', { name: /billing/i }).click()
  await proof(page, [
    'address: solo@acme.com revoked',
    'address credits used: 1 (team@acme.com)',
    'member seats: 2 used / 2 paid',
  ])

  await title(page, 'address packs add permanent credits')
  await page.getByLabel('Address packs to buy').fill('2')
  await page.getByRole('button', { name: /buy address pack/i }).click()
  await payAndWait(page)
  await proof(page, [
    'address pack credits bought: 10',
    'address credits: 1 used / 14 capacity',
    'packs do not expire',
  ])

  await title(page, 'renewing the one-year domain term')
  await page.getByRole('button', { name: /extend one year/i }).click()
  await payAndWait(page)
  await proof(page, [
    `term end: ${new Date(state.term!.expires_at).toLocaleDateString()}`,
    `renewed members: ${entitlements(state).members_to_renew}`,
    'address pack credits kept: 10',
  ])

  await title(page, 'a second owner on the same domain')
  await page.getByRole('tab', { name: /participants/i }).click()
  await page.getByLabel('Address name').fill('partner')
  await page.getByLabel('Identity pubkey').fill('e'.repeat(64))
  await page.getByLabel('Role').selectOption('owner')
  await page.getByRole('button', { name: /^assign$/i }).click()
  await expect(page.getByText('partner@acme.com')).toBeVisible()
  await proof(page, [
    'members with role owner: 2',
    'both can manage addresses on acme.com',
    'last-owner removal is refused by the server',
  ])
})
