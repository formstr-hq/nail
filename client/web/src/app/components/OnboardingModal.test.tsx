/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import './test-utils'
import { useAccountStore } from '@/app/store/account'
import { useSettingsStore } from '@/app/store/settings'
import { saveSettings } from '@/app/lib/nostr/settings'
import { isOnboardingSkipped } from '@/app/lib/onboardingSkip'
import { markFreshSignup } from '@/app/lib/freshSignup'
import { FORMSTR_BLOSSOM_URL, FORMSTR_RELAY_URL } from '@/app/lib/nostr/constants'
import { OnboardingModal } from './OnboardingModal'

const relayMocks = vi.hoisted(() => ({
  fetchDmRelayList: vi.fn(),
  publishDmRelays: vi.fn(),
}))
const blossomMocks = vi.hoisted(() => ({
  fetchBlossomServerList: vi.fn(),
  publishBlossomServers: vi.fn(),
}))

vi.mock('@/app/lib/nostr/relays', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/nostr/relays')>()),
  fetchDmRelayList: relayMocks.fetchDmRelayList,
  publishDmRelays: relayMocks.publishDmRelays,
}))
vi.mock('@/app/lib/nostr/blossom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/nostr/blossom')>()),
  fetchBlossomServerList: blossomMocks.fetchBlossomServerList,
  publishBlossomServers: blossomMocks.publishBlossomServers,
}))

const PUBKEY = 'a'.repeat(64)
const STATUS = { phase: 'live' as const, relays: ['wss://one.example'], decoding: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  relayMocks.fetchDmRelayList.mockResolvedValue({
    relays: [FORMSTR_RELAY_URL, 'wss://one.example'],
    hasList: true,
  })
  blossomMocks.fetchBlossomServerList.mockResolvedValue({
    servers: [FORMSTR_BLOSSOM_URL, 'https://blossom.example'],
    hasList: true,
  })
  relayMocks.publishDmRelays.mockResolvedValue(undefined)
  blossomMocks.publishBlossomServers.mockResolvedValue(undefined)
  useAccountStore.setState({
    account: { pubkey: PUBKEY } as never,
    active: { signEvent: vi.fn() } as never,
  })
  useSettingsStore.setState({ settings: {}, loaded: true, loading: false })
})

/** Render a returning account (has a list, so Skip is offered). */
async function renderHasList() {
  const onSkipped = vi.fn()
  render(<OnboardingModal status={STATUS} onSkipped={onSkipped} />)
  const skip = await screen.findByRole('button', { name: /skip for now/i })
  const confirm = screen.getByRole('button', { name: /confirm servers/i })
  await waitFor(() => expect(confirm).toBeEnabled())
  return { onSkipped, skip, confirm }
}

