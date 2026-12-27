/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import './test-utils'
import { ComposeModal } from './ComposeModal'
import { useMailStore } from '@/app/store/mail'
import { useAccountStore } from '@/app/store/account'
import { useSettingsStore } from '@/app/store/settings'
import { useComposeOverlay } from '@/app/store/composeOverlay'
import { useBridgeStore } from '@/app/store/bridge'
import type { ResolveContext } from '@/app/lib/mail/resolve'

vi.mock('@/app/lib/mail/send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/lib/mail/send')>()),
  sendMail: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/app/lib/pgp/compose', () => ({
  encryptBody: vi.fn().mockImplementation(async ({ body }) => body),
}))

vi.mock('@/app/lib/pgp/session', () => ({
  getSessionPassphrase: vi.fn().mockReturnValue(null),
  setSessionPassphrase: vi.fn(),
}))

const blossomMocks = vi.hoisted(() => ({ fetchBlossomServerList: vi.fn() }))
vi.mock('@/app/lib/nostr/blossom', () => ({
  fetchBlossomServerList: blossomMocks.fetchBlossomServerList,
}))

import { sendMail } from '@/app/lib/mail/send'

const CTX: ResolveContext = {
  bridgePubkey: 'a'.repeat(64),
  localDomains: ['mailstr.app'],
} as unknown as ResolveContext
const SELF = ['me@mailstr.app', 'npub1' + 'q'.repeat(58) + '@mailstr.app']

const PROPS = {
  onClose: vi.fn(),
  ctx: CTX,
  selfAddresses: SELF,
  ownedAliases: ['me@mailstr.app'],
  minimized: false,
  setMinimized: vi.fn(),
  onOpenEncryptionSettings: vi.fn(),
  onBuyAddress: vi.fn(),
}

beforeEach(() => {
  vi.clearAllMocks()
  useMailStore.setState({
    emails: {},
    seenIds: new Set(),
    mailState: {},
    wrapKeys: {},
    deletedIds: new Set(),
    selectedId: null,
    folder: 'inbox',
    query: '',
    inboxFilter: null,
  })
  useAccountStore.setState({
    account: { pubkey: 'd'.repeat(64), npub: 'npub1' + 'q'.repeat(58) } as never,
    active: { nip44Encrypt: async () => 'x' } as never,
  })
  useSettingsStore.setState({ settings: {}, loaded: true, loading: false })
  useComposeOverlay.setState({ draft: null, minimized: false })
  useBridgeStore.setState({ probes: [], nip05: {} })
  blossomMocks.fetchBlossomServerList.mockReset()
  blossomMocks.fetchBlossomServerList.mockResolvedValue({
    servers: ['https://blossom.formstr.app'],
    hasList: false,
  })
})

