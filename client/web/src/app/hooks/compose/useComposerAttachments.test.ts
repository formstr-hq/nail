/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const isNativeApp = vi.fn(() => false)
vi.mock('@/lib/platform', () => ({ isNativeApp: () => isNativeApp() }))

import { useComposerAttachments } from './useComposerAttachments'

function fakeFile(name: string, size: number, type = 'text/plain'): File {
  return new File([new Uint8Array(size)], name, { type })
}

beforeEach(() => {
  isNativeApp.mockReturnValue(false)
})

describe('useComposerAttachments', () => {
  it('starts empty', () => {
    const { result } = renderHook(() => useComposerAttachments())
    expect(result.current.attachments).toEqual([])
    expect(result.current.notice).toBe('')
  })

  it('reads a picked file into a ComposeAttachment', async () => {
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('a.txt', 5, 'text/plain')])
    })
    expect(result.current.attachments).toHaveLength(1)
    expect(result.current.attachments[0].filename).toBe('a.txt')
    expect(result.current.attachments[0].mimeType).toBe('text/plain')
    expect(result.current.attachments[0].bytes.byteLength).toBe(5)
  })

  it('accumulates across multiple addFiles calls', async () => {
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('a.txt', 1)])
    })
    await act(async () => {
      await result.current.addFiles([fakeFile('b.txt', 1)])
    })
    expect(result.current.attachments.map((a) => a.filename)).toEqual(['a.txt', 'b.txt'])
  })

  it('removes an attachment by index', async () => {
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('a.txt', 1), fakeFile('b.txt', 1)])
    })
    act(() => result.current.removeAttachment(0))
    expect(result.current.attachments.map((a) => a.filename)).toEqual(['b.txt'])
  })

  it('clear empties attachments and the notice', async () => {
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('a.txt', 1)])
    })
    act(() => result.current.clear())
    expect(result.current.attachments).toEqual([])
    expect(result.current.notice).toBe('')
  })

  it('does not cap large files on the web', async () => {
    isNativeApp.mockReturnValue(false)
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('big.bin', 30 * 1024 * 1024)])
    })
    expect(result.current.attachments).toHaveLength(1)
    expect(result.current.notice).toBe('')
  })

  it('rejects a file over 25MB on Android with a notice naming it, keeps the rest', async () => {
    isNativeApp.mockReturnValue(true)
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('small.txt', 1), fakeFile('huge.bin', 26 * 1024 * 1024)])
    })
    expect(result.current.attachments.map((a) => a.filename)).toEqual(['small.txt'])
    expect(result.current.notice).toContain('huge.bin')
    expect(result.current.notice).toMatch(/25 ?MB/i)
  })

  it('dismissNotice clears just the notice, not the attachments', async () => {
    isNativeApp.mockReturnValue(true)
    const { result } = renderHook(() => useComposerAttachments())
    await act(async () => {
      await result.current.addFiles([fakeFile('huge.bin', 26 * 1024 * 1024)])
    })
    expect(result.current.notice).not.toBe('')
    act(() => result.current.dismissNotice())
    expect(result.current.notice).toBe('')
  })
})
