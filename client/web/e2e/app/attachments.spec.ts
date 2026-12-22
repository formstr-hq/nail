import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getPublicKey } from 'nostr-tools/pure'
import { hexToBytes } from 'nostr-tools/utils'
import { createAccount, completeOnboarding } from './helpers'

const BLOSSOM_ORIGIN = 'https://blossom.formstr.app'
const BRIDGE_PK = getPublicKey(hexToBytes('11'.repeat(32)))
const ALIAS_SENDER = 'alice@mailstr.app'
const ALIAS_RECIPIENT = 'bob@mailstr.app'
const RECORD_MEDIA = process.env.RECORD_MEDIA === '1'
const MEDIA_DIR = process.env.MEDIA_DIR ?? '/tmp/opencode/pr-media'

/**
 * A hermetic in-test Blossom server. The app's real drive-sdk encrypts,
 * signs BUD-02 upload auth, uploads over XHR/fetch, then the recipient's real
 * reader fetches and decrypts it — only the HTTP server is replaced.
 */
function mockBlossom(context: BrowserContext, store: Map<string, Buffer>) {
  return context.route(`${BLOSSOM_ORIGIN}/**`, async (route) => {
    const request = route.request()
    const method = request.method()
    const url = new URL(request.url())
    const cors: Record<string, string> = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, PUT, OPTIONS',
      'access-control-allow-headers':
        'authorization, content-type, x-sha-256, x-content-length, x-content-type',
      'access-control-expose-headers': '*',
    }

    if (method === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors })
      return
    }

    if (url.pathname === '/upload' && method === 'HEAD') {
      await route.fulfill({ status: 200, headers: cors })
      return
    }

    if (url.pathname === '/upload' && method === 'PUT') {
      const bytes = request.postDataBuffer() ?? Buffer.alloc(0)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      store.set(sha256, bytes)
      await route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'application/json' },
        body: JSON.stringify({
          url: `${BLOSSOM_ORIGIN}/${sha256}`,
          sha256,
          size: bytes.length,
          type: 'application/octet-stream',
          uploaded: Math.floor(Date.now() / 1000),
        }),
      })
      return
    }

    if (method === 'GET' && url.pathname !== '/upload') {
      const hash = url.pathname.replace(/^\/+/, '').split('.')[0]
      const bytes = store.get(hash)
      if (!bytes) {
        await route.fulfill({ status: 404, headers: cors })
        return
      }
      await route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'application/octet-stream' },
        body: bytes,
      })
      return
    }

    await route.fulfill({ status: 404, headers: cors })
  })
}

async function stubNip05AndOwned(
  context: BrowserContext,
  owned: string,
  lookup: (name: string) => string | undefined,
) {
  await context.route('**/.well-known/nostr.json*', async (route) => {
    const url = new URL(route.request().url())
    const name = url.searchParams.get('name') ?? ''
    const pubkey = lookup(name)
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ names: pubkey ? { [name]: pubkey } : {} }),
    })
  })
  await context.route('**/get-nip05*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([owned]),
    })
  })
}

async function readActivePubkey(page: Page): Promise<string> {
  const pubkey = await page.evaluate(() => {
    const prefix = '@formstr/signer:'
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(prefix) && key.endsWith('active-pubkey')) {
        return localStorage.getItem(key)
      }
    }
    return null
  })
  expect(pubkey).toBeTruthy()
  return pubkey!
}

async function shot(page: Page, name: string) {
  if (!RECORD_MEDIA) return
  fs.mkdirSync(MEDIA_DIR, { recursive: true })
  await page.screenshot({ path: path.join(MEDIA_DIR, `${name}.png`), fullPage: true })
}

async function pause(page: Page, ms: number) {
  if (RECORD_MEDIA) await page.waitForTimeout(ms)
}

