import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptFile } from '@formstr/drive-sdk'
import type { Event } from 'nostr-tools'

const relay = vi.hoisted(() => ({ events: [] as unknown[], observe: vi.fn() }))
vi.mock('@/app/lib/nostr/localRelay', () => ({
  getLocalRelay: () => ({
    observe: relay.observe,
    publish: async (event: unknown) => {
      relay.events.push(event)
      return [
        { relay: 'wss://relay.formstr.app', status: 'accepted' },
        { relay: 'ws://localhost:1', status: 'accepted' },
      ]
    },
  }),
  queryLocal: vi.fn(async () => []),
}))

import { shareAttachments } from './attachmentShare'
import { resolveAttachment } from './attachments'

const ORIGINAL = new TextEncoder().encode('quarterly report')

async function sharedFile(servers: string[]) {
  const encrypted = await encryptFile(ORIGINAL)
  const [shared] = await shareAttachments(
    [
      {
        url: `${servers[0]}/${encrypted.blobHash}`,
        filename: 'report.txt',
        contentType: 'text/plain',
        encryptionKey: encrypted.encryptionKey,
        blobHash: encrypted.blobHash,
        unencryptedFileHash: encrypted.unencryptedFileHash,
        size: encrypted.size,
        chunkSize: encrypted.chunkSize,
        servers,
      },
    ],
    { senderPubkey: 'a'.repeat(64) },
  )
  return {
    bytes: encrypted.bytes,
    attachment: {
      filename: 'report.txt',
      contentType: 'application/octet-stream',
      shareUrl: shared.url,
    },
  }
}

describe('downloading a shared file', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    relay.events = []
    relay.observe.mockReset()
    relay.observe.mockImplementation((_filters, handlers) => {
      setTimeout(() => {
        for (const event of relay.events) handlers.onEvent(event as Event)
        handlers.onEose?.()
      }, 0)
      return { unobserve() {} }
    })
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('returns the decrypted original, from the next server when one is down', async () => {
    const { bytes, attachment } = await sharedFile(['https://down.example', 'https://up.example'])
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('https://down.example')) throw new TypeError('Failed to fetch')
      return new Response(bytes as BodyInit)
    })
    expect(await resolveAttachment(attachment)).toEqual(ORIGINAL)
    expect(fetchMock.mock.lastCall![1]).toMatchObject({ referrerPolicy: 'no-referrer' })
    expect(fetchMock.mock.lastCall![1].headers).toBeUndefined()
  })

  it('contacts only secure relays and servers', async () => {
    const { attachment } = await sharedFile(['http://plain.example'])
    await expect(resolveAttachment(attachment)).rejects.toThrow(/no secure server/i)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(relay.observe.mock.calls[0][2].relays).toEqual(['wss://relay.formstr.app'])
  })

  it('names the server when the file cannot be fetched', async () => {
    const { attachment } = await sharedFile(['https://down.example'])
    fetchMock.mockResolvedValue(new Response('', { status: 404 }))
    await expect(resolveAttachment(attachment)).rejects.toThrow(/down\.example/)
  })
})
