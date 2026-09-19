import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Event } from 'nostr-tools'
import { KIND_SETTINGS } from './constants'

const queryLocal = vi.fn<(...a: unknown[]) => Promise<Event[]>>()
const publish = vi.fn<(...a: unknown[]) => Promise<{ status: string; relay: string; message?: string }[]>>()
vi.mock('./localRelay', () => ({
  queryLocal: (...a: unknown[]) => queryLocal(...a),
  getLocalRelay: () => ({ publish: (...a: unknown[]) => publish(...a) }),
}))
vi.mock('./signer', () => ({
  withSignerTimeout: (_label: string, fn: () => unknown) => fn(),
}))
const fetchDmRelays = vi.fn<(...a: unknown[]) => Promise<string[]>>(async () => ['wss://dm.example'])
vi.mock('./relays', () => ({
  fetchDmRelays: (...a: unknown[]) => fetchDmRelays(...a),
}))

import { fetchBlossomServers, publishBlossomServers, DEFAULT_BLOSSOM_SERVER } from './blossomServers'

const PUBKEY = 'a'.repeat(64)
const D_TAG = 'mail-blossom-servers'

function serverListEvent(servers: string[], created_at = 1000): Event {
  return {
    kind: KIND_SETTINGS,
    created_at,
    tags: [['d', D_TAG], ...servers.map((s) => ['server', s])],
    content: '',
    pubkey: PUBKEY,
    id: 'id',
    sig: 'sig',
  } as Event
}

beforeEach(() => {
  queryLocal.mockReset()
  publish.mockReset()
  fetchDmRelays.mockClear()
})

describe('fetchBlossomServers', () => {
  it('returns the default and hasList:false when nothing is published', async () => {
    queryLocal.mockResolvedValue([])
    const res = await fetchBlossomServers(PUBKEY)
    expect(res).toEqual({ servers: [DEFAULT_BLOSSOM_SERVER], hasList: false })
  })

  it('returns the published list and hasList:true', async () => {
    const servers = ['https://one.example/', 'https://two.example/']
    queryLocal.mockResolvedValue([serverListEvent(servers)])
    const res = await fetchBlossomServers(PUBKEY)
    expect(res).toEqual({ servers, hasList: true })
  })

  it('treats an empty server-tag list as no list', async () => {
    queryLocal.mockResolvedValue([serverListEvent([])])
    const res = await fetchBlossomServers(PUBKEY)
    expect(res).toEqual({ servers: [DEFAULT_BLOSSOM_SERVER], hasList: false })
  })

  it('queries the account own DM relays, not general outbox routing', async () => {
    queryLocal.mockResolvedValue([])
    await fetchBlossomServers(PUBKEY)
    expect(fetchDmRelays).toHaveBeenCalledWith(PUBKEY)
    const opts = queryLocal.mock.calls[0][1] as { relays: string[] }
    expect(opts.relays).toEqual(['wss://dm.example'])
  })

  it('takes the newest event when more than one is seen', async () => {
    queryLocal.mockResolvedValue([
      serverListEvent(['https://old.example/'], 1000),
      serverListEvent(['https://new.example/'], 2000),
    ])
    const res = await fetchBlossomServers(PUBKEY)
    expect(res.servers).toEqual(['https://new.example/'])
  })
})

describe('publishBlossomServers', () => {
  const active = {
    signEvent: vi.fn(async (t: unknown) => ({ ...(t as object), id: 'signed', sig: 'sig' })),
  } as never

  beforeEach(() => {
    ;(active as unknown as { signEvent: ReturnType<typeof vi.fn> }).signEvent.mockClear()
  })

  it('signs an unencrypted kind-30078 event with the mail-blossom-servers d-tag', async () => {
    publish.mockResolvedValue([{ status: 'accepted', relay: 'wss://dm.example' }])
    await publishBlossomServers(['https://one.example/', 'https://one.example/'], PUBKEY, active)

    const signed = (active as unknown as { signEvent: ReturnType<typeof vi.fn> }).signEvent.mock
      .calls[0][0] as { kind: number; tags: string[][]; content: string }
    expect(signed.kind).toBe(KIND_SETTINGS)
    expect(signed.content).toBe('')
    expect(signed.tags).toContainEqual(['d', D_TAG])
    // Duplicates collapse.
    expect(signed.tags.filter((t) => t[0] === 'server')).toHaveLength(1)
  })

  it('rejects an empty server list', async () => {
    await expect(publishBlossomServers([], PUBKEY, active)).rejects.toThrow(/at least one/i)
    expect(publish).not.toHaveBeenCalled()
  })

  it('throws when no relay accepts the event', async () => {
    publish.mockResolvedValue([{ status: 'failed', relay: 'wss://dm.example', message: 'nope' }])
    await expect(publishBlossomServers(['https://one.example/'], PUBKEY, active)).rejects.toThrow(
      /nope/,
    )
  })
})
