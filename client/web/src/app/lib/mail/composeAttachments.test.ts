import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MAX_PLAINTEXT_BYTES } from '@protocol'
import type { UploadAttachmentResult } from '@protocol'

const uploadAttachment = vi.fn<(...a: unknown[]) => Promise<UploadAttachmentResult>>()
vi.mock('@protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@protocol')>()
  return { ...actual, uploadAttachment: (...a: unknown[]) => uploadAttachment(...a) }
})

const blossomServersFor = vi.fn<(...a: unknown[]) => Promise<string[]>>(async () => [
  'https://blossom.example',
])
vi.mock('@/app/lib/nostr/blossomServers', () => ({
  blossomServersFor: (...a: unknown[]) => blossomServersFor(...a),
}))

const fetchDmRelays = vi.fn<(...a: unknown[]) => Promise<string[]>>(async () => ['wss://dm.example'])
vi.mock('@/app/lib/nostr/relays', () => ({
  fetchDmRelays: (...a: unknown[]) => fetchDmRelays(...a),
}))

const publish = vi.fn<(...a: unknown[]) => Promise<{ status: string; relay: string }[]>>(async () => [
  { status: 'accepted', relay: 'wss://dm.example' },
])
vi.mock('@/app/lib/nostr/localRelay', () => ({
  getLocalRelay: () => ({ publish: (...a: unknown[]) => publish(...a) }),
}))

import { prepareAttachments, type ComposeAttachment } from './composeAttachments'

const SENDER = 'a'.repeat(64)

function ok(overrides: Partial<Extract<UploadAttachmentResult, { ok: true }>> = {}): UploadAttachmentResult {
  return {
    ok: true,
    imetaTag: ['imeta', 'url https://blossom.example/hash', 'decryption-key ' + 'b'.repeat(64)],
    imeta: {
      url: 'https://blossom.example/hash',
      filename: 'big.bin',
      mimeType: 'application/octet-stream',
      encryptionKey: 'b'.repeat(64),
      decryptionNonce: undefined,
      blobHash: 'c'.repeat(64),
      unencryptedFileHash: 'd'.repeat(64),
      size: 100_000,
    },
    server: 'https://blossom.example',
    ephemeralSecretKey: new Uint8Array(32).fill(7),
    ...overrides,
  }
}

beforeEach(() => {
  uploadAttachment.mockReset()
  blossomServersFor.mockClear()
  fetchDmRelays.mockClear()
  publish.mockReset()
  publish.mockResolvedValue([{ status: 'accepted', relay: 'wss://dm.example' }])
})

function attachment(name: string, byteLength: number): ComposeAttachment {
  return { filename: name, mimeType: 'application/octet-stream', bytes: new Uint8Array(byteLength) }
}

describe('prepareAttachments', () => {
  it('returns everything empty when there are no attachments', async () => {
    const result = await prepareAttachments(undefined, 'hi', undefined, SENDER, false)
    expect(result).toEqual({ inline: [], imetaTags: [], legacyExtra: [] })
    expect(uploadAttachment).not.toHaveBeenCalled()
  })

  it('inlines a small attachment without uploading', async () => {
    const result = await prepareAttachments([attachment('a.txt', 100)], 'hi', undefined, SENDER, false)
    expect(result.inline).toHaveLength(1)
    expect(result.inline[0].filename).toBe('a.txt')
    expect(result.imetaTags).toEqual([])
    expect(uploadAttachment).not.toHaveBeenCalled()
  })

  it('uploads an attachment too large to inline and returns its imeta tag', async () => {
    uploadAttachment.mockResolvedValue(ok())
    const result = await prepareAttachments(
      [attachment('big.bin', MAX_PLAINTEXT_BYTES)],
      'hi',
      undefined,
      SENDER,
      false,
    )
    expect(result.inline).toEqual([])
    expect(result.imetaTags).toHaveLength(1)
    expect(uploadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'big.bin', servers: ['https://blossom.example'] }),
    )
  })

  it('does not build a share link when there are no legacy recipients', async () => {
    uploadAttachment.mockResolvedValue(ok())
    const result = await prepareAttachments(
      [attachment('big.bin', MAX_PLAINTEXT_BYTES)],
      'hi',
      undefined,
      SENDER,
      false,
    )
    expect(result.legacyExtra).toEqual([])
    expect(publish).not.toHaveBeenCalled()
  })

  it('builds attachments.txt with a naddr share link when there are legacy recipients', async () => {
    uploadAttachment.mockResolvedValue(ok())
    const result = await prepareAttachments(
      [attachment('big.bin', MAX_PLAINTEXT_BYTES)],
      'hi',
      undefined,
      SENDER,
      true,
    )
    expect(result.legacyExtra).toHaveLength(1)
    expect(result.legacyExtra[0].filename).toBe('attachments.txt')
    const text = new TextDecoder().decode(result.legacyExtra[0].bytes)
    expect(text).toContain('big.bin: https://drive.formstr.app/?naddr=')
    expect(publish).toHaveBeenCalled()
  })

  it('several small attachments that together exceed the budget spill the later ones to Blossom', async () => {
    uploadAttachment.mockResolvedValue(ok())
    const chunk = Math.floor(MAX_PLAINTEXT_BYTES / 2)
    const result = await prepareAttachments(
      [attachment('a.bin', chunk), attachment('b.bin', chunk)],
      'hi',
      undefined,
      SENDER,
      false,
    )
    // First fits, second pushes the running total over budget once base64
    // inflation + the RFC 2822 overhead reserve are accounted for.
    expect(result.inline).toHaveLength(1)
    expect(uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it('falls back to an inline .txt with per-server reasons when every server rejects the upload', async () => {
    uploadAttachment.mockResolvedValue({
      ok: false,
      failures: [
        { server: 'https://blossom.example', error: 'quota exceeded' },
      ],
    })
    const result = await prepareAttachments(
      [attachment('big.bin', MAX_PLAINTEXT_BYTES)],
      'hi',
      undefined,
      SENDER,
      false,
    )
    expect(result.imetaTags).toEqual([])
    expect(result.inline).toHaveLength(1)
    expect(result.inline[0].filename).toBe('big.bin.error.txt')
    const text = new TextDecoder().decode(result.inline[0].bytes)
    expect(text).toContain('big.bin')
    expect(text).toContain('quota exceeded')
  })

  it('still returns the imeta tag when the blob uploads but the share event fails to publish', async () => {
    uploadAttachment.mockResolvedValue(ok())
    publish.mockResolvedValue([{ status: 'failed', relay: 'wss://dm.example' }])
    const result = await prepareAttachments(
      [attachment('big.bin', MAX_PLAINTEXT_BYTES)],
      'hi',
      undefined,
      SENDER,
      true,
    )
    expect(result.imetaTags).toHaveLength(1)
    expect(result.legacyExtra).toEqual([])
  })

  it('uploads against the sender own configured Blossom servers', async () => {
    blossomServersFor.mockResolvedValue(['https://custom.example'])
    uploadAttachment.mockResolvedValue(ok({ server: 'https://custom.example' }))
    await prepareAttachments([attachment('big.bin', MAX_PLAINTEXT_BYTES)], 'hi', undefined, SENDER, false)
    expect(blossomServersFor).toHaveBeenCalledWith(SENDER)
    expect(uploadAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ servers: ['https://custom.example'] }),
    )
  })
})
