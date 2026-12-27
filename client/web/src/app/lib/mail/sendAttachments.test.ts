/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { nip19 } from 'nostr-tools'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { keySigner, unwrapAndVerify } from '@protocol'
import type { Event } from 'nostr-tools'
import { buildRfc2822, parseRfc2822 } from './rfc2822'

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
import { splitMimeAttachments } from './mimeAttachments'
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

describe('buildRfc2822 attachments', () => {
  it('encodes attachments as base64 MIME parts and round-trips through the parser', async () => {
    const raw = buildRfc2822({
      from: { address: 'alice@mailstr.app' },
      to: [{ address: 'b@example.org' }],
      subject: 'files',
      body: 'see attached',
      attachments: [
        { filename: 'report.txt', contentType: 'text/plain', data: new TextEncoder().encode('hello') },
      ],
    })
    const parsed = await parseRfc2822(new TextEncoder().encode(raw))
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0].filename).toBe('report.txt')
    const content = parsed.attachments[0].content
    const bytes =
      typeof content === 'string'
        ? new TextEncoder().encode(content)
        : content instanceof Uint8Array
          ? content
          : new Uint8Array(content as ArrayBuffer)
    expect(new TextDecoder().decode(bytes)).toBe('hello')
    expect(parsed.text?.trim()).toContain('see attached')
  })
})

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

  it('gives external recipients links in the body and in encrypted_attachments.md', async () => {
    const { wraps, errors } = await buildWraps({ ...base, to: ['b@example.org'] })
    expect(errors).toEqual([])
    expect(uploadMocks.uploadMailAttachments).toHaveBeenCalledTimes(1)

    const bridgeWrap = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BRIDGE_PK))!
    const rumor = await unwrap(bridgeWrap, BRIDGE_SK)
    expect(rumor.tags.some((t) => t[0] === 'imeta')).toBe(false)

    const parsed = await parseRfc2822(new TextEncoder().encode(rumor.content))
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0].filename).toBe('encrypted_attachments.md')
    expect(parsed.attachments[0].mimeType).toBe('text/markdown')

    // A Mailstr reader turns the file back into a normal attachment chip.
    const { inline, shared } = splitMimeAttachments(parsed.attachments)
    expect(inline).toEqual([])
    expect(shared).toHaveLength(1)
    expect(shared[0].filename).toBe('report.pdf')
    // The link's key opens the published share event, which points at the blob.
    const link = decodeShareLink(shared[0].shareUrl!)!
    const [event] = relayMocks.publish.mock.calls[0] as [Event]
    expect(event.pubkey).not.toBe(ALICE_PK)
    expect(decryptWithKeys(event.content, deriveBlobKey(link.k))).toMatchObject({
      name: 'report.pdf',
      servers: UPLOADED.servers,
      blobHash: UPLOADED.blobHash,
      encryptionKey: UPLOADED.encryptionKey,
    })
    expect(parsed.text).toContain('report.pdf (3 B)')
    expect(parsed.text).toContain(shared[0].shareUrl!)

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
    expect(links[1].textContent).toBe('report.pdf')
    expect(decodeShareLink(links[1].getAttribute('href')!)).not.toBeNull()
    expect(parsed.text).toContain(links[1].getAttribute('href')!)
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
