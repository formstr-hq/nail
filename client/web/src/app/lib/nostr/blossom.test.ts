import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Event } from 'nostr-tools'
import { DEFAULT_BLOSSOM_SERVERS, KIND_BLOSSOM_SERVERS } from './constants'

const queryLocal = vi.fn<(...a: unknown[]) => Promise<Event[]>>()
const publish = vi.fn<(...a: unknown[]) => Promise<{ status: string; relay: string; message?: string }[]>>()
vi.mock('./localRelay', () => ({
  queryLocal: (...a: unknown[]) => queryLocal(...a),
  getLocalRelay: () => ({ publish: (...a: unknown[]) => publish(...a) }),
}))
const fetchDmRelays = vi.fn<(...a: unknown[]) => Promise<string[]>>()
vi.mock('./relays', () => ({
  fetchDmRelays: (...a: unknown[]) => fetchDmRelays(...a),
}))
vi.mock('./signer', () => ({
  withSignerTimeout: (_label: string, fn: () => unknown) => fn(),
}))

import {
  clearBlossomServerCache,
  fetchBlossomServerList,
  fetchBlossomServers,
  publishBlossomServers,
} from './blossom'

const PUBKEY = 'a'.repeat(64)

function blossomListEvent(servers: string[], created_at = 1000): Event {
  return {
    kind: KIND_BLOSSOM_SERVERS,
    created_at,
    tags: servers.map((s) => ['server', s]),
    content: '',
    pubkey: PUBKEY,
    id: 'id',
    sig: 'sig',
  } as Event
}

beforeEach(() => {
  queryLocal.mockReset()
  publish.mockReset()
  fetchDmRelays.mockReset()
  clearBlossomServerCache()
  fetchDmRelays.mockResolvedValue(['wss://dm.example'])
})

describe('fetchBlossomServerList', () => {
  it('reports no list and returns the Formstr default when nothing is published', async () => {
    queryLocal.mockResolvedValue([])
    await expect(fetchBlossomServerList(PUBKEY)).resolves.toEqual({
      servers: DEFAULT_BLOSSOM_SERVERS,
      hasList: false,
    })
  })

  it('returns the newest kind-10063 server list', async () => {
    queryLocal.mockResolvedValue([
      blossomListEvent(['https://old.example'], 900),
      blossomListEvent(['https://new.example', 'https://backup.example'], 1000),
    ])
    await expect(fetchBlossomServerList(PUBKEY)).resolves.toEqual({
      servers: ['https://new.example', 'https://backup.example'],
      hasList: true,
    })
  })

  it('treats an empty server-tag list as no list', async () => {
    queryLocal.mockResolvedValue([blossomListEvent([], 1000)])
    const res = await fetchBlossomServerList(PUBKEY)
    expect(res.hasList).toBe(false)
    expect(res.servers).toEqual(DEFAULT_BLOSSOM_SERVERS)
  })
})

describe('fetchBlossomServers', () => {
  it('caches per pubkey until cleared', async () => {
    queryLocal.mockResolvedValue([blossomListEvent(['https://one.example'])])
    await fetchBlossomServers(PUBKEY)
    await fetchBlossomServers(PUBKEY)
    expect(queryLocal).toHaveBeenCalledTimes(1)
    clearBlossomServerCache(PUBKEY)
    await fetchBlossomServers(PUBKEY)
    expect(queryLocal).toHaveBeenCalledTimes(2)
  })
})

describe('publishBlossomServers', () => {
  const active = {
    signEvent: vi.fn(async (t: unknown) => ({ ...(t as object), id: 'signed', sig: 'sig' })),
  } as never

  beforeEach(() => {
    ;(active as unknown as { signEvent: ReturnType<typeof vi.fn> }).signEvent.mockClear()
  })

  it('signs a kind-10063 event and publishes it to the mail relays', async () => {
    publish.mockResolvedValue([{ status: 'accepted', relay: 'wss://dm.example' }])
    await publishBlossomServers(['https://one.example', 'https://two.example'], PUBKEY, active)

    const signed = (active as unknown as { signEvent: ReturnType<typeof vi.fn> }).signEvent.mock
      .calls[0][0] as { kind: number; tags: string[][] }
    expect(signed.kind).toBe(KIND_BLOSSOM_SERVERS)
    expect(signed.tags).toEqual([
      ['server', 'https://one.example'],
      ['server', 'https://two.example'],
    ])
    const opts = publish.mock.calls[0][1] as { relays: string[] }
    expect(opts.relays).toContain('wss://dm.example')
  })

  it('rejects an empty server set', async () => {
    await expect(publishBlossomServers([], PUBKEY, active)).rejects.toThrow(/at least one/i)
    expect(publish).not.toHaveBeenCalled()
  })

  it('throws when no relay accepts the event', async () => {
    publish.mockResolvedValue([{ status: 'failed', relay: 'wss://dm.example', message: 'nope' }])
    await expect(
      publishBlossomServers(['https://one.example'], PUBKEY, active),
    ).rejects.toThrow(/nope/)
  })

  it('does not broadcast to the default relay when includeDefault is false', async () => {
    publish.mockResolvedValue([{ status: 'accepted', relay: 'wss://dm.example' }])
    await publishBlossomServers(['https://one.example'], PUBKEY, active, {
      includeDefault: false,
    })
    const opts = publish.mock.calls[0][1] as { relays: string[] }
    expect(opts.relays).toEqual(['wss://dm.example'])
  })
})
