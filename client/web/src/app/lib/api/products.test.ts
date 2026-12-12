import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchProductStatus, isProductEnabled } from './products'

afterEach(() => {
  vi.unstubAllGlobals()
})

function mockFetch(impl: () => Response | Promise<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(impl())),
  )
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

describe('fetchProductStatus', () => {
  it('reads the backend product flags', async () => {
    mockFetch(() =>
      json({ products: { mail: { enabled: true }, workspace: { enabled: false } } }),
    )
    const status = await fetchProductStatus()
    expect(isProductEnabled(status, 'mail')).toBe(true)
    expect(isProductEnabled(status, 'workspace')).toBe(false)
  })

  it('treats a failed or unreadable status as enabled', async () => {
    mockFetch(() => json({ error: 'nope' }, 500))
    expect(await fetchProductStatus()).toBeNull()
    expect(isProductEnabled(null, 'workspace')).toBe(true)
  })
})
