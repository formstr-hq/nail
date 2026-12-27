/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { nip19 } from 'nostr-tools'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { keySigner, unwrapAndVerify } from '@protocol'
import type { Event } from 'nostr-tools'
import { parseRfc2822 } from './rfc2822'

const uploadMocks = vi.hoisted(() => ({
  uploadMailAttachments: vi.fn(),
  deleteUploadedBlobs: vi.fn(async () => {}),
}))
vi.mock('./attachmentUpload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./attachmentUpload')>()),
  ...uploadMocks,
}))
const relayMocks = vi.hoisted(() => ({ publish: vi.fn() }))
vi.mock('@/app/lib/nostr/localRelay', () => ({
  getLocalRelay: () => ({ publish: relayMocks.publish }),
  queryLocal: vi.fn(async () => []),
}))

import { buildWraps } from './send'
import { generateKeySet, decryptMessage, parsePgpMessage } from '@/app/lib/pgp/openpgp'
import { addToKeyring } from '@/app/lib/pgp/keyring'
import { htmlWithLinks } from './attachmentShare'
import { MAX_WRAP_EVENT_BYTES } from './wrapSize'
import { decodeShareLink, decryptWithKeys, deriveBlobKey } from '@formstr/drive-sdk'

const BRIDGE_SK = generateSecretKey()
const BRIDGE_PK = getPublicKey(BRIDGE_SK)
const ALICE_SK = generateSecretKey()
const ALICE_PK = getPublicKey(ALICE_SK)
const BOB_SK = generateSecretKey()
const BOB_PK = getPublicKey(BOB_SK)
const BOB_NPUB = nip19.npubEncode(BOB_PK)
const CTX = { localDomains: ['mailstr.app'], ownDomain: 'mailstr.app', bridgePubkey: BRIDGE_PK }

const IMETA = [
  'imeta',
  `url https://blossom.formstr.app/${'b'.repeat(64)}`,
  'filename report.pdf',
  'm application/pdf',
  'size 3',
  `x ${'b'.repeat(64)}`,
  `ox ${'d'.repeat(64)}`,
  `decryption-key ${'c'.repeat(64)}`,
]

const UPLOADED = {
  url: `https://blossom.formstr.app/${'b'.repeat(64)}`,
  filename: 'report.pdf',
  contentType: 'application/pdf',
  size: 3,
  blobHash: 'b'.repeat(64),
  unencryptedFileHash: 'd'.repeat(64),
  encryptionKey: 'c'.repeat(64),
  chunkSize: 65536,
  servers: ['https://blossom.formstr.app'],
}

