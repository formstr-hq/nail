import { test, expect } from '@playwright/test'
import { createAccount, completeOnboarding } from './helpers'

test('create account reaches the app and shows server onboarding, which can be completed', async ({
  page,
}) => {
  await page.goto('/mails')

  // Full create → passphrase → backup → login flow (no dead-end).
  await createAccount(page)

  // A fresh account (known-new) must see the one-time server screen asking for
  // both mail and attachment storage — and because it has no lists, the
  // one-click "Confirm servers" with no Skip.
  await expect(
    page.getByRole('heading', { name: /which server should store your mails/i }),
  ).toBeVisible()
  await expect(
    page.getByRole('heading', { name: /which server should store your attachments/i }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: /skip for now/i })).toHaveCount(0)

  // Confirming publishes the recommended set and drops us into the mailbox.
  await completeOnboarding(page)
  await expect(page.getByRole('button', { name: /^write$/i })).toBeVisible()
  await expect(page.getByText(/signed in as/i)).toBeVisible()
})
