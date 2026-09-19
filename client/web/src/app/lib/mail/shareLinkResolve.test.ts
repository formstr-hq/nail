import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Event } from 'nostr-tools'
import { encryptFile, createSharedFileMetadata } from '@formstr/drive-sdk'

const queryLocal = vi.fn<(...a: unknown[]) => Promise<Event[]>>()
vi.mock('@/app/lib/nostr/localRelay', () => ({
  queryLocal: (...a: unknown[]) => queryLocal(...a),
}))

import { resolveSharedFileAttachment } from './shareLinkResolve'

const TARGET = { kind: 34578, pubkey: 'a'.repeat(64), identifier: 's-abc', relays: ['wss://one.example'] }

beforeEach(() => {
  queryLocal.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

async function sharedFileEvent(plaintext: Uint8Array) {
  const encrypted = await encryptFile(plaintext)
  const file = {
    name: 'f.bin',
    type: 'application/octet-stream',
    parent: '',
    uploadedAt: 0,
    servers: ['https://blossom.example'],
    encryptionKey: encrypted.encryptionKey,
    encryptionAlgorithm: 'aes-gcm' as const,
    blobHash: encrypted.blobHash,
    unencryptedFileHash: encrypted.unencryptedFileHash,
    size: encrypted.size,
    chunkSize: encrypted.chunkSize,
  }
  const shared = createSharedFileMetadata(file, { d: TARGET.identifier })
  const event: Event = {
    ...shared.event,
    pubkey: TARGET.pubkey,
    id: 'id',
    sig: 'sig',
  } as Event
  return { event, sharingKey: shared.sharingKey, encryptedBytes: encrypted.bytes }
}

describe('resolveSharedFileAttachment', () => {
  it('queries the target relays, decrypts the shared-file event, and downloads+decrypts the blob', async () => {
    const plaintext = new TextEncoder().encode('shared file contents')
    const { event, sharingKey, encryptedBytes } = await sharedFileEvent(plaintext)
    queryLocal.mockResolvedValue([event])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(encryptedBytes))),
    )

    const out = await resolveSharedFileAttachment(TARGET, sharingKey)
    expect(new TextDecoder().decode(out)).toBe('shared file contents')

    expect(queryLocal).toHaveBeenCalledWith(
      [{ kinds: [34578], authors: [TARGET.pubkey], '#d': [TARGET.identifier], limit: 1 }],
      { relays: TARGET.relays },
    )
  })

  it('throws when the shared-file event cannot be found', async () => {
    queryLocal.mockResolvedValue([])
    await expect(resolveSharedFileAttachment(TARGET, 'a'.repeat(64))).rejects.toThrow(/not found/i)
  })

  it('throws when the key is wrong (cannot decrypt the shared-file event)', async () => {
    const { event } = await sharedFileEvent(new TextEncoder().encode('x'))
    queryLocal.mockResolvedValue([event])
    await expect(resolveSharedFileAttachment(TARGET, 'b'.repeat(64))).rejects.toThrow()
  })

  it('tries the next server if the first download fails', async () => {
    const plaintext = new TextEncoder().encode('multi-server file')
    const encrypted = await encryptFile(plaintext)
    const file = {
      name: 'f.bin',
      type: 'application/octet-stream',
      parent: '',
      uploadedAt: 0,
      servers: ['https://bad.example', 'https://good.example'],
      encryptionKey: encrypted.encryptionKey,
      encryptionAlgorithm: 'aes-gcm' as const,
      blobHash: encrypted.blobHash,
      unencryptedFileHash: encrypted.unencryptedFileHash,
      size: encrypted.size,
      chunkSize: encrypted.chunkSize,
    }
    const shared = createSharedFileMetadata(file, { d: TARGET.identifier })
    const event = { ...shared.event, pubkey: TARGET.pubkey, id: 'id', sig: 'sig' } as Event
    queryLocal.mockResolvedValue([event])

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('https://bad.example')) return new Response('nope', { status: 500 })
        return new Response(new Uint8Array(encrypted.bytes))
      }),
    )

    const out = await resolveSharedFileAttachment(TARGET, shared.sharingKey)
    expect(new TextDecoder().decode(out)).toBe('multi-server file')
  })

  it('falls back to the default relay set when the link carries no relay hints', async () => {
    const { event, sharingKey, encryptedBytes } = await sharedFileEvent(new TextEncoder().encode('x'))
    queryLocal.mockResolvedValue([event])
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(encryptedBytes))))

    await resolveSharedFileAttachment({ ...TARGET, relays: [] }, sharingKey)
    const opts = queryLocal.mock.calls[0][1] as { relays: string[] }
    expect(opts.relays.length).toBeGreaterThan(0)
    expect(opts.relays).not.toEqual([])
  })
})