beforeEach(() => {
  uploadMocks.deleteUploadedBlobs.mockClear()
  relayMocks.publish.mockReset()
  relayMocks.publish.mockResolvedValue([
    { relay: 'wss://relay.formstr.app', status: 'accepted', latencyMs: 1 },
  ])
  uploadMocks.uploadMailAttachments.mockReset()
  uploadMocks.uploadMailAttachments.mockResolvedValue([UPLOADED])
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Response(JSON.stringify({ names: { alice: ALICE_PK } }))),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('send with attachments', () => {
  const base = {
    from: { address: 'alice@mailstr.app' },
    senderPubkey: ALICE_PK,
    subject: 'files',
    body: 'see attached',
    ctx: CTX,
    signer: keySigner(ALICE_SK),
    attachments: [
      { filename: 'report.pdf', contentType: 'application/pdf', data: new Uint8Array([1, 2, 3]) },
    ],
    attachmentServers: ['https://blossom.formstr.app'],
  }

  const unwrap = async (wrap: Event, sk: Uint8Array) => {
    const result = await unwrapAndVerify(wrap, keySigner(sk))
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unwrap failed')
    return result.rumor
  }

  it('uploads to the chosen servers and puts imeta tags on the wraps', async () => {
    const { wraps, errors } = await buildWraps({
      ...base,
      to: [`${BOB_NPUB}@mailstr.app`],
    })
    expect(errors).toEqual([])
    expect(uploadMocks.uploadMailAttachments).toHaveBeenCalledWith(
      base.attachments,
      expect.objectContaining({ servers: base.attachmentServers, signer: base.signer }),
    )
    expect(relayMocks.publish).not.toHaveBeenCalled()
    const toBob = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BOB_PK))!
    expect((await unwrap(toBob, BOB_SK)).tags).toContainEqual(IMETA)
    const self = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === ALICE_PK))!
    expect((await unwrap(self, ALICE_SK)).tags).toContainEqual(IMETA)
  })

  it('gives external recipients links in the body and no attached file', async () => {
    const { wraps, errors } = await buildWraps({ ...base, to: ['b@example.org'] })
    expect(errors).toEqual([])
    expect(uploadMocks.uploadMailAttachments).toHaveBeenCalledTimes(1)

    const bridgeWrap = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BRIDGE_PK))!
    const rumor = await unwrap(bridgeWrap, BRIDGE_SK)
    expect(rumor.tags.some((t) => t[0] === 'imeta')).toBe(false)

    const parsed = await parseRfc2822(new TextEncoder().encode(rumor.content))
    expect(parsed.attachments).toEqual([])
    expect(parsed.text).toContain('report.pdf (3 B)')
    const url = /https:\/\/drive\.formstr\.app\/#shared=\S+/.exec(parsed.text!)![0]

    // The link's key opens the published share event, which points at the blob.
    const link = decodeShareLink(url)!
    const [event] = relayMocks.publish.mock.calls[0] as [Event]
    expect(event.pubkey).not.toBe(ALICE_PK)
    expect(decryptWithKeys(event.content, deriveBlobKey(link.k))).toMatchObject({
      name: 'report.pdf',
      servers: UPLOADED.servers,
      blobHash: UPLOADED.blobHash,
      encryptionKey: UPLOADED.encryptionKey,
    })

    // The Sent copy keeps the imeta tag and threads with the external copy.
    const self = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === ALICE_PK))!
    const selfRumor = await unwrap(self, ALICE_SK)
    expect(selfRumor.tags).toContainEqual(IMETA)
    const sent = await parseRfc2822(new TextEncoder().encode(selfRumor.content))
    expect(sent.messageId).toBe(parsed.messageId)
  })

  it('keeps the external wrap small no matter how big the file is', async () => {
    const { wraps } = await buildWraps({
      ...base,
      to: ['b@example.org'],
      attachments: [{ ...base.attachments[0], data: new Uint8Array(5 * 1024 * 1024) }],
    })
    for (const wrap of wraps) expect(JSON.stringify(wrap).length).toBeLessThan(20_000)
  })

  it('refuses before uploading when there is no bridge or the files are too big', async () => {
    const noBridge = await buildWraps({
      ...base,
      to: ['b@example.org'],
      ctx: { ...CTX, bridgePubkey: null } as never,
    })
    expect(noBridge.errors[0]).toMatch(/bridge/i)

    const tooBig = await buildWraps({
      ...base,
      to: ['b@example.org'],
      attachments: [{ ...base.attachments[0], data: { byteLength: 101 * 1024 * 1024 } as never }],
    })
    expect(tooBig.errors[0]).toMatch(/up to 100/i)
    expect(uploadMocks.uploadMailAttachments).not.toHaveBeenCalled()
  })

  it.each([
    ['a long text to an external address', 'b@example.org', 15_000, 1],
    ['many files to an external address', 'b@example.org', 20, 60],
    ['many files to a Mailstr address', `${BOB_NPUB}@mailstr.app`, 20, 200],
  ])('refuses %s before uploading, because relays would', async (_name, to, chars, files) => {
    const { wraps, errors } = await buildWraps({
      ...base,
      to: [to],
      body: 'x'.repeat(chars),
      attachments: Array.from({ length: files }, () => base.attachments[0]),
    })
    expect(wraps).toEqual([])
    expect(errors[0]).toMatch(/too long to send with its attachments/i)
    expect(uploadMocks.uploadMailAttachments).not.toHaveBeenCalled()
    expect(relayMocks.publish).not.toHaveBeenCalled()
  })

  it('sends a fairly long text with a file, under the relay size cap', async () => {
    const { wraps, errors } = await buildWraps({
      ...base,
      to: ['b@example.org'],
      body: 'x'.repeat(8_000),
    })
    expect(errors).toEqual([])
    for (const wrap of wraps) {
      expect(JSON.stringify(wrap).length).toBeLessThanOrEqual(MAX_WRAP_EVENT_BYTES)
    }
  })

  it('removes the uploaded files when the link cannot be published', async () => {
    relayMocks.publish.mockResolvedValue([
      { relay: 'wss://relay.formstr.app', status: 'rejected', message: 'blocked', latencyMs: 1 },
    ])
    await expect(buildWraps({ ...base, to: ['b@example.org'] })).rejects.toThrow(/blocked/)
    expect(uploadMocks.deleteUploadedBlobs).toHaveBeenCalledWith(
      ['b'.repeat(64)],
      expect.objectContaining({ servers: base.attachmentServers }),
    )
  })

  it('removes the uploaded files when the send is cancelled after the upload', async () => {
    const abort = new AbortController()
    uploadMocks.uploadMailAttachments.mockImplementation(async () => {
      abort.abort()
      return [UPLOADED]
    })
    await expect(
      buildWraps({ ...base, to: [`${BOB_NPUB}@mailstr.app`], signal: abort.signal }),
    ).rejects.toThrow()
    expect(uploadMocks.deleteUploadedBlobs).toHaveBeenCalledTimes(1)
  })

  it('sends external recipients clickable HTML alongside the plain text', async () => {
    const { wraps } = await buildWraps({
      ...base,
      body: 'Hi <Bob> & co,\n\nsee  https://example.org/?a=1&b=2',
      to: ['b@example.org'],
    })
    const bridgeWrap = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BRIDGE_PK))!
    const rumor = await unwrap(bridgeWrap, BRIDGE_SK)
    const parsed = await parseRfc2822(new TextEncoder().encode(rumor.content))
    const doc = new DOMParser().parseFromString(parsed.html!, 'text/html')
    const links = [...doc.querySelectorAll('a')]
    expect(doc.body.textContent).toContain('Hi <Bob> & co,')
    expect(links[0].getAttribute('href')).toBe('https://example.org/?a=1&b=2')
    expect(links[1].querySelector('b')!.textContent).toBe('report.pdf')
    expect(decodeShareLink(links[1].getAttribute('href')!)).not.toBeNull()
    expect(parsed.text).toContain(links[1].getAttribute('href')!)
  })

  it('adds the links inside a complete HTML document', () => {
    const html = htmlWithLinks('<html><body><p>Hi</p></body></html>', [
      { filename: '<i>.pdf', size: 3, url: 'https://drive.formstr.app/#shared=x&k=y' },
    ])
    expect(html).toMatch(/^<html><body><p>Hi<\/p>[\s\S]*<\/table>\n<\/body><\/html>$/)
    expect(html).toContain('&lt;i&gt;.pdf')
  })

  it('brands the links, with a logo file that exists and a name that needs no image', () => {
    const html = htmlWithLinks('<p>Hi</p>', [
      { filename: 'a.pdf', size: 3, url: 'https://drive.formstr.app/#shared=x&k=y' },
    ])
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const logo = new URL(doc.querySelector('img')!.getAttribute('src')!)
    expect(logo.origin).toBe('https://mailstr.app')
    expect(existsSync(`public${logo.pathname}`)).toBe(true)
    expect(doc.querySelector('table')!.textContent).toContain('Mailstr')
  })

  it.each([
    ['https://stg.mailstr.app', false, 'https://stg.mailstr.app'],
    ['http://localhost:5173', false, 'https://mailstr.app'],
    ['https://localhost', true, 'https://mailstr.app'],
  ])('loads the logo for mail sent from %s (native: %s) from %s', (page, native, expected) => {
    vi.stubGlobal('location', new URL(page))
    if (native) vi.stubGlobal('Capacitor', { isNativePlatform: () => true })
    const html = htmlWithLinks('<p>Hi</p>', [
      { filename: 'a.pdf', size: 3, url: 'https://drive.formstr.app/#shared=x&k=y' },
    ])
    expect(html).toContain(`src="${expected}/email-logo.png"`)
  })

  describe('with PGP', () => {
    let alice: Awaited<ReturnType<typeof generateKeySet>>
    let bob: Awaited<ReturnType<typeof generateKeySet>>
    beforeAll(async () => {
      ;[alice, bob] = await Promise.all([
        generateKeySet({ email: 'alice@mailstr.app' }),
        generateKeySet({ email: 'b@example.org' }),
      ])
    }, 60_000)
    const pgp = async () => ({
      pgpKeys: {
        'alice@mailstr.app': {
          publicKey: alice.v4.publicKey,
          privateKey: alice.v4.privateKey,
          fingerprint: alice.v4.fingerprint,
          v4: alice.v4,
          v6: alice.v6,
        },
      },
      pgpKeyring: await addToKeyring({}, bob.v4.publicKey),
    })

    it('puts the links inside the encrypted body and nowhere else', async () => {
      const { wraps, errors } = await buildWraps({
        ...base,
        to: ['b@example.org'],
        encrypt: true,
        pgp: await pgp(),
      })
      expect(errors).toEqual([])
      const bridgeWrap = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BRIDGE_PK))!
      const rumor = await unwrap(bridgeWrap, BRIDGE_SK)
      expect(JSON.stringify(rumor)).not.toMatch(/drive\.formstr\.app|imeta|report\.pdf/)

      const parsed = await parseRfc2822(new TextEncoder().encode(rumor.content))
      expect(parsed.attachments).toEqual([])
      expect(parsed.html).toBeUndefined()
      const { text } = await decryptMessage({
        message: (await parsePgpMessage(parsed.text!))!,
        privateKey: bob.v4.privateKey,
      })
      expect(text).toContain('report.pdf (3 B)')
      expect(text).toMatch(/https:\/\/drive\.formstr\.app\/#shared=/)
    })

    it('refuses before uploading when an external recipient has no key', async () => {
      const { wraps, errors } = await buildWraps({
        ...base,
        to: ['b@example.org', 'keyless@example.net'],
        encrypt: true,
        pgp: await pgp(),
      })
      expect(wraps).toEqual([])
      expect(errors[0]).toMatch(/keyless@example\.net.*PGP/)
      expect(uploadMocks.uploadMailAttachments).not.toHaveBeenCalled()
    })
  })

  it('returns the upload failure instead of sending a message without attachments', async () => {
    uploadMocks.uploadMailAttachments.mockRejectedValue(new Error('upload failed'))
    await expect(buildWraps({ ...base, to: ['b@example.org'] })).rejects.toThrow('upload failed')
  })
})
