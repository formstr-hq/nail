/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'
import type { BlossomServerTestResult } from '@/app/lib/nostr/blossomServerTest'

afterEach(() => cleanup())

const testBlossomServer = vi.fn<(...a: unknown[]) => Promise<BlossomServerTestResult>>()
vi.mock('@/app/lib/nostr/blossomServerTest', () => ({
  testBlossomServer: (...a: unknown[]) => testBlossomServer(...a),
}))

const publishBlossomServers = vi.fn<(...a: unknown[]) => Promise<void>>()
vi.mock('@/app/lib/nostr/blossomServers', () => ({
  publishBlossomServers: (...a: unknown[]) => publishBlossomServers(...a),
}))

import { BlossomServerSetup } from './BlossomServerSetup'

const ACTIVE = {} as never

beforeEach(() => {
  testBlossomServer.mockReset()
  publishBlossomServers.mockReset()
})

describe('BlossomServerSetup', () => {
  it('asks for confirmation before testing, then saves on success', async () => {
    testBlossomServer.mockResolvedValue({ ok: true })
    publishBlossomServers.mockResolvedValue(undefined)
    const onSaved = vi.fn()
    const user = userEvent.setup()

    render(
      <BlossomServerSetup
        initialServers={['https://blossom.example']}
        pubkey={'a'.repeat(64)}
        active={ACTIVE}
        onSaved={onSaved}
      />,
    )

    // Not tested yet.
    expect(testBlossomServer).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /test & save/i }))
    // Confirmation copy appears; nothing has happened over the network yet.
    expect(screen.getByText(/going to send a small encrypted test upload/i)).toBeInTheDocument()
    expect(testBlossomServer).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /test now/i }))

    await waitFor(() => expect(testBlossomServer).toHaveBeenCalledWith('https://blossom.example'))
    await waitFor(() =>
      expect(publishBlossomServers).toHaveBeenCalledWith(
        ['https://blossom.example'],
        'a'.repeat(64),
        ACTIVE,
      ),
    )
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(['https://blossom.example']))
  })

  it('shows the failure reason and does not save when the test fails', async () => {
    testBlossomServer.mockResolvedValue({ ok: false, reason: 'refused encrypted content' })
    const onSaved = vi.fn()
    const user = userEvent.setup()

    render(
      <BlossomServerSetup
        initialServers={['https://blossom.example']}
        pubkey={'a'.repeat(64)}
        active={ACTIVE}
        onSaved={onSaved}
      />,
    )

    await user.click(screen.getByRole('button', { name: /test & save/i }))
    await user.click(screen.getByRole('button', { name: /test now/i }))

    await waitFor(() => expect(screen.getByText(/refused encrypted content/i)).toBeInTheDocument())
    expect(publishBlossomServers).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
  })

  it('cancelling the confirmation runs no test', async () => {
    const user = userEvent.setup()
    render(
      <BlossomServerSetup
        initialServers={['https://blossom.example']}
        pubkey={'a'.repeat(64)}
        active={ACTIVE}
        onSaved={vi.fn()}
      />,
    )
    await user.click(screen.getByRole('button', { name: /test & save/i }))
    await user.click(screen.getByRole('button', { name: /cancel/i }))
    expect(testBlossomServer).not.toHaveBeenCalled()
    expect(screen.queryByText(/going to send a small encrypted test upload/i)).not.toBeInTheDocument()
  })

  it('shows Skip for now only when allowSkip is set, and it never tests', async () => {
    const onSkip = vi.fn()
    const user = userEvent.setup()
    render(
      <BlossomServerSetup
        initialServers={['https://blossom.example']}
        pubkey={'a'.repeat(64)}
        active={ACTIVE}
        onSaved={vi.fn()}
        allowSkip
        onSkip={onSkip}
      />,
    )
    await user.click(screen.getByRole('button', { name: /skip for now/i }))
    expect(onSkip).toHaveBeenCalled()
    expect(testBlossomServer).not.toHaveBeenCalled()
  })
})
