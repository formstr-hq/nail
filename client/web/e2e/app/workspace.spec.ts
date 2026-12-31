import { test, expect } from '@playwright/test'
import { createAccount, completeOnboarding, stubCardOff } from './helpers'

const BRIDGE_PK = 'a'.repeat(64)
const PAYMENT_HASH = 'f'.repeat(64)

/**
 * The Workspace (custom domain) flow: add a domain, publish its DNS, verify,
 * then assign users/aliases in the cart and buy seats and aliases together.
 *
 * All backend calls are stubbed — the client's NIP-98 signing is real (fresh
 * key), the server's answers are scripted.
 */

const DNS = {
  verify: { name: '_mailstr-verify.acme.com', type: 'TXT', value: 'token-123' },
  mx: { name: 'acme.com', type: 'MX', value: 'mails.stg.mailstr.app', priority: 10 },
  spf: { name: 'acme.com', type: 'TXT', value: 'v=spf1 mx ~all' },
  dkim: { name: 'dkim._domainkey.acme.com', type: 'TXT', value: 'v=DKIM1; k=rsa; p=PENDING' },
  dmarc: {
    name: '_dmarc.acme.com',
    type: 'TXT',
    value: 'v=DMARC1; p=reject; rua=mailto:postmaster@acme.com',
  },
}
const DKIM_LIVE = 'v=DKIM1; k=rsa; p=LIVEKEY'

