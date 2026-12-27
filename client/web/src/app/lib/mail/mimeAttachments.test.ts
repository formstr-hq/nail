import { encryptedAttachmentsMarkdown } from './attachmentShare'
import { describe, it, expect } from 'vitest'
import { splitMimeAttachments } from './mimeAttachments'

const LINK = `https://drive.formstr.app/#shared=naddr1example&k=${'a'.repeat(64)}`
const LINKS_TEXT = `--- Mailstr attachments ---\n- notes.txt: ${LINK}\n--- End Mailstr attachments ---\n`

describe('splitMimeAttachments', () => {
  it('round-trips awkward filenames through encrypted_attachments.md', () => {
    const url = 'https://drive.formstr.app/#shared=naddr1abc&k=ff'
    const names = ['report.pdf', 'a [final] (2).pdf', 'back\\slash.txt']
    const content = encryptedAttachmentsMarkdown(
      names.map((filename, i) => ({ filename, size: 3, url: `${url}${i}` })),
    )
    const { inline, shared } = splitMimeAttachments([
      { filename: 'encrypted_attachments.md', mimeType: 'text/markdown', content },
    ])
    expect(inline).toEqual([])
    expect(shared.map((a) => a.filename)).toEqual(names)
    expect(shared.map((a) => a.shareUrl)).toEqual(names.map((_, i) => `${url}${i}`))
  })

  it('keeps an unrelated encrypted_attachments.md as a file', () => {
    const { inline, shared } = splitMimeAttachments([
      { filename: 'encrypted_attachments.md', mimeType: 'text/markdown', content: '# Notes' },
    ])
    expect(inline).toHaveLength(1)
    expect(shared).toEqual([])
  })

  it('hides attachments.txt and turns its links into attachment chips', () => {
    const result = splitMimeAttachments([
      {
        filename: 'attachments.txt',
        mimeType: 'text/plain',
        content: LINKS_TEXT,
      },
      {
        filename: 'inline.txt',
        mimeType: 'text/plain',
        content: 'hello',
      },
    ])

    expect(result.inline.map((a) => a.filename)).toEqual(['inline.txt'])
    expect(result.shared).toEqual([
      {
        filename: 'notes.txt',
        contentType: 'application/octet-stream',
        shareUrl: LINK,
      },
    ])
  })

  it('recognizes the file by its content even when the filename differs', () => {
    const result = splitMimeAttachments([
      {
        filename: 'Attachments - open me.txt',
        mimeType: 'text/plain',
        content: LINKS_TEXT,
      },
    ])

    expect(result.inline).toEqual([])
    expect(result.shared).toHaveLength(1)
    expect(result.shared[0]!.shareUrl).toBe(LINK)
  })

  it('keeps ordinary text attachments inline', () => {
    const result = splitMimeAttachments([
      { filename: 'notes.txt', mimeType: 'text/plain', content: 'hello' },
    ])

    expect(result.inline).toHaveLength(1)
    expect(result.shared).toEqual([])
  })
})
