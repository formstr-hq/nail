import {
  test,
  expect,
  chromium,
  webkit,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Event } from 'nostr-tools'
import * as nip44 from 'nostr-tools/nip44'
import { getPublicKey } from 'nostr-tools/pure'
import { hexToBytes } from 'nostr-tools/utils'
import PostalMime from 'postal-mime'
import { createAccount, completeOnboarding } from './helpers'

const BLOSSOM_ORIGIN = 'https://blossom.formstr.app'
const BRIDGE_SK = hexToBytes('11'.repeat(32))
const BRIDGE_PK = getPublicKey(BRIDGE_SK)
const RELAY_URL = 'ws://localhost:4699'
const ALIAS_SENDER = 'alice@mailstr.app'
const ALIAS_RECIPIENT = 'bob@mailstr.app'
const RECORD_MEDIA = process.env.RECORD_MEDIA === '1'
const MEDIA_DIR = process.env.MEDIA_DIR ?? '/tmp/opencode/pr-media'

interface BlossomState {
  files: Map<string, Buffer>
  uploads: Array<{
    hash: string
    bytes: Buffer
    authorization: string | null
    contentType: string | null
  }>
  downloads: Array<{ hash: string; authorization: string | null }>
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A hermetic in-test Blossom server. The app's real drive-sdk encrypts,
 * signs BUD-02 upload auth, uploads over XHR/fetch, then the recipient's real
 * reader fetches and decrypts it — only the HTTP server is replaced.
 */
function mockBlossom(
  context: BrowserContext,
  state: BlossomState,
  delays: { uploadMs?: number; downloadMs?: number } = {},
) {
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
      state.files.set(sha256, bytes)
      state.uploads.push({
        hash: sha256,
        bytes,
        authorization: request.headers()['authorization'] ?? null,
        contentType: request.headers()['content-type'] ?? null,
      })
      if (delays.uploadMs) await sleep(delays.uploadMs)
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
      state.downloads.push({
        hash,
        authorization: request.headers()['authorization'] ?? null,
      })
      const bytes = state.files.get(hash)
      if (!bytes) {
        await route.fulfill({ status: 404, headers: cors })
        return
      }
      if (delays.downloadMs) await sleep(delays.downloadMs)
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

/** The mail this sender addressed to the bridge, opened as the bridge would. */
async function readBridgeMail(senderPubkey: string): Promise<{ content: string; tags: string[][] } | null> {
  const wraps = await new Promise<Event[]>((resolve, reject) => {
    const events: Event[] = []
    const ws = new WebSocket(RELAY_URL)
    ws.onopen = () => ws.send(JSON.stringify(['REQ', 'bridge', { kinds: [1059], '#p': [BRIDGE_PK] }]))
    ws.onerror = () => reject(new Error('mock relay unreachable'))
    ws.onmessage = (message) => {
      const [type, , event] = JSON.parse(String(message.data))
      if (type === 'EVENT') events.push(event)
      if (type === 'EOSE') {
        ws.close()
        resolve(events)
      }
    }
  })
  const open = (event: { pubkey: string; content: string }) =>
    JSON.parse(nip44.decrypt(event.content, nip44.getConversationKey(BRIDGE_SK, event.pubkey)))
  for (const wrap of wraps) {
    const seal = open(wrap)
    if (seal.pubkey === senderPubkey) return open(seal)
  }
  return null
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

  test('deselecting the default mail server warns and blocks saving until replaced', async () => {
    const videoDir = path.join(MEDIA_DIR, 'videos')
    if (RECORD_MEDIA) fs.mkdirSync(videoDir, { recursive: true })
    const browser = await chromium.launch()
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      ...(RECORD_MEDIA ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } } : {}),
    })
    const page = await context.newPage()
    await page.route('**/get-nip05*', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    )

