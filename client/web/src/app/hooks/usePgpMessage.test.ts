/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { renderHook, waitFor, cleanup } from '@testing-library/react'
import { generateKeySet } from '@/app/lib/pgp/openpgp'
import { encryptBody } from '@/app/lib/pgp/compose'
import { addToKeyring } from '@/app/lib/pgp/keyring'
import { buildMimeBody } from '@/app/lib/mail/rfc2822'
import { buildShareLink } from '@/app/lib/mail/shareLink'
import { useSettingsStore } from '@/app/store/settings'
import { usePgpMessage } from './usePgpMessage'
import type { Email } from '@/app/types/mail'

afterEach(() => cleanup())

let aliceSet: Awaited<ReturnType<typeof generateKeySet>>
let bobSet: Awaited<ReturnType<typeof generateKeySet>>

beforeAll(async () => {
  ;[aliceSet, bobSet] = await Promise.all([
    generateKeySet({ email: 'alice@mailstr.app' }),
    generateKeySet({ email: 'bob@gmail.com' }),
  ])
}, 60_000)

async function settingsForBob() {
  return {
    pgpKeyring: await addToKeyring({}, aliceSet.v4.publicKey),
    pgpKeys: {
      'bob@gmail.com': {
        publicKey: bobSet.v4.publicKey,
        privateKey: bobSet.v4.privateKey,
        fingerprint: bobSet.v4.fingerprint,
        v4: bobSet.v4,
        v6: bobSet.v6,
      },
    },
  }
}

function fakeEmail(body: string): Email {
  return {
    id: 'e1',
    fromHeader: { address: 'alice@mailstr.app' },
    to: [{ address: 'bob@gmail.com' }],
    subject: 'hi',
    body,
    timestamp: 0,
    senderPubkey: 'a'.repeat(64),
    read: true,
    labelEventIds: [],
    labels: [],
  } as unknown as Email
}

describe('usePgpMessage — attachment extraction from decrypted PGP/MIME', () => {
  it('extracts a real inline attachment from a decrypted MIME body', async () => {
    const mimeBody = buildMimeBody({
      body: 'see attached',
      attachments: [
        {
          filename: 'invoice.pdf',
          contentType: 'application/pdf',
          bytes: new TextEncoder().encode('fake pdf bytes'),
        },
      ],
    })
    const armored = await encryptBody({
      body: mimeBody,
      fromAddress: 'alice@mailstr.app',
      recipients: ['bob@gmail.com'],
      settings: {
        pgpKeyring: await addToKeyring({}, bobSet.v4.publicKey),
        pgpKeys: {
          'alice@mailstr.app': {
            publicKey: aliceSet.v4.publicKey,
            privateKey: aliceSet.v4.privateKey,
            fingerprint: aliceSet.v4.fingerprint,
            v4: aliceSet.v4,
            v6: aliceSet.v6,
          },
        },
      },
    })

    useSettingsStore.setState({ settings: await settingsForBob() })
    const email = fakeEmail(armored)
    const { result } = renderHook(() => usePgpMessage(email, 'alice@mailstr.app'))

    await waitFor(() => expect(result.current.kind).toBe('decrypted'))
    const state = result.current
    if (state.kind !== 'decrypted') throw new Error('unreachable')
    expect(state.text.trim()).toBe('see attached')
    expect(state.attachments).toHaveLength(1)
    expect(state.attachments[0].filename).toBe('invoice.pdf')
    expect(state.attachments[0].data).toBeDefined()
    expect(new TextDecoder().decode(state.attachments[0].data!)).toBe('fake pdf bytes')
  })

  it('parses attachments.txt into seamless share-link attachments, excluded from the raw list', async () => {
    const link = buildShareLink({ kind: 34578, pubkey: 'c'.repeat(64), identifier: 's-1' }, 'd'.repeat(64))
    const mimeBody = buildMimeBody({
      body: 'see attached',
      attachments: [
        {
          filename: 'attachments.txt',
          contentType: 'text/plain',
          bytes: new TextEncoder().encode(`big-file.zip: ${link}\n`),
        },
      ],
    })
    const armored = await encryptBody({
      body: mimeBody,
      fromAddress: 'alice@mailstr.app',
      recipients: ['bob@gmail.com'],
      settings: {
        pgpKeyring: await addToKeyring({}, bobSet.v4.publicKey),
        pgpKeys: {
          'alice@mailstr.app': {
            publicKey: aliceSet.v4.publicKey,
            privateKey: aliceSet.v4.privateKey,
            fingerprint: aliceSet.v4.fingerprint,
            v4: aliceSet.v4,
            v6: aliceSet.v6,
          },
        },
      },
    })

    useSettingsStore.setState({ settings: await settingsForBob() })
    const email = fakeEmail(armored)
    const { result } = renderHook(() => usePgpMessage(email, 'alice@mailstr.app'))

    await waitFor(() => expect(result.current.kind).toBe('decrypted'))
    const state = result.current
    if (state.kind !== 'decrypted') throw new Error('unreachable')
    expect(state.attachments).toHaveLength(1)
    expect(state.attachments[0].filename).toBe('big-file.zip')
    expect(state.attachments[0].shareLinkTarget).toEqual({
      kind: 34578,
      pubkey: 'c'.repeat(64),
      identifier: 's-1',
      relays: [],
    })
    expect(state.attachments[0].shareLinkKey).toBe('d'.repeat(64))
    // Never shown as the raw text file itself.
    expect(state.attachments.some((a) => a.filename === 'attachments.txt')).toBe(false)
  })
})