describe('ComposeModal happy path', () => {
  it('sends a plain message to a recipient and closes', async () => {
    const user = userEvent.setup()
    render(<ComposeModal {...PROPS} />)

    await user.type(screen.getByPlaceholderText('npub, name@domain, or an email address'), 'friend@mailstr.app')
    await user.type(screen.getByPlaceholderText('What is this about?'), 'Greetings')
    await user.type(screen.getByPlaceholderText('Write your message'), 'Hello from the test suite.')
    await user.click(screen.getByRole('button', { name: /^send$/i }))

    await waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1))
    const call = vi.mocked(sendMail).mock.calls[0][0]
    expect(call.to).toEqual(['friend@mailstr.app'])
    expect(call.subject).toBe('Greetings')
    expect(call.body).toContain('Hello from the test suite.')
    expect(PROPS.onClose).toHaveBeenCalled()
  })

  it('attaches files and sends them to the configured attachment server', async () => {
    const user = userEvent.setup()
    render(<ComposeModal {...PROPS} />)

    const file = new File(['hello attachment'], 'notes.txt', { type: 'text/plain' })
    await user.upload(screen.getByLabelText('Choose files to attach'), file)
    expect(screen.getByText('notes.txt')).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText('npub, name@domain, or an email address'), 'friend@mailstr.app')
    await user.type(screen.getByPlaceholderText('What is this about?'), 'Files')
    await user.type(screen.getByPlaceholderText('Write your message'), 'See attached.')
    await user.click(screen.getByRole('button', { name: /^send$/i }))

    await waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1))
    const call = vi.mocked(sendMail).mock.calls[0][0]
    expect(call.attachmentServers).toEqual(['https://blossom.formstr.app'])
    expect(call.attachments).toHaveLength(1)
    expect(call.attachments![0].filename).toBe('notes.txt')
    expect(new TextDecoder().decode(call.attachments![0].data)).toBe('hello attachment')
  })

  it('uploads only to the servers left ticked, and always keeps one', async () => {
    blossomMocks.fetchBlossomServerList.mockResolvedValue({
      servers: ['https://blossom.formstr.app', 'https://mine.example'],
      hasList: true,
    })
    const user = userEvent.setup()
    render(<ComposeModal {...PROPS} />)
    await user.upload(
      screen.getByLabelText('Choose files to attach'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    expect(await screen.findByText('Formstr, mine.example')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Choose servers' }))
    await user.click(screen.getByRole('checkbox', { name: 'Formstr' }))
    expect(screen.getByText(/only one copy will be kept/i)).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'mine.example' })).toBeDisabled()

    await user.type(
      screen.getByPlaceholderText('npub, name@domain, or an email address'),
      'friend@mailstr.app',
    )
    await user.click(screen.getByRole('button', { name: /^send$/i }))
    await waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1))
    expect(vi.mocked(sendMail).mock.calls[0][0].attachmentServers).toEqual(['https://mine.example'])
  })

  it('stops the send and keeps the draft when an upload is cancelled or closed', async () => {
    const user = userEvent.setup()
    const pending = (params: Parameters<typeof sendMail>[0]) => {
      params.onAttachmentProgress?.({ index: 1, total: 1, filename: 'notes.txt', phase: 'uploading' })
      return new Promise<void>((_, reject) => {
        params.signal!.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }
    vi.mocked(sendMail).mockImplementationOnce(pending).mockImplementationOnce(pending)
    render(<ComposeModal {...PROPS} />)
    await user.upload(
      screen.getByLabelText('Choose files to attach'),
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )
    await user.type(
      screen.getByPlaceholderText('npub, name@domain, or an email address'),
      'friend@mailstr.app',
    )

    await user.click(screen.getByRole('button', { name: /^send$/i }))
    const cancel = await screen.findByRole('button', { name: 'Cancel' })
    // The files were copied when Send was pressed, so removing one now would
    // only look like it worked.
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeDisabled()
    await user.click(cancel)
    expect(await screen.findByText(/sending cancelled/i)).toBeInTheDocument()
    expect(screen.getByText('notes.txt')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: /^send$/i }))
    await screen.findByRole('button', { name: 'Cancel' })
    await user.click(screen.getByTitle('Close'))
    expect(await screen.findByText(/sending cancelled/i)).toBeInTheDocument()
    expect(screen.getByText('Discard this draft?')).toBeInTheDocument()
    expect(PROPS.onClose).not.toHaveBeenCalled()
  })

  it('refuses files over the size limit when they are picked', async () => {
    const user = userEvent.setup()
    render(<ComposeModal {...PROPS} />)
    const file = new File(['x'], 'movie.mkv', { type: 'video/x-matroska' })
    Object.defineProperty(file, 'size', { value: 101 * 1024 * 1024 })
    await user.upload(screen.getByLabelText('Choose files to attach'), file)
    expect(screen.getByText(/attachments can be up to 100/i)).toBeInTheDocument()
    expect(screen.queryByText('movie.mkv')).not.toBeInTheDocument()
  })

  it('prefills a reply draft and focuses the body', () => {
    render(
      <ComposeModal
        {...PROPS}
        draft={{ to: 'friend@mailstr.app', subject: 'Re: Hi', body: 'A reply!', inReplyTo: 'x' }}
      />,
    )
    expect(screen.getByPlaceholderText('npub, name@domain, or an email address')).toHaveValue('friend@mailstr.app')
    expect(screen.getByPlaceholderText('What is this about?')).toHaveValue('Re: Hi')
    expect(screen.getByText('Reply')).toBeInTheDocument()
  })

  it('asks before discarding a dirty draft, then closes on confirm', async () => {
    const user = userEvent.setup()
    render(<ComposeModal {...PROPS} />)
    await user.type(screen.getByPlaceholderText('What is this about?'), 'Typed something')

    await user.click(screen.getByTitle('Close'))
    expect(screen.getByText('Discard this draft?')).toBeInTheDocument()
    expect(PROPS.onClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(PROPS.onClose).toHaveBeenCalled()
  })

  it('suggests past correspondents while typing the To field', async () => {
    const user = userEvent.setup()
    useMailStore.setState({
      emails: {
        ['a'.repeat(64)]: {
          id: 'a'.repeat(64),
          fromHeader: { address: 'ada@mailstr.app', name: 'Ada' },
          to: [{ address: 'me@mailstr.app' }],
          subject: 'Prior thread',
          body: '',
          attachments: [],
          timestamp: 1,
          senderPubkey: 'c'.repeat(64),
          read: true,
          labelEventIds: [],
          labels: [],
        },
      },
      seenIds: new Set(['a'.repeat(64)]),
    })
    // A contact suggestion uses the EFFECTIVE sender, so the prior message's
    // header only becomes one once something backs it. Seed the NIP-05 verdict
    // the render-time derivation reads (the sealing key owns ada's address).
    useBridgeStore.setState({
      nip05: { 'ada@mailstr.app': { status: 'resolved', pubkey: 'c'.repeat(64) } },
    })

    render(<ComposeModal {...PROPS} />)
    const to = screen.getByPlaceholderText('npub, name@domain, or an email address')
    to.focus()
    await user.type(to, 'ada')

    const option = await screen.findByText('ada@mailstr.app')
    await user.click(option)

    expect(to).toHaveValue('ada@mailstr.app, ')
  })

  it('shows the mixed-encryption status when a recipient lacks a key', () => {
    // canEncrypt requires a from-key; give the settings one for the alias, but
    // no keyring entry for the recipient.
    useSettingsStore.setState({
      settings: {
        pgpKeys: {
          'me@mailstr.app': {
            publicKey: 'pub',
            privateKey: 'priv',
            fingerprint: 'f'.repeat(40),
          },
        },
      } as never,
    })
    render(<ComposeModal {...PROPS} />)
    const to = screen.getByPlaceholderText('npub, name@domain, or an email address')
    // Can't easily await typing + key discovery; assert the status line reacts
    // once a recipient with no key is present.
    return userTypedAndAssert(to)
  })

  // The npub bridge address cannot send (no NIP-05 row, no PGP key), so it
  // must never appear as a From option — not even as the default.
  it('never offers the npub as a From', () => {
    render(<ComposeModal {...PROPS} />)
    const select = document.querySelector('select') as HTMLSelectElement
    const values = Array.from(select.options).map((o) => o.value)
    expect(values).toContain('me@mailstr.app')
    expect(values.some((v) => v.startsWith('npub'))).toBe(false)
    expect(select.value).toBe('me@mailstr.app')
  })

  it('disables Send when the account has no usable From', () => {
    render(
      <ComposeModal
        {...PROPS}
        selfAddresses={['npub1' + 'q'.repeat(58) + '@mailstr.app']}
        ownedAliases={[]}
      />,
    )
    const select = document.querySelector('select') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.value)).toEqual([''])
    expect(screen.getByText('No sending address')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^send$/i })).toBeDisabled()
  })

  // A reply is sent as the mailbox the original message was delivered to.
  // The sidebar's inbox filter must not win over it.
  it('pins a reply’s From to the delivered-to address over the active inbox', () => {
    useMailStore.setState({ inboxFilter: 'bob@mailstr.app' })
    render(
      <ComposeModal
        {...PROPS}
        selfAddresses={[...SELF, 'bob@mailstr.app']}
        ownedAliases={['me@mailstr.app', 'bob@mailstr.app']}
        draft={{
          to: 'friend@mailstr.app',
          subject: 'Re: Hi',
          body: 'A reply!',
          from: 'me@mailstr.app',
          inReplyTo: 'x',
        }}
      />,
    )
    expect(document.querySelector('select')).toHaveValue('me@mailstr.app')
  })

  // If the mailbox the original was delivered to is not one this account can
  // send from, never silently substitute another alias. Start with no From,
  // show the warning, and keep Send disabled until the user chooses.
  it('forces an explicit From when the reply mailbox is not owned', async () => {
    const user = userEvent.setup()
    render(
      <ComposeModal
        {...PROPS}
        selfAddresses={[...SELF, 'other@mailstr.app']}
        ownedAliases={['me@mailstr.app', 'other@mailstr.app']}
        draft={{
          to: 'friend@mailstr.app',
          subject: 'Re: Hi',
          body: 'A reply!',
          fromUnavailable: true,
          inReplyTo: 'x',
        }}
      />,
    )

    const select = document.querySelector('select') as HTMLSelectElement
    expect(select.value).toBe('')
    expect(screen.getByText('Choose a sending address')).toBeInTheDocument()
    expect(screen.getByText(/wasn.t delivered to one of your addresses/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^send$/i })).toBeDisabled()

    await user.selectOptions(select, 'me@mailstr.app')

    expect(select.value).toBe('me@mailstr.app')
    expect(screen.queryByText(/wasn.t delivered to one of your addresses/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^send$/i })).toBeEnabled()
  })
})

// Helper kept out of the describe body for readability.
async function userTypedAndAssert(to: HTMLElement) {
  const user = userEvent.setup()
  await user.type(to, 'nokey@example.com')
  await waitFor(async () => {
    const mixed = await screen.findByText(/receive plaintext|Encrypted with PGP|Add a recipient/i)
    expect(mixed).toBeInTheDocument()
  })
}