import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  fetchMyDomains,
  fetchWorkspaceSeats,
  registerDomain,
  fetchDomainDns,
  verifyDomain,
  assignMember,
  revokeMember,
  revokeMemberAddress,
  createAddress,
  addAddressHolder,
  removeAddressHolder,
  removeDomain,
} from './workspace'

/**
 * The workspace API client. These tests pin the two things that break silently:
 * the request shape (method, path, NIP-98 header) and how a failure surfaces
 * (the server's message, not a bare status).
 */

// A signer stub: buildNip98Header only needs signEvent to return an event.
const active = {
  pubkey: 'a'.repeat(64),
  signEvent: vi.fn(async (event: Record<string, unknown>) => ({
    ...event,
    pubkey: 'a'.repeat(64),
    id: 'f'.repeat(64),
    sig: '0'.repeat(128),
  })),
} as never

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function mockFetch(impl: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(impl(String(input), init)),
  )
  vi.stubGlobal('fetch', spy)
  return spy
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

describe('fetchMyDomains', () => {
  it('returns the domains array', async () => {
    mockFetch(() => json({ domains: [{ domain: 'acme.com', status: 'active' }] }))
    const domains = await fetchMyDomains(active)
    expect(domains).toHaveLength(1)
    expect(domains[0].domain).toBe('acme.com')
  })

  it('tolerates a missing domains field', async () => {
    mockFetch(() => json({}))
    await expect(fetchMyDomains(active)).resolves.toEqual([])
  })

  // 401 means the session, not the request, is the problem — callers branch on
  // the error type to offer "sign in again".
  it('throws Nip98AuthError on 401', async () => {
    mockFetch(() => json({ error: 'Unauthorized' }, 401))
    await expect(fetchMyDomains(active)).rejects.toMatchObject({
      name: 'Nip98AuthError',
    })
  })
})

describe('fetchWorkspaceSeats', () => {
  it('reads domain-scoped member seats and address credits', async () => {
    const spy = mockFetch(() =>
      json({
        total: 10,
        used: 5,
        available: 5,
        domains: [
          {
            domain: 'acme.com',
            used: 3,
            total: 6,
            available: 3,
            member_seats: { total: 6, used: 3, available: 3 },
            addresses: { used: 4, capacity: 8, included: 6, bought: 2 },
            term: { started_at: '2026-01-01T00:00:00Z', expires_at: '2027-01-01T00:00:00Z', active: true },
          },
          {
            domain: 'beta.com',
            used: 2,
            total: 4,
            available: 2,
            member_seats: { total: 4, used: 2, available: 2 },
            addresses: { used: 1, capacity: 4, included: 4, bought: 0 },
            term: { started_at: '2026-01-01T00:00:00Z', expires_at: '2027-01-01T00:00:00Z', active: true },
          },
        ],
      }),
    )
    const seats = await fetchWorkspaceSeats(active)
    expect(seats).toMatchObject({ total: 10, used: 5, available: 5 })
    expect(seats.domains.map((d) => [d.domain, d.member_seats.used, d.addresses.capacity])).toEqual([
      ['acme.com', 3, 8],
      ['beta.com', 2, 4],
    ])
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/workspace/seats')
    expect(init?.method).toBe('GET')
    expect((init?.headers as Record<string, string>).Authorization).toMatch(/^Nostr /)
  })
})

describe('registerDomain', () => {
  it('POSTs the domain', async () => {
    const spy = mockFetch(() => json({ domain: 'acme.com', status: 'pending' }, 201))
    await registerDomain(active, 'acme.com')
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/domains')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ domain: 'acme.com' })
  })

  it("surfaces the server's message on failure", async () => {
    mockFetch(() => json({ error: 'Domain is already registered' }, 409))
    await expect(registerDomain(active, 'acme.com')).rejects.toThrow(
      'Domain is already registered',
    )
  })
})

describe('fetchDomainDns', () => {
  it('requests the domain-scoped DNS endpoint', async () => {
    const spy = mockFetch(() => json({ status: 'pending', verified_at: null, dns: {} }))
    await fetchDomainDns(active, 'acme.com')
    expect(String(spy.mock.calls[0][0])).toContain('/api/domains/acme.com/dns')
  })

  it('encodes a domain with unusual characters', async () => {
    const spy = mockFetch(() => json({ status: 'pending', verified_at: null, dns: {} }))
    await fetchDomainDns(active, 'a b.com')
    expect(String(spy.mock.calls[0][0])).toContain(encodeURIComponent('a b.com'))
  })
})

