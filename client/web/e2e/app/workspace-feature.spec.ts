import { test, expect, type Page } from '@playwright/test'
import { createAccount, completeOnboarding, stubCardOff } from './helpers'

/**
 * Recorded walkthrough of the workspace cart pricing flow.
 *
 * Backend answers are scripted so the recording is hermetic: domain setup,
 * adding a user and alias to the cart, the live price breakup, paying one
 * invoice for seats + aliases, applying the cart, and buying any x seats +
 * y aliases together from Billing.
 *
 * Run with:
 *   node_modules/.bin/playwright test --config=playwright.feature.config.ts
 */

const PAYMENT_HASH = 'f'.repeat(64)
const BRIDGE_PK = 'a'.repeat(64)
const HEX = (c: string) => c.repeat(64)

type Member = { id: number; pubkey: string; role: 'owner' | 'admin' | 'member'; status: 'active' }
type Alias = { localPart: string; holders: string[] }

const DNS = {
  verify: { name: '_mailstr-verify.acme.test', type: 'TXT', value: 'token-123' },
  mx: { name: 'acme.test', type: 'MX', value: 'mails.test', priority: 10 },
  spf: { name: 'acme.test', type: 'TXT', value: 'v=spf1 mx ~all' },
  dkim: { name: 'dkim._domainkey.acme.test', type: 'TXT', value: 'v=DKIM1; k=rsa; p=PENDING' },
  dmarc: { name: '_dmarc.acme.test', type: 'TXT', value: 'v=DMARC1; p=reject' },
}

async function stub(page: Page) {
  await page.route('**/.well-known/nostr.json*', (route) => {
    const url = new URL(route.request().url())
    const names: Record<string, string> = { _smtp: BRIDGE_PK }
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ names: url.searchParams.get('name') ? names : {} }),
    })
  })
  await page.route('**/get-nip05', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  )
  await page.route('**/api/products/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        products: {
          form: { enabled: true },
          mail: { enabled: true },
          workspace: { enabled: true },
          storage: { enabled: true },
        },
      }),
    }),
  )

  let verified = false
  let paidSeats = 0
  let paidAliases = 0
  const members: Member[] = []
  const aliases: Alias[] = []
  let ownerPubkey = HEX('d')
  let pending: {
    seats: number
    aliases: number
    cart?: { members?: Array<{ pubkey: string; role: Member['role'] }>; aliases?: Alias[] }
  } | null = null

  const domain = () => ({
    id: 1,
    domain: 'acme.test',
    owner_pubkey: ownerPubkey,
    status: verified ? 'active' : 'pending',
    verified_at: verified ? '2026-01-01T00:00:00Z' : null,
    seats_total: paidSeats,
    seats_used: members.length,
    member_seats: {
      total: paidSeats,
      used: members.length,
      available: Math.max(0, paidSeats - members.length),
    },
    aliases: {
      total: paidAliases,
      used: aliases.length,
      available: Math.max(0, paidAliases - aliases.length),
    },
    first_purchase: paidSeats === 0 && paidAliases === 0,
  })

  await page.route('**/api/domains/mine', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ domains: [domain()] }),
    }),
  )
  await page.route('**/api/domains/acme.test/dns', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: verified ? 'active' : 'pending',
        verified_at: verified ? '2026-01-01T00:00:00Z' : null,
        dns: verified ? { ...DNS, dkim: { ...DNS.dkim, value: 'v=DKIM1; k=rsa; p=LIVE' } } : DNS,
      }),
    }),
  )
  await page.route('**/api/domains/acme.test/verify', (route) => {
    verified = true
    if (!members.some((m) => m.role === 'owner')) {
      members.push({ id: 1, pubkey: ownerPubkey, role: 'owner', status: 'active' })
    }
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'verified', onboarding: { dkim: 'created' } }),
    })
  })
  await page.route('**/api/domains/acme.test/members', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        members: members.map((m) => ({
          ...m,
          domain_id: 1,
          nip05_id: null,
          addresses: aliases
            .filter((a) => a.holders.includes(m.pubkey))
            .map((a, i) => ({
              id: i + 1,
              member_id: m.id,
              nip05_id: 100 + i,
              status: 'active',
              local_part: a.localPart,
              address: `${a.localPart}@acme.test`,
              is_public: a.holders[0] === m.pubkey,
              holders: a.holders.map((pubkey, hi) => ({
                id: hi + 1,
                pubkey,
                is_public: hi === 0,
              })),
            })),
        })),
        seats: {
          ...domain().member_seats,
          domain_used: aliases.length,
          member_seats: domain().member_seats,
          aliases: domain().aliases,
          first_purchase: domain().first_purchase,
        },
      }),
    }),
  )
  await page.route('**/api/workspace/pricing', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        seat: { priceSats: 5000, priceUsdCents: 99, maxQuantity: 1000 },
        alias: { priceSats: 500, priceUsdCents: 49, maxQuantity: 1000 },
      }),
    }),
  )
  await page.route('**/api/workspace/seat-price', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ pricePerSeatSats: 5000, seatPriceUsd: 99, minSeats: 1, maxSeats: 1000 }),
    }),
  )
  await page.route('**/api/workspace/generate-invoice', (route) => {
    const body = route.request().postDataJSON() as {
      seats: number
      aliases: number
      cart?: { members?: Array<{ pubkey: string; role: Member['role'] }>; aliases?: Alias[] }
    }
    // Creating an invoice must not apply anything yet: only fulfilment does.
    pending = body
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        invoice: 'lnbc1walkthrough',
        paymentHash: PAYMENT_HASH,
        amount: body.seats * 5000 + body.aliases * 500,
        seats: body.seats,
        aliases: body.aliases,
      }),
    })
  })
  await page.route('**/api/test/fulfil', (route) => {
    if (pending) {
      paidSeats += pending.seats
      paidAliases += pending.aliases
      for (const m of pending.cart?.members ?? []) {
        if (!members.some((x) => x.pubkey === m.pubkey)) {
          members.push({ id: members.length + 1, pubkey: m.pubkey, role: m.role, status: 'active' })
        }
      }
      for (const a of pending.cart?.aliases ?? []) {
        if (!aliases.some((x) => x.localPart === a.localPart)) aliases.push(a)
      }
      pending = null
    }
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ fulfilled: true }),
    })
  })
  await page.route('**/dns-query**', (route) => {
    const url = new URL(route.request().url())
    const name = url.searchParams.get('name') ?? ''
    const type = url.searchParams.get('type') ?? ''
    const answers: string[] = []
    if (name === 'acme.test' && type === 'MX') answers.push('10 mails.test.')
    if (name === 'acme.test' && type === 'TXT') answers.push('"v=spf1 mx ~all"')
    if (name === 'dkim._domainkey.acme.test' && type === 'TXT') {
      answers.push(`"v=DKIM1; k=rsa; p=${verified ? 'LIVE' : 'PENDING'}"`)
    }
    if (name === '_dmarc.acme.test' && type === 'TXT') answers.push(`"v=DMARC1; p=reject"`)
    return route.fulfill({
      status: 200,
      contentType: 'application/dns-json',
      body: JSON.stringify({
        Status: 0,
        Answer: answers.map((data) => ({ name, type: type === 'MX' ? 15 : 16, data })),
      }),
    })
  })
  await stubCardOff(page)
  return {
    setOwner: (pubkey: string) => {
      ownerPubkey = pubkey
    },
  }
}