async function stubApp(page: import('@playwright/test').Page) {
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
  const deleted = new Set<string>()
  const entitlements = {
    member_seats: { total: 0, used: 1, available: 0 },
    aliases: { total: 0, used: 0, available: 0 },
  }
  const domains = () =>
    [
      {
        id: 1,
        domain: 'acme.com',
        owner_pubkey: BRIDGE_PK,
        status: verified ? 'active' : 'pending',
        verified_at: verified ? '2026-01-01T00:00:00Z' : null,
        seats_total: entitlements.member_seats.total,
        seats_used: entitlements.member_seats.used,
        member_seats: entitlements.member_seats,
        aliases: entitlements.aliases,
        first_purchase: true,
        seat_pool: { ...entitlements.member_seats, domain_used: entitlements.aliases.used },
      },
      {
        id: 2,
        domain: 'typo.example',
        owner_pubkey: BRIDGE_PK,
        status: 'pending',
        verified_at: null,
        seats_total: 0,
        seats_used: 0,
        member_seats: { total: 0, used: 0, available: 0 },
        aliases: { total: 0, used: 0, available: 0 },
      },
    ].filter((d) => !deleted.has(d.domain))

  await page.route('**/api/domains/mine', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ domains: domains() }),
    }),
  )
  await page.route('**/api/domains/typo.example', (route) => {
    if (route.request().method() === 'DELETE') {
      deleted.add('typo.example')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ deleted: 'typo.example' }),
      })
    }
    return route.fallback()
  })
  await page.route('**/api/domains/acme.com/dns', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: verified ? 'active' : 'pending',
        verified_at: verified ? '2026-01-01T00:00:00Z' : null,
        dns: verified ? { ...DNS, dkim: { ...DNS.dkim, value: DKIM_LIVE } } : DNS,
      }),
    }),
  )
  await page.route('**/api/domains/acme.com/verify', (route) => {
    verified = true
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'verified', onboarding: { dkim: 'created' } }),
    })
  })
  await page.route('**/api/domains/acme.com/rotate-token', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ dns: DNS }) }),
  )
  await page.route('**/api/domains/acme.com/members', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        members: [
          {
            id: 1,
            domain_id: 1,
            pubkey: 'c'.repeat(64),
            role: 'owner',
            status: 'active',
            nip05_id: null,
            addresses: [],
          },
        ],
        seats: {
          ...entitlements.member_seats,
          domain_used: entitlements.aliases.used,
          member_seats: entitlements.member_seats,
          aliases: entitlements.aliases,
          first_purchase: true,
        },
      }),
    }),
  )
  await stubCardOff(page)
  await page.route('**/api/workspace/seat-price', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ pricePerSeatSats: 20, seatPriceUsd: 99, minSeats: 1, maxSeats: 1000 }),
    }),
  )
  await page.route('**/api/workspace/pricing', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        seat: { priceSats: 50, priceUsdCents: 99, maxQuantity: 1000 },
        alias: { priceSats: 20, priceUsdCents: 49, maxQuantity: 1000 },
      }),
    }),
  )
  await page.route('**/api/workspace/generate-invoice', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        invoice: 'lnbc1e2e',
        paymentHash: PAYMENT_HASH,
        amount: 120,
        seats: 2,
        aliases: 1,
      }),
    }),
  )
  await page.route('**/dns-query**', (route) => {
    const url = new URL(route.request().url())
    const name = url.searchParams.get('name') ?? ''
    const type = url.searchParams.get('type') ?? ''
    const answers: string[] = []
    if (name === 'acme.com' && type === 'MX') answers.push('10 mails.stg.mailstr.app.')
    if (name === 'acme.com' && type === 'TXT') answers.push('"v=spf1 mx ~all"')
    if (name === 'dkim._domainkey.acme.com' && type === 'TXT') {
      answers.push(`"${verified ? DKIM_LIVE : DNS.dkim.value}"`)
    }
    if (name === '_dmarc.acme.com' && type === 'TXT') answers.push(`"${DNS.dmarc.value}"`)
    return route.fulfill({
      status: 200,
      contentType: 'application/dns-json',
      body: JSON.stringify({
        Status: 0,
        Answer: answers.map((data) => ({ name, type: type === 'MX' ? 15 : 16, data })),
      }),
    })
  })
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
          const raw = String(url)
          if (raw.includes(hash)) {
            setTimeout(() => {
              this.onopen?.(new Event('open'))
              this.onmessage?.(
                new MessageEvent('message', { data: JSON.stringify({ status: 'paid' }) }),
              )
            }, 50)
          } else {
            const real = new RealSocket(raw)
            for (const key of ['onopen', 'onmessage', 'onerror', 'onclose'] as const) {
              const forward = (v: unknown) => {
                // @ts-expect-error assignment via index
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

test('workspace setup: add → DNS → verify → cart → pay', async ({ page }) => {
  await stubApp(page)
  await page.goto('/mails')
  await createAccount(page)
  await completeOnboarding(page)

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Workspace' }).click()
  await settings.getByRole('button', { name: /open workspace setup/i }).click()
  await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible()
  await expect(page).toHaveURL(/\/mails\/workspace$/)

  await expect(page.getByLabel('Domain name')).toBeVisible()
  await expect(page.getByRole('button', { name: 'acme.com', exact: true })).toBeVisible()
  await expect(page.getByText(/pending verification/i).first()).toBeVisible()
  await expect(page.getByText('token-123')).toBeVisible()
  await expect(page.getByText(/v=DKIM1/)).toHaveCount(0)

  await page.getByRole('button', { name: /verify domain/i }).click()
  await expect(page.getByText(/v=DKIM1; k=rsa; p=LIVEKEY/)).toBeVisible()
  await expect(page.getByText(/mails\.stg\.mailstr\.app/)).toBeVisible()
  await expect(page.getByText(/v=DMARC1; p=reject/)).toBeVisible()
  await expect(page.getByRole('list', { name: /setup progress/i })).toBeVisible()

  await page.getByRole('button', { name: /check my dns/i }).click()
  await expect(page.getByText(/all the mail records below look correct/i)).toBeVisible()
  await page.getByRole('button', { name: /continue to participants/i }).click()
  await expect(page.getByRole('tab', { name: /participants/i })).toHaveAttribute(
    'aria-selected',
    'true',
  )

  // Participants shows the read-only mapping; management opens in a modal.
  await page.getByRole('button', { name: /manage users and addresses/i }).click()
  const dialog = page.getByRole('dialog', { name: /manage users and addresses/i })
  await expect(dialog).toBeVisible()
  // The form controls must not overflow the modal horizontally.
  await expect
    .poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    .toBe(true)

  // Add an alias to the owner: the cart shows the price breakup on the side.
  await page.getByPlaceholder('alias').fill('contact')
  await page.getByRole('checkbox', { name: /cccccccc/i }).check()
  await page.getByRole('button', { name: /add to cart/i }).nth(1).click()
  await expect(page.getByText(/1 × alias/i)).toBeVisible()
  // 1 owner seat + 1 alias = $0.99 + $0.49 = $1.48
  await expect(page.getByText('$1.48').first()).toBeVisible()

  // The invoice includes the owner's first user seat and the alias.
  await expect(page.getByText(/first purchase includes your own user seat/i)).toBeVisible()
  await page.getByRole('button', { name: /generate invoice/i }).click()
  // The mocked payment settles right away; the cart clears after payment.
  await expect(page.getByRole('button', { name: /generate invoice/i })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: /billing/i })).toHaveCount(0)
  await page.getByRole('button', { name: 'Close' }).click()

  await page.getByRole('button', { name: 'Delete typo.example' }).click()
  await expect(page.getByRole('status')).toContainText(/typo\.example removed/i)
  await expect(page.getByRole('button', { name: 'Delete typo.example' })).toHaveCount(0)

  await page.getByRole('button', { name: /back to mail/i }).click()
  await expect(page).toHaveURL(/\/mails$/)
})

test('workspace cart works on a mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await stubApp(page)
  await page.goto('/mails')
  await createAccount(page)
  await completeOnboarding(page)

  await page.getByRole('button', { name: 'Open folders' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings' })
  await settings.getByRole('button', { name: 'Workspace' }).click()
  await settings.getByRole('button', { name: /open workspace setup/i }).click()

  await page.getByRole('button', { name: /verify domain/i }).click()
  await page.getByRole('button', { name: /check my dns/i }).click()
  await page.getByRole('button', { name: /continue to participants/i }).click()
  await page.getByRole('button', { name: /manage users and addresses/i }).click()
  const dialog = page.getByRole('dialog', { name: /manage users and addresses/i })
  await expect(dialog).toBeVisible()
  await expect
    .poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    .toBe(true)

  await page.getByPlaceholder('alias').fill('contact')
  await page.getByRole('checkbox', { name: /cccccccc/i }).check()
  await page.getByRole('button', { name: /add to cart/i }).nth(1).click()
  await expect(page.getByText(/1 × alias/i)).toBeVisible()
  await expect(page.getByText('$1.48').first()).toBeVisible()
  await expect(page.getByRole('button', { name: /generate invoice/i })).toBeVisible()
})