describe('verifyDomain', () => {
  it('POSTs to the verify endpoint and returns the outcome', async () => {
    const spy = mockFetch(() => json({ status: 'verified' }))
    const outcome = await verifyDomain(active, 'acme.com')
    expect(outcome).toEqual({ status: 'verified' })
    expect(String(spy.mock.calls[0][0])).toContain('/verify')
    expect(spy.mock.calls[0][1]?.method).toBe('POST')
  })

  // A resolver outage is 503; the UI must present it as retryable, so the
  // thrown message has to reach the caller rather than being swallowed.
  it('surfaces a transient failure as an error', async () => {
    mockFetch(() => json({ status: 'error', message: 'dns timeout' }, 503))
    await expect(verifyDomain(active, 'acme.com')).resolves.toEqual({
      status: 'error',
      message: 'dns timeout',
    })
  })

  // The backend returns a not-verified verdict as HTTP 400 with a body, not an
  // error. The client must return that verdict (so the UI can show what DNS
  // actually has) rather than throwing "Request failed (400)".
  it('returns the no-token verdict from a 400 body instead of throwing', async () => {
    mockFetch(() =>
      json({ status: 'no-token', expected: 'abc', found: ['something-else'] }, 400),
    )
    await expect(verifyDomain(active, 'acme.com')).resolves.toEqual({
      status: 'no-token',
      expected: 'abc',
      found: ['something-else'],
    })
  })

  it('returns the not-found verdict from a 400 body', async () => {
    mockFetch(() => json({ status: 'not-found', expected: 'abc' }, 400))
    await expect(verifyDomain(active, 'acme.com')).resolves.toEqual({
      status: 'not-found',
      expected: 'abc',
    })
  })

  // A body without a verdict (e.g. 404 "Domain not found") is still an error.
  it('throws for a non-verdict error body', async () => {
    mockFetch(() => json({ error: 'Domain not found' }, 404))
    await expect(verifyDomain(active, 'acme.com')).rejects.toThrow('Domain not found')
  })
})

describe('assignMember', () => {
  it('posts the pubkey and name', async () => {
    const spy = mockFetch(() =>
      json({ address: 'alice@acme.com', seats: { total: 5, used: 1, available: 4 } }, 201),
    )
    const res = await assignMember(active, 'acme.com', {
      pubkey: 'b'.repeat(64),
      name: 'alice',
    })
    expect(JSON.parse(String(spy.mock.calls[0][1]?.body))).toEqual({
      pubkey: 'b'.repeat(64),
      name: 'alice',
    })
    expect(res.address).toBe('alice@acme.com')
  })

  // Seats exhausted is a distinct product state — the message must survive so
  // the UI can offer "buy more seats" rather than a generic failure.
  it('surfaces the seats-exhausted message', async () => {
    mockFetch(() => json({ error: 'No seats available', code: 'seats_exhausted' }, 402))
    await expect(
      assignMember(active, 'acme.com', { pubkey: 'b'.repeat(64), name: 'alice' }),
    ).rejects.toThrow('No seats available')
  })
})

describe('revokeMember', () => {
  it('DELETEs the member path with the pubkey encoded', async () => {
    const spy = mockFetch(() => json({ seats: { total: 5, used: 0, available: 5 } }))
    await revokeMember(active, 'acme.com', 'b'.repeat(64))
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain(`/api/domains/acme.com/members/${'b'.repeat(64)}`)
    expect(init?.method).toBe('DELETE')
  })
})

describe('revokeMemberAddress', () => {
  it('DELETEs the address path by nip05 id', async () => {
    const spy = mockFetch(() => json({ seats: { total: 5, used: 0, available: 5 } }))
    await revokeMemberAddress(active, 'acme.com', 42)
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/domains/acme.com/addresses/42')
    expect(init?.method).toBe('DELETE')
  })
})

describe('createAddress', () => {
  it('POSTs the name and every holder', async () => {
    const spy = mockFetch(() =>
      json(
        {
          address: 'team@acme.com',
          holders: [
            { pubkey: 'b'.repeat(64), is_public: true },
            { pubkey: 'c'.repeat(64), is_public: false },
          ],
          seats: { total: 5, used: 2, available: 3 },
        },
        201,
      ),
    )
    await createAddress(active, 'acme.com', {
      name: 'team',
      pubkeys: ['b'.repeat(64), 'c'.repeat(64)],
    })
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/domains/acme.com/addresses')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'team',
      pubkeys: ['b'.repeat(64), 'c'.repeat(64)],
    })
  })
})

describe('addAddressHolder', () => {
  it('POSTs a holder to the address', async () => {
    const spy = mockFetch(() =>
      json({ address: 'team@acme.com', holders: [{ pubkey: 'c'.repeat(64), is_public: false }] }, 201),
    )
    await addAddressHolder(active, 'acme.com', 42, 'c'.repeat(64))
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/domains/acme.com/addresses/42/holders')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ pubkey: 'c'.repeat(64) })
  })
})

describe('removeAddressHolder', () => {
  it('DELETEs one holder and keeps the address path', async () => {
    const spy = mockFetch(() =>
      json({
        address: 'team@acme.com',
        revoked: false,
        holders: [{ pubkey: 'b'.repeat(64), is_public: true }],
        seats: { total: 5, used: 2, available: 3 },
      }),
    )
    await removeAddressHolder(active, 'acme.com', 42, 'c'.repeat(64))
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/domains/acme.com/addresses/42/holders/' + 'c'.repeat(64))
    expect(init?.method).toBe('DELETE')
  })
})

describe('removeDomain', () => {
  it('DELETEs the domain and surfaces a refusal message', async () => {
    const spy = mockFetch(() => json({ deleted: 'acme.com' }))
    await removeDomain(active, 'acme.com')
    const [url, init] = spy.mock.calls[0]
    expect(String(url)).toContain('/api/domains/acme.com')
    expect(init?.method).toBe('DELETE')

    mockFetch(() => json({ error: 'still has addresses assigned' }, 409))
    await expect(removeDomain(active, 'acme.com')).rejects.toThrow(
      'still has addresses assigned',
    )
  })
})