describe('OnboardingModal', () => {
  it('asks both server questions and shows Formstr on when the lists include it', async () => {
    await renderHasList()
    expect(screen.getByText('Which server should store your mails?')).toBeInTheDocument()
    expect(screen.getByText('Which server should store your attachments?')).toBeInTheDocument()
    expect(
      screen.getByRole('checkbox', { name: /default mail server/i }),
    ).toBeChecked()
    expect(
      screen.getByRole('checkbox', { name: /default attachment server/i }),
    ).toBeChecked()
  })

  it('shows Formstr off, and leaves the lists alone, when they do not include it', async () => {
    relayMocks.fetchDmRelayList.mockResolvedValue({ relays: ['wss://one.example'], hasList: true })
    blossomMocks.fetchBlossomServerList.mockResolvedValue({
      servers: ['https://blossom.example'],
      hasList: true,
    })
    const user = userEvent.setup()
    const { confirm } = await renderHasList()
    const mail = screen.getByRole('checkbox', { name: /default mail server/i })
    expect(mail).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /default attachment server/i })).not.toBeChecked()

    // Turning it on is a real change, so it is published.
    await user.click(mail)
    await user.click(confirm)
    await waitFor(() => expect(relayMocks.publishDmRelays).toHaveBeenCalledTimes(1))
    expect(relayMocks.publishDmRelays.mock.calls[0][0]).toEqual([
      FORMSTR_RELAY_URL,
      'wss://one.example',
    ])
    expect(blossomMocks.publishBlossomServers).not.toHaveBeenCalled()
  })

  it('skips without publishing servers or syncing a settings write', async () => {
    const user = userEvent.setup()
    const { onSkipped, skip } = await renderHasList()

    await user.click(skip)

    expect(relayMocks.publishDmRelays).not.toHaveBeenCalled()
    expect(blossomMocks.publishBlossomServers).not.toHaveBeenCalled()
    expect(vi.mocked(saveSettings)).not.toHaveBeenCalled()
    expect(onSkipped).toHaveBeenCalledTimes(1)
    expect(isOnboardingSkipped(PUBKEY)).toBe(true)
  })

  it('does not republish unchanged server lists on confirm', async () => {
    const user = userEvent.setup()
    const { confirm } = await renderHasList()

    await user.click(confirm)

    await waitFor(() => expect(vi.mocked(saveSettings)).toHaveBeenCalledTimes(1))
    expect(relayMocks.publishDmRelays).not.toHaveBeenCalled()
    expect(blossomMocks.publishBlossomServers).not.toHaveBeenCalled()
  })

  it('publishes mail and attachment server lists when changed and keeps Formstr enabled', async () => {
    const user = userEvent.setup()
    const { confirm } = await renderHasList()

    const addMail = screen.getByLabelText(/add another mail server/i)
    await user.type(addMail, 'wss://three.example')
    await user.click(addMail.parentElement!.querySelector('button')!)
    const addBlossom = screen.getByLabelText(/add another attachment server/i)
    await user.type(addBlossom, 'https://blossom-two.example')
    await user.click(addBlossom.parentElement!.querySelector('button')!)
    await user.click(confirm)

    await waitFor(() => expect(relayMocks.publishDmRelays).toHaveBeenCalledTimes(1))
    expect(relayMocks.publishDmRelays.mock.calls[0][0]).toEqual(
      expect.arrayContaining(['wss://three.example', FORMSTR_RELAY_URL]),
    )
    expect(blossomMocks.publishBlossomServers).toHaveBeenCalledTimes(1)
    expect(blossomMocks.publishBlossomServers.mock.calls[0][0]).toEqual(
      expect.arrayContaining(['https://blossom-two.example', FORMSTR_BLOSSOM_URL]),
    )
    const saved = vi.mocked(saveSettings).mock.calls[0][0]
    expect(saved.formstrRelayEnabled).toBe(true)
    expect(saved.formstrBlossomEnabled).toBe(true)
  })

  it('publishes both Formstr defaults for a fresh signup', async () => {
    const user = userEvent.setup()
    markFreshSignup(PUBKEY)
    render(<OnboardingModal status={STATUS} onSkipped={vi.fn()} />)
    const confirm = screen.getByRole('button', { name: /confirm servers/i })
    await user.click(confirm)

    await waitFor(() => expect(relayMocks.publishDmRelays).toHaveBeenCalledTimes(1))
    expect(relayMocks.publishDmRelays.mock.calls[0][0]).toEqual([FORMSTR_RELAY_URL])
    expect(blossomMocks.publishBlossomServers).toHaveBeenCalledTimes(1)
    expect(blossomMocks.publishBlossomServers.mock.calls[0][0]).toEqual([FORMSTR_BLOSSOM_URL])
    const saved = vi.mocked(saveSettings).mock.calls[0][0]
    expect(saved.formstrRelayEnabled).toBe(true)
    expect(saved.formstrBlossomEnabled).toBe(true)
  })

  it('warns and blocks confirm when a default is turned off with no replacement', async () => {
    const user = userEvent.setup()
    const { confirm } = await renderHasList()

    const relayToggle = screen.getByRole('checkbox', { name: /default mail server/i })
    // Remove the existing extra servers, then turn the default off.
    for (const button of screen.getAllByRole('button', { name: /remove wss:/i })) {
      await user.click(button)
    }
    await user.click(relayToggle)

    expect(screen.getByRole('alert')).toHaveTextContent(/reliability warning/i)
    expect(confirm).toBeDisabled()
  })
})
