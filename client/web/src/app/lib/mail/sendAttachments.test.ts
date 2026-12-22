import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nip19 } from 'nostr-tools'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { keySigner, unwrapAndVerify } from '@protocol'
import type { Event } from 'nostr-tools'
import { buildRfc2822, parseRfc2822 } from './rfc2822'

const uploadMocks = vi.hoisted(() => ({ uploadMailAttachments: vi.fn() }))
vi.mock('./attachmentUpload', () => ({
  uploadMailAttachments: uploadMocks.uploadMailAttachments,
}))

import { buildWraps } from './send'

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

beforeEach(() => {
  uploadMocks.uploadMailAttachments.mockReset()
  uploadMocks.uploadMailAttachments.mockResolvedValue([IMETA])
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
    expect(uploadMocks.uploadMailAttachments).toHaveBeenCalledWith(base.attachments, {
      servers: base.attachmentServers,
      signer: base.signer,
    })
    const toBob = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BOB_PK))!
    expect((await unwrap(toBob, BOB_SK)).tags).toContainEqual(IMETA)
    const self = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === ALICE_PK))!
    expect((await unwrap(self, ALICE_SK)).tags).toContainEqual(IMETA)
  })

  it('gives external recipients a real MIME attachment and our reader an imeta tag', async () => {
    const { wraps, errors } = await buildWraps({ ...base, to: ['b@example.org'] })
    expect(errors).toEqual([])
    expect(uploadMocks.uploadMailAttachments).toHaveBeenCalledTimes(1)

    const bridgeWrap = wraps.find((w) => w.tags.some((t) => t[0] === 'p' && t[1] === BRIDGE_PK))!
    const rumor = await unwrap(bridgeWrap, BRIDGE_SK)
    expect(rumor.tags).toContainEqual(IMETA)

    const parsed = await parseRfc2822(new TextEncoder().encode(rumor.content))
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0].filename).toBe('report.pdf')
  })

  it('refuses to attach plaintext files to a PGP-encrypted external message', async () => {
    const { wraps, errors } = await buildWraps({
      ...base,
      to: ['b@example.org'],
      encrypt: true,
      pgp: { pgpKeys: {}, pgpKeyring: {} },
    })
    expect(wraps).toEqual([])
    expect(errors[0]).toMatch(/PGP/i)
  })

  it('returns the upload failure instead of sending a message without attachments', async () => {
    uploadMocks.uploadMailAttachments.mockRejectedValue(new Error('upload failed'))
    const { wraps, errors } = await buildWraps({ ...base, to: ['b@example.org'] })
    expect(wraps).toEqual([])
    expect(errors[0]).toContain('upload failed')
  })
})