test.beforeEach(async ({ page }) => {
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
              void fetch('/api/test/fulfil', { method: 'POST' }).finally(() => {
                this.onmessage?.(
                  new MessageEvent('message', { data: JSON.stringify({ status: 'paid' }) }),
                )
              })
            }, 900)
          } else {
            const real = new RealSocket(String(url))
            for (const key of ['onopen', 'onmessage', 'onerror', 'onclose'] as const) {
              const forward = (v: unknown) => {
                // @ts-expect-error index assignment
                this[key] = v
              }
              forward(real[key])
              Object.defineProperty(this, key, {
                set: forward,
                get: () => real[key],
                configurable: true,
              })
            }
            this.close = () => real.close()
            this.send = (d: string) => real.send(d)
          }
        }
        close(): void {}
        send(): void {}
      }
      // @ts-expect-error replacing the page's WebSocket
      window.WebSocket = FakePaymentSocket
    },
    [PAYMENT_HASH],
  )
})

test('workspace cart pricing walkthrough', async ({ page }) => {
  await stub(page)
  await page.goto('/mails')
  await createAccount(page)
  await completeOnboarding(page)

  // Title card.
  await page.evaluate(() => {
    const card = document.createElement('div')
    card.textContent = 'Testing for workspace cart pricing'
    card.id = 'feature-title'
    Object.assign(card.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '9999',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: '48px',
      background: '#fff',
      color: '#111',
    })
    document.body.appendChild(card)
    setTimeout(() => card.remove(), 1200)
  })

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Workspace' }).click()
  await settings.getByRole('button', { name: /open workspace setup/i }).click()

  // Setup + verify.
  await page.getByRole('button', { name: /verify domain/i }).click()
  await page.getByRole('button', { name: /check my dns/i }).click()
  await page.getByRole('button', { name: /continue to participants/i }).click()
  await page.getByRole('button', { name: /manage users and addresses/i }).click()
  await expect(page.getByRole('dialog', { name: /manage users and addresses/i })).toBeVisible()

  // Add a user to the cart: the price breakup updates live on the side.
  await page.getByLabel('Identity pubkey').fill(HEX('e'))
  await page.getByRole('button', { name: /add to cart/i }).nth(0).click()
  await expect(page.getByText(/2 × user seat/i)).toBeVisible()
  await expect(page.getByText(/\$1\.98/).first()).toBeVisible()

  // Assign an alias to that user.
  await page.getByPlaceholder('alias').fill('team')
  await page.getByRole('checkbox', { name: /eeeeeeee/i }).check()
  await page.getByRole('button', { name: /add to cart/i }).nth(1).click()
  await expect(page.getByText(/1 × alias/i)).toBeVisible()
  await expect(page.getByText(/\$2\.47/).first()).toBeVisible()

  // Generate the invoice and fulfil it; the cart clears and counts update.
  await page.getByRole('button', { name: /generate invoice/i }).click()
  await expect(page.getByText('lnbc1walkthrough')).toBeVisible()
  await expect(page.getByText(/add a user or an alias/i)).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/2 used \/ 2 total/i)).toBeVisible()
  await expect(page.getByRole('dialog', { name: /manage users and addresses/i })).toBeVisible()

  // Subsequent additions can be alias-only: only the new alias is charged.
  await page.getByPlaceholder('alias').fill('sales')
  await page.getByRole('checkbox', { name: /eeeeeeee/i }).check()
  await page.getByRole('button', { name: /add to cart/i }).nth(1).click()
  await expect(page.getByText(/1 × alias/i)).toBeVisible()
  await expect(page.getByText(/\$0\.49/).first()).toBeVisible()
  await expect(page.getByText(/1 × user seat/i)).toHaveCount(0)
  await expect(page.getByRole('tab', { name: /billing/i })).toHaveCount(0)
  await page.getByRole('button', { name: /generate invoice/i }).click()
  await expect(page.getByText(/add a user or an alias/i)).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('team@acme.test').first()).toBeVisible()
  await expect(page.getByText('sales@acme.test').first()).toBeVisible()
})
