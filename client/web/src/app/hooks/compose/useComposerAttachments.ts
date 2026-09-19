import { useState } from 'react'
import { isNativeApp } from '@/lib/platform'
import type { ComposeAttachment } from '@/app/lib/mail/send'

/**
 * Files picked in the composer, read into memory up front so `send.ts` can
 * work with plain bytes (`ComposeAttachment`) — it doesn't know about `File`
 * or the DOM.
 *
 * Android gets a 25 MB per-file cap: the native Capacitor shell is Android-
 * only today (`lib/platform.ts`), and larger files there are a known,
 * explicitly out-of-scope follow-up (see the plan) rather than a silent
 * failure — the rejection names why. The web build has no such cap here;
 * it's still bounded downstream by the Blossom upload path for anything too
 * large to inline.
 */
const ANDROID_MAX_BYTES = 25 * 1024 * 1024

export function useComposerAttachments() {
  const [attachments, setAttachments] = useState<ComposeAttachment[]>([])
  // Transient, dismissible — same idiom as the composer's other inline
  // banners (ErrorBanner), not a separate toast system.
  const [notice, setNotice] = useState('')

  async function addFiles(files: FileList | File[]) {
    setNotice('')
    const list = Array.from(files)
    const accepted: ComposeAttachment[] = []
    const rejectedNames: string[] = []

    for (const file of list) {
      if (isNativeApp() && file.size > ANDROID_MAX_BYTES) {
        rejectedNames.push(file.name)
        continue
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      accepted.push({
        filename: file.name || 'attachment',
        mimeType: file.type || 'application/octet-stream',
        bytes,
      })
    }

    if (accepted.length) setAttachments((prev) => [...prev, ...accepted])
    if (rejectedNames.length) {
      setNotice(
        `Support for files over 25 MB on Android is a work in progress — ` +
          `couldn't attach: ${rejectedNames.join(', ')}.`,
      )
    }
  }

  function removeAttachment(index: number) {
    setAttachments((prev) => prev.filter((_, i) => i !== index))
  }

  function clear() {
    setAttachments([])
    setNotice('')
  }

  return { attachments, notice, dismissNotice: () => setNotice(''), addFiles, removeAttachment, clear }
}
