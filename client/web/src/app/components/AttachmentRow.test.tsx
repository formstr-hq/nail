/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import './test-utils'

const mocks = vi.hoisted(() => ({ resolveAttachment: vi.fn(), saveToDisk: vi.fn() }))
vi.mock('@/app/lib/mail/attachments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/mail/attachments')>()),
  ...mocks,
}))

import { AttachmentRow } from './AttachmentRow'

describe('AttachmentRow', () => {
  it('downloads a shared file in place, with Drive as a separate choice', async () => {
    const user = userEvent.setup()
    const attachment = {
      filename: 'report.pdf',
      contentType: 'application/pdf',
      shareUrl: 'https://drive.formstr.app/#shared=naddr1x&k=y',
    }
    mocks.resolveAttachment.mockResolvedValue(new Uint8Array([1, 2, 3]))
    render(<AttachmentRow attachment={attachment} />)
    await user.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() =>
      expect(mocks.saveToDisk).toHaveBeenCalledWith(
        new Uint8Array([1, 2, 3]),
        'report.pdf',
        'application/pdf',
      ),
    )
    expect(screen.getByRole('link', { name: 'Open in Formstr Drive' })).toHaveAttribute(
      'href',
      attachment.shareUrl,
    )
  })
})