    try {
      await page.goto('/mails')
      await createAccount(page)
      await completeOnboarding(page)

      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Settings' })
      await dialog.getByRole('button', { name: 'Mail server' }).click()
      await expect(dialog.getByText(/which server should store your mails/i)).toBeVisible()
      const toggle = dialog.getByRole('checkbox', { name: /default mail server/i })
      await expect(toggle).toBeChecked()
      const save = dialog.getByRole('button', { name: /save changes/i })

      await pause(page, 1000)
      await toggle.uncheck()
      await expect(dialog.getByRole('alert')).toContainText(/reliability warning/i)
      await expect(dialog.getByRole('alert')).toContainText(/messages could become unavailable/i)
      await expect(save).toBeDisabled()
      await pause(page, 1600)
      await shot(page, '10-mail-server-warning')

      const input = dialog.getByLabel(/add another mail server/i)
      await input.fill('wss://relay.example')
      await input.press('Enter')
      await expect(dialog.getByText('wss://relay.example')).toBeVisible()
      await expect(save).toBeEnabled()
      await pause(page, 1600)
      await shot(page, '11-mail-server-replacement')
      await pause(page, 1000)
    } finally {
      await context.close()
      if (RECORD_MEDIA) {
        await page.video()?.saveAs(path.join(MEDIA_DIR, 'relay-warning.webm'))
      }
      await browser.close()
    }
  })

  test('sender attaches a file and a separate recipient client downloads the decrypted original', async () => {
    const blossom: BlossomState = { files: new Map(), uploads: [], downloads: [] }
    const videoDir = path.join(MEDIA_DIR, 'videos')
    if (RECORD_MEDIA) fs.mkdirSync(videoDir, { recursive: true })

    // Two independent browser processes: sender = Chromium, recipient = WebKit.
    const senderBrowser = await chromium.launch()
    const recipientBrowser = await webkit.launch()
    const contextOptions = (video: boolean) => ({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      ...(video ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } } : {}),
    })
    const senderContext = await senderBrowser.newContext(contextOptions(RECORD_MEDIA))
    const recipientContext = await recipientBrowser.newContext(contextOptions(RECORD_MEDIA))

    const senderPage = await senderContext.newPage()
    const recipientPage = await recipientContext.newPage()
    const pubkeys: { sender?: string; recipient?: string } = {}

    const lookup = (name: string) => {
      if (name === '_smtp') return BRIDGE_PK
      if (name === 'alice' && pubkeys.sender) return pubkeys.sender
      if (name === 'bob' && pubkeys.recipient) return pubkeys.recipient
      return undefined
    }
    const mockDelays = RECORD_MEDIA ? { uploadMs: 2800, downloadMs: 1800 } : {}
    await mockBlossom(senderContext, blossom, mockDelays)
    await mockBlossom(recipientContext, blossom, mockDelays)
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
      if (RECORD_MEDIA) {
        await expect(senderPage.getByRole('status')).toContainText(
          /uploading quarterly-report\.txt/i,
          { timeout: 5000 },
        )
        await pause(senderPage, 900)
        await shot(senderPage, '08-uploading-attachment')
      }
      await expect.poll(() => blossom.uploads.length, { timeout: 20_000 }).toBeGreaterThan(0)
      await expect(senderPage.getByText('Quarterly report').first()).toBeVisible()
      await pause(senderPage, 1400)

      // Prove the upload was a signed BUD-02 upload of ciphertext, not plaintext.
      expect(blossom.uploads[0].authorization).toMatch(/^Nostr /)
      expect(blossom.uploads[0].contentType).toBe('application/octet-stream')
      expect(blossom.uploads[0].bytes.equals(original)).toBe(false)

      // Recipient sees the message arrive live in a separate browser, opens it,
      // and downloads the decrypted file.
      await pause(recipientPage, 1800)
      await recipientPage.getByText('Quarterly report').first().click()
      await expect(recipientPage.getByRole('heading', { name: 'Quarterly report' })).toBeVisible()
      await expect(recipientPage.getByText('quarterly-report.txt')).toBeVisible()
      await pause(recipientPage, 2200)
      await shot(recipientPage, '06-recipient-message-with-attachment')

      const downloadPromise = recipientPage.waitForEvent('download')
      await recipientPage.getByRole('button', { name: /^download$/i }).click()
      if (RECORD_MEDIA) {
        await expect(
          recipientPage.getByRole('button', { name: /downloading/i }),
        ).toBeVisible({ timeout: 5000 })
        await pause(recipientPage, 700)
        await shot(recipientPage, '09-recipient-downloading')
      }
      const download = await downloadPromise
      expect(download.suggestedFilename()).toBe('quarterly-report.txt')
      const downloadedPath = await download.path()
      expect(downloadedPath).toBeTruthy()
      const downloaded = fs.readFileSync(downloadedPath!)
      expect(downloaded.equals(original)).toBe(true)
      expect(blossom.downloads.length).toBeGreaterThan(0)
      await pause(recipientPage, 2200)
      await shot(recipientPage, '07-recipient-after-download')
    } finally {
      await senderContext.close()
      await recipientContext.close()
      if (RECORD_MEDIA) {
        await senderPage.video()?.saveAs(path.join(MEDIA_DIR, 'sender.webm'))
        await recipientPage.video()?.saveAs(path.join(MEDIA_DIR, 'recipient.webm'))
      }
      await senderBrowser.close()
      await recipientBrowser.close()
    }
  })

  test('an external recipient gets an email with a working download link', async () => {
    // Recording opens the link in the real Formstr Drive; CI stays hermetic.
    test.setTimeout(RECORD_MEDIA ? 120_000 : 45_000)
    const blossom: BlossomState = { files: new Map(), uploads: [], downloads: [] }
    const videoDir = path.join(MEDIA_DIR, 'videos')
    if (RECORD_MEDIA) fs.mkdirSync(videoDir, { recursive: true })
    const browser = await chromium.launch()
    const newContext = (options: BrowserContextOptions = {}) =>
      browser.newContext({
        viewport: { width: 1280, height: 800 },
        acceptDownloads: true,
        ...options,
        ...(RECORD_MEDIA
          ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } } }
          : {}),
      })
    const senderContext = await newContext()
    const page = await senderContext.newPage()
    let sender: string | undefined
    await mockBlossom(senderContext, blossom, RECORD_MEDIA ? { uploadMs: 2500 } : {})
    await stubNip05AndOwned(senderContext, ALIAS_SENDER, (name) =>
      name === '_smtp' ? BRIDGE_PK : name === 'alice' ? sender : undefined,
    )

    try {
      await page.goto('/mails')
      await createAccount(page)
      await completeOnboarding(page)
      sender = await readActivePubkey(page)

      await page.getByRole('button', { name: /^write$/i }).click()
      await page
        .getByPlaceholder('npub, name@domain, or an email address')
        .fill('bob@example.com')
      await page.getByPlaceholder('What is this about?').fill('Quarterly report')
      await page
        .getByPlaceholder('Write your message')
        .fill('Hi Bob,\n\nPlease find the quarterly report attached.\n\nAlice')
      const original = Buffer.from('Quarterly report\nRevenue is up 18% this quarter.\n', 'utf8')
      await page.locator('input[type="file"]').setInputFiles({
        name: 'quarterly-report.txt',
        mimeType: 'text/plain',
        buffer: original,
      })
      await expect(page.getByText('quarterly-report.txt')).toBeVisible()
      await pause(page, 1500)
      await page.getByRole('button', { name: /^send$/i }).click()
      if (RECORD_MEDIA) {
        await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()
        await pause(page, 800)
        await shot(page, '12-upload-with-cancel')
      }

      await expect.poll(() => readBridgeMail(sender!), { timeout: 20_000 }).not.toBeNull()
      const rumor = (await readBridgeMail(sender))!
      await pause(page, 1500)

      // The bridge gets a small, finished email: links, no file and no file keys.
      expect(rumor.content.length).toBeLessThan(10_000)
      expect(rumor.tags.some((tag) => tag[0] === 'imeta')).toBe(false)
      const mail = await new PostalMime().parse(Buffer.from(rumor.content, 'latin1'))
      expect(mail.attachments).toEqual([])
      expect(mail.text).toContain('https://drive.formstr.app/#shared=')

      const inboxContext = await newContext({ serviceWorkers: 'block' })
      const inbox = await inboxContext.newPage()
      try {
        await mockBlossom(inboxContext, blossom)
        if (RECORD_MEDIA) {
          // The link names the mock relay on localhost, which browsers block
          // for public sites like Drive unless the user allows it.
          await inboxContext.grantPermissions(['local-network-access'], {
            origin: 'https://drive.formstr.app',
          })
          // With no save dialog and no service worker (blocked above), Drive
          // uses an ordinary browser download, which Playwright can check.
          await inboxContext.addInitScript(() => {
            Reflect.deleteProperty(window, 'showSaveFilePicker')
          })
        }
        if (!RECORD_MEDIA) {
          await inboxContext.route('https://drive.formstr.app/**', (route) =>
            route.fulfill({ status: 200, contentType: 'text/html', body: 'drive' }),
          )
        }
        await inboxContext.route('https://mailstr.app/email-logo.png', (route) =>
          route.fulfill({ path: 'public/email-logo.png' }),
        )
        await inboxContext.route('https://inbox.example/**', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body:
              '<body style="font-family:sans-serif;max-width:760px;margin:32px auto">' +
              '<p style="color:#666">External mail client (test stand-in)</p>' +
              `<h2>${mail.subject}</h2><p>From: ${ALIAS_SENDER}</p><hr>${mail.html}`,
          }),
        )
        await inbox.goto('https://inbox.example/')
        await expect(inbox.getByText('Encrypted attachments')).toBeVisible()
        await expect
          .poll(() => inbox.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
          .toBeGreaterThan(0)
        await pause(inbox, 2500)
        await shot(inbox, '13-external-email')
        await inbox.getByRole('link', { name: 'quarterly-report.txt' }).click()
        await expect(inbox).toHaveURL(/^https:\/\/drive\.formstr\.app\/#shared=naddr1/)

        if (RECORD_MEDIA) {
          await expect(inbox.getByText('quarterly-report.txt').first()).toBeVisible({ timeout: 30_000 })
          await pause(inbox, 2000)
          await shot(inbox, '14-external-drive')
          const downloading = inbox.waitForEvent('download', { timeout: 20_000 })
          await inbox.getByRole('button', { name: /download/i }).first().click()
          const file = await (await downloading).path()
          expect(fs.readFileSync(file).equals(original)).toBe(true)
          await pause(inbox, 1200)
          await inbox.getByRole('button', { name: /preview/i }).first().click()
          await pause(inbox, 2500)
          await shot(inbox, '15-external-preview')
        }
      } catch (error) {
        await shot(inbox, '99-external-failure')
        throw error
      } finally {
        await inboxContext.close()
        if (RECORD_MEDIA) await inbox.video()?.saveAs(path.join(MEDIA_DIR, 'external-inbox.webm'))
      }
    } finally {
      await senderContext.close()
      if (RECORD_MEDIA) await page.video()?.saveAs(path.join(MEDIA_DIR, 'external-sender.webm'))
      await browser.close()
    }
  })
})
