import { describe, it, expect } from 'vitest'
import { buildRfc2822, buildMimeBody } from './rfc2822'

const base = {
  from: { address: 'alice@mailstr.app' },
  to: [{ address: 'bob@example.org' }],
  subject: 'hi',
  body: 'hello',
}

describe('buildRfc2822', () => {
  it('builds a plain single-part message when there are no attachments', () => {
    const msg = buildRfc2822(base)
    expect(msg).toContain('Content-Type: text/plain; charset=UTF-8')
    expect(msg).not.toContain('multipart/mixed')
    expect(msg).toContain('hello')
  })

  it('wraps the body in multipart/mixed and appends a base64 attachment part', () => {
    const bytes = new TextEncoder().encode('file contents')
    const msg = buildRfc2822({
      ...base,
      attachments: [{ filename: 'note.txt', contentType: 'text/plain', bytes }],
    })

    expect(msg).toContain('Content-Type: multipart/mixed; boundary="')
    expect(msg).toContain('Content-Disposition: attachment; filename="note.txt"')
    expect(msg).toContain('Content-Transfer-Encoding: base64')
    expect(msg).toContain('hello') // body still present as a nested part

    // The base64 payload round-trips to the original bytes.
    const b64Match = msg.match(/filename="note\.txt"\r\n\r\n([\s\S]*?)\r\n--/)
    expect(b64Match).not.toBeNull()
    const decoded = atob(b64Match![1].replace(/\r\n/g, ''))
    expect(decoded).toBe('file contents')
  })

  it('keeps multipart/alternative nested inside multipart/mixed when both html and attachments are present', () => {
    const bytes = new TextEncoder().encode('x')
    const msg = buildRfc2822({
      ...base,
      bodyHtml: '<p>hello</p>',
      attachments: [{ filename: 'a.bin', contentType: 'application/octet-stream', bytes }],
    })
    expect(msg).toContain('multipart/mixed')
    expect(msg).toContain('multipart/alternative')
    expect(msg).toContain('<p>hello</p>')
    expect(msg).toContain('filename="a.bin"')
  })

  it('wraps base64 at 76 characters per line', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(200))
    const msg = buildRfc2822({
      ...base,
      attachments: [{ filename: 'big.bin', contentType: 'application/octet-stream', bytes }],
    })
    const b64Match = msg.match(/filename="big\.bin"\r\n\r\n([\s\S]*?)\r\n--/)
    const b64Lines = b64Match![1].split('\r\n')
    for (const line of b64Lines.slice(0, -1)) expect(line.length).toBe(76)
  })

  it('buildMimeBody has no header block, starts with Content-Type, and matches usePgpMessage.unwrapMimeEnvelope\'s detection', async () => {
    const bytes = new TextEncoder().encode('x')
    const mimeBody = buildMimeBody({
      body: 'hello',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', bytes }],
    })
    expect(mimeBody.startsWith('Content-Type: multipart/mixed')).toBe(true)
    expect(mimeBody).not.toContain('Message-ID:')
    expect(mimeBody).not.toContain('Subject:')
    expect(mimeBody).not.toContain('MIME-Version:')
    expect(mimeBody).toContain('filename="a.txt"')

    // buildRfc2822 is header lines + buildMimeBody's output, joined the same
    // way — that's what makes it safe to encrypt buildMimeBody's output and
    // splice it into an outer envelope as the sole body part. (Boundaries are
    // randomly generated per call, so compare structure, not exact bytes.)
    const full = buildRfc2822({
      from: { address: 'a@example.org' },
      to: [{ address: 'b@example.org' }],
      subject: 'hi',
      body: 'hello',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', bytes }],
    })
    expect(full).toContain('\r\nSubject: hi\r\nMIME-Version: 1.0')

    // usePgpMessage.ts's unwrapMimeEnvelope decides whether to re-parse
    // decrypted text as MIME with this exact regex — a real content-type-first
    // block, no leading Message-ID/Subject, is what makes that detection fire.
    expect(/^\s*content-type\s*:/i.test(mimeBody)).toBe(true)

    // And it must actually parse back into text + the attachment.
    const { parseRfc2822 } = await import('./rfc2822')
    const parsed = await parseRfc2822(new TextEncoder().encode(mimeBody))
    expect(parsed.text?.trim()).toBe('hello')
    expect(parsed.attachments).toHaveLength(1)
    expect(parsed.attachments[0].filename).toBe('a.txt')
  })

  it('emits one part per attachment, in order', () => {
    const a = { filename: 'a.txt', contentType: 'text/plain', bytes: new TextEncoder().encode('a') }
    const b = { filename: 'b.txt', contentType: 'text/plain', bytes: new TextEncoder().encode('b') }
    const msg = buildRfc2822({ ...base, attachments: [a, b] })
    const indexA = msg.indexOf('filename="a.txt"')
    const indexB = msg.indexOf('filename="b.txt"')
    expect(indexA).toBeGreaterThan(-1)
    expect(indexB).toBeGreaterThan(indexA)
  })
})