test.describe('server choices and attachments', () => {
  test('attachment settings explain the choice and warn before disabling the default', async ({
    page,
  }) => {
    await page.route('**/get-nip05*', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    )
    await page.goto('/mails')
    await createAccount(page)
    await completeOnboarding(page)

    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })

    await dialog.getByRole('button', { name: 'Mail server' }).click()
    await expect(dialog.getByText(/which server should store your mails/i)).toBeVisible()
    await expect(dialog.getByRole('checkbox', { name: /default mail server/i })).toBeVisible()
    await shot(page, '02-mail-server-settings')

    await dialog.getByRole('button', { name: 'Attachment server' }).click()
    await expect(dialog.getByText(/which server should store your attachments/i)).toBeVisible()
    const toggle = dialog.getByRole('checkbox', {
      name: /default attachment server/i,
    })
    await expect(toggle).toBeChecked()

    await toggle.uncheck()
    await expect(dialog.getByRole('alert')).toContainText(/reliability warning/i)
    await expect(dialog.getByRole('button', { name: /save changes/i })).toBeDisabled()
    await shot(page, '03-attachment-server-warning')

    const input = dialog.getByLabel(/add another attachment server/i)
    await input.fill('https://blossom.example')
    await input.press('Enter')
    await expect(dialog.getByText('https://blossom.example')).toBeVisible()
    await expect(dialog.getByRole('button', { name: /save changes/i })).toBeEnabled()
    await shot(page, '04-attachment-server-custom')
  })

  test('sender attaches a file and recipient downloads the decrypted original', async ({
    browser,
  }) => {
    const blossomStore = new Map<string, Buffer>()
    const videoDir = path.join(MEDIA_DIR, 'videos')
    if (RECORD_MEDIA) fs.mkdirSync(videoDir, { recursive: true })

    const contextOptions = (video: boolean) => ({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      ...(video ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } } : {}),
    })
    const senderContext = await browser.newContext(contextOptions(RECORD_MEDIA))
    const recipientContext = await browser.newContext(contextOptions(RECORD_MEDIA))

    const senderPage = await senderContext.newPage()
    const recipientPage = await recipientContext.newPage()
    const pubkeys: { sender?: string; recipient?: string } = {}

    const lookup = (name: string) => {
      if (name === '_smtp') return BRIDGE_PK
      if (name === 'alice' && pubkeys.sender) return pubkeys.sender
      if (name === 'bob' && pubkeys.recipient) return pubkeys.recipient
      return undefined
    }
    await mockBlossom(senderContext, blossomStore)
    await mockBlossom(recipientContext, blossomStore)
    await stubNip05AndOwned(senderContext, ALIAS_SENDER, lookup)
    await stubNip05AndOwned(recipientContext, ALIAS_RECIPIENT, lookup)

    try {
      await senderPage.goto('/mails')
      await recipientPage.goto('/mails')
      await createAccount(senderPage, 'sender-pass')
      await createAccount(recipientPage, 'recipient-pass')

      await expect(
        senderPage.getByRole('heading', { name: /which server should store your mails/i }),
      ).toBeVisible()
      await pause(senderPage, 1600)
      await shot(senderPage, '01-onboarding-server-choices')
      await pause(senderPage, 1200)
      await completeOnboarding(senderPage)
      await completeOnboarding(recipientPage)

      pubkeys.sender = await readActivePubkey(senderPage)
      pubkeys.recipient = await readActivePubkey(recipientPage)

      // Sender composes and attaches a real file.
      await senderPage.getByRole('button', { name: /^write$/i }).click()
      await senderPage
        .getByPlaceholder('npub, name@domain, or an email address')
        .fill(ALIAS_RECIPIENT)
      await senderPage.getByPlaceholder('What is this about?').fill('Quarterly report')
      await senderPage
        .getByPlaceholder('Write your message')
        .fill('Hi Bob,\n\nPlease find the quarterly report attached.\n\nAlice')
      const original = Buffer.from(
        'Quarterly report\n================\nRevenue is up 18% this quarter.\n',
        'utf8',
      )
      await senderPage.locator('input[type="file"]').setInputFiles({
        name: 'quarterly-report.txt',
        mimeType: 'text/plain',
        buffer: original,
      })
      await expect(senderPage.getByText('quarterly-report.txt')).toBeVisible()
      await pause(senderPage, 1800)
      await shot(senderPage, '05-composer-with-attachment')

      await senderPage.getByRole('button', { name: /^send$/i }).click()
      await expect.poll(() => blossomStore.size, { timeout: 20_000 }).toBeGreaterThan(0)
      await expect(senderPage.getByText('Quarterly report').first()).toBeVisible()
      await pause(senderPage, 1400)

      // Recipient sees the message arrive live, opens it, and downloads the file.
      await pause(recipientPage, 1800)
      await recipientPage.getByText('Quarterly report').first().click()
      await expect(recipientPage.getByRole('heading', { name: 'Quarterly report' })).toBeVisible()
      await expect(recipientPage.getByText('quarterly-report.txt')).toBeVisible()
      await pause(recipientPage, 2200)
      await shot(recipientPage, '06-recipient-message-with-attachment')

      const downloadPromise = recipientPage.waitForEvent('download')
      await recipientPage.getByRole('button', { name: /^download$/i }).click()
      const download = await downloadPromise
      expect(download.suggestedFilename()).toBe('quarterly-report.txt')
      const downloadedPath = await download.path()
      expect(downloadedPath).toBeTruthy()
      const downloaded = fs.readFileSync(downloadedPath!)
      expect(downloaded.equals(original)).toBe(true)
      await pause(recipientPage, 2200)
      await shot(recipientPage, '07-recipient-after-download')
    } finally {
      await senderContext.close()
      await recipientContext.close()
      if (RECORD_MEDIA) {
        await senderPage.video()?.saveAs(path.join(MEDIA_DIR, 'sender.webm'))
        await recipientPage.video()?.saveAs(path.join(MEDIA_DIR, 'recipient.webm'))
      }
    }
  })
})
