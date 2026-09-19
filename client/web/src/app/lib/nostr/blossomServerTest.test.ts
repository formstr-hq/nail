import { describe, it, expect, vi, afterEach } from 'vitest'
import { testBlossomServer } from './blossomServerTest'

afterEach(() => vi.unstubAllGlobals())

describe('testBlossomServer', () => {
  it('rejects a non-https URL without any network call', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const res = await testBlossomServer('http://blossom.example')
    expect(res).toEqual({ ok: false, reason: 'Must be an https URL' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects an unparseable URL', async () => {
    const res = await testBlossomServer('not a url')
    expect(res.ok).toBe(false)
  })

  it('round-trips a probe blob and deletes it, returning ok on success', async () => {
    let stored: Uint8Array | null = null
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        calls.push(`${method} ${url}`)
        if (method === 'PUT' && url.endsWith('/upload')) {
          stored = new Uint8Array(init!.body as ArrayBuffer)
          return new Response(null, { status: 200 })
        }
        if (method === 'GET') {
          return new Response(stored as BodyInit | null, {
            status: 200,
            headers: { 'content-length': String(stored?.byteLength ?? 0) },
          })
        }
        if (method === 'DELETE') {
          return new Response(null, { status: 200 })
        }
        return new Response('unexpected', { status: 500 })
      }),
    )

    const res = await testBlossomServer('https://blossom.example/')
    expect(res).toEqual({ ok: true })
    expect(calls.some((c) => c.startsWith('PUT https://blossom.example/upload'))).toBe(true)
    expect(calls.some((c) => c.startsWith('DELETE https://blossom.example/'))).toBe(true)
  })

  it('reports a refused upload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    )
    const res = await testBlossomServer('https://blossom.example')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toMatch(/refused/i)
  })

  it('reports a download that returns different bytes than uploaded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if (method === 'PUT') return new Response(null, { status: 200 })
        if (method === 'GET') {
          const garbage = new Uint8Array(48)
          return new Response(garbage as BodyInit, { status: 200, headers: { 'content-length': '48' } })
        }
        return new Response(null, { status: 200 })
      }),
    )
    const res = await testBlossomServer('https://blossom.example')
    expect(res.ok).toBe(false)
  })
})
