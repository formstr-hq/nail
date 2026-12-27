import { test, expect } from '@playwright/test'
import { createAccount, completeOnboarding } from './helpers'

test('the sidebar mail-server status opens Settings on the Mail server pane', async ({ page }) => {
  await page.goto('/mails')
  await createAccount(page)
  await completeOnboarding(page)

  // The status line in the sidebar footer is a button into mail-server settings.
  await page.getByRole('button', { name: /mail server settings/i }).click()

  const dialog = page.getByRole('dialog', { name: 'Settings' })
  await expect(dialog).toBeVisible()
  // Landed on the Mail server pane, not the default Addresses pane.
  await expect(dialog.getByText(/which server should store your mails/i)).toBeVisible()
})
