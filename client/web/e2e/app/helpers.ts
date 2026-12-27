import { type Page, expect } from '@playwright/test'

/**
 * Create a brand-new ncryptsec account through the real @formstr/signer login
 * UI, ending on the app (past the "I've backed it up" acknowledgement). This is
 * the same path a first-time user takes, so it doubles as a guard that the
 * create → passphrase → backup → login flow never dead-ends.
 */
export async function createAccount(page: Page, passphrase = 'e2e-pass-phrase') {
  // Picker mode shows the method list first; the create card is a tab.
  await page.getByRole('button', { name: /create a new account/i }).click()

  const createPanel = page.locator('.nostr-signer__panel--create')
  await createPanel.locator('input[name="passphrase"]').fill(passphrase)
  await createPanel.getByRole('button', { name: /create account/i }).click()

  // The ncryptsec backup must be acknowledged before the app opens.
  const ack = page.locator('[data-action="created-ack"]')
  await expect(ack).toBeVisible()
  await ack.click()
}

/**
 * Complete the one-time server onboarding a fresh account always sees. A newly
 * created key is known to have no server lists, so it gets the one-click
 * "Confirm servers" (no Skip) — which publishes the recommended mail and
 * attachment servers to the local mock relay and dismisses the screen.
 */
export async function completeOnboarding(page: Page) {
  const confirm = page.getByRole('button', { name: /confirm servers/i })
  await expect(confirm).toBeVisible()
  await confirm.click()
  await expect(confirm).toBeHidden()
}

/**
 * Card payments off: the deployment reports Stripe disabled, so the first
 * panel offers Bitcoin only and the pay step goes straight to Lightning.
 * Tests that don't exercise the card flow stub this so they never depend on
 * the real API.
 */
export async function stubCardOff(page: Page) {
  await page.route('**/api/payments/config', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ stripe: { enabled: false, publishableKey: null }, lightning: { enabled: true } }),
    }),
  )
  await page.route('**/api/payments/currencies', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ base: 'usd', currencies: ['usd'] }),
    }),
  )
}
