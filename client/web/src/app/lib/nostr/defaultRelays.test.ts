import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools'
import { createChannelPair, MemoryStorage, RelayService, type Channel } from '@formstr/local-relay'

const shared = vi.hoisted(() => ({ channel: null as unknown }))
vi.mock('@formstr/local-relay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@formstr/local-relay')>()),
  // The real client and service, joined in-process instead of over a Worker.
  workerChannel: () => shared.channel as Channel,
}))

import { getLocalRelay, resetLocalRelay } from './localRelay'
import { clearDmRelayCache, fetchDmRelayList, fetchDmRelays } from './relays'
import {
  DEFAULT_RELAYS,
  FORMSTR_RELAY_URL,
  HARDCODED_RELAY,
  KIND_DM_RELAYS,
} from './constants'

/** Relays that hold nothing, except `holder`, which holds one event. */
function fakeRelays(holder: string, event: Event) {
  return (url: string) => {
    const socket = {
      readyState: 0,
      onopen: null as (() => void) | null,
      onmessage: null as ((data: string) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send(data: string) {
        const [type, id, ...filters] = JSON.parse(data)
        if (type !== 'REQ') return
        const reply = (m: unknown[]) => setTimeout(() => socket.onmessage?.(JSON.stringify(m)), 1)
        const wanted = filters.some((f: { kinds?: number[] }) => f.kinds?.includes(event.kind))
        if (url.replace(/\/$/, '') === holder && wanted) reply(['EVENT', id, event])
        reply(['EOSE', id])
      },
      close() {
        socket.readyState = 3
        socket.onclose?.()
      },
    }
    setTimeout(() => {
      socket.readyState = 1
      socket.onopen?.()
    }, 1)
    return socket
  }
}

describe('default relays', () => {
  let service: RelayService | null = null
  beforeEach(() => {
    vi.stubGlobal('Worker', class { terminate() {} })
    clearDmRelayCache()
  })
  afterEach(async () => {
    resetLocalRelay()
    await service?.stop()
    vi.unstubAllGlobals()
  })

  it('recommends the Formstr relay but does not rely on it alone', () => {
    expect(FORMSTR_RELAY_URL).toBe('wss://relay.formstr.app')
    expect(DEFAULT_RELAYS.length).toBeGreaterThan(1)
  })

  it.each(DEFAULT_RELAYS)('finds a mail-server list that exists only on %s', async (holder) => {
    const sk = generateSecretKey()
    const pubkey = getPublicKey(sk)
    const list = finalizeEvent(
      {
        kind: KIND_DM_RELAYS,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['relay', 'wss://own.example']],
        content: '',
      },
      sk,
    )
    const pair = createChannelPair()
    shared.channel = pair.client
    service = new RelayService({
      channel: pair.worker,
      storage: new MemoryStorage(),
      socketFactory: fakeRelays(holder, list),
    })
    await service.start()
    getLocalRelay()

    expect(await fetchDmRelayList(pubkey)).toEqual({ relays: ['wss://own.example'], hasList: true })
    expect(await fetchDmRelays(pubkey)).toEqual(['wss://own.example', HARDCODED_RELAY])
  })
})
