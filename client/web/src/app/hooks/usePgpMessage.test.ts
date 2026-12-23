import { describe, expect, it } from 'vitest'
import { unwrapMimeEnvelope } from './usePgpMessage'

describe('unwrapMimeEnvelope', () => {
  it('keeps inline attachments from a decrypted PGP/MIME entity', async () => {
    const boundary = 'inner-boundary'
    const payload = 'the attached report'
    const text = [
      'Content-Type: multipart/mixed; boundary="' + boundary + '"',
      'MIME-Version: 1.0',
      '',
      '--' + boundary,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'See attached.',
      '--' + boundary,
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(payload).toString('base64'),
      '--' + boundary + '--',
      '',
    ].join('\r\n')

    const out = await unwrapMimeEnvelope(text)

    expect(out.text).toContain('See attached.')
    expect(out.attachments).toHaveLength(1)
    const [attachment] = out.attachments
    expect(attachment.filename).toBe('report.pdf')
    expect(attachment.contentType).toBe('application/pdf')
    expect(attachment.size).toBe(payload.length)
    expect(new TextDecoder().decode(attachment.data)).toBe(payload)
  })

  it('passes plain inline PGP text through with no attachments', async () => {
    expect(await unwrapMimeEnvelope('just prose')).toEqual({
      text: 'just prose',
      attachments: [],
    })
  })
})
