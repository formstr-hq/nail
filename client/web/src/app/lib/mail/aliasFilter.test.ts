import { describe, it, expect } from 'vitest'
import { matchesAlias } from './aliasFilter'
import type { Email } from '@/app/types/mail'

function email(over: Partial<Email>): Email {
  return {
    id: Math.random().toString(36).slice(2),
    fromHeader: { address: 'sender@x.org' },
    to: [],
    subject: '',
    body: '',
    attachments: [],
    timestamp: 0,
    senderPubkey: '',
    read: false,
    labelEventIds: [],
    labels: [],
    ...over,
  }
}

describe('matchesAlias', () => {
  it('keeps every message when the filter is null (all mail)', () => {
    expect(matchesAlias(email({ to: [{ address: 'me@x.org' }] }), null)).toBe(true)
  })

  it('matches an alias against a To recipient', () => {
    const e = email({ to: [{ address: 'other@x.org' }, { address: 'alias@x.org' }] })
    expect(matchesAlias(e, 'alias@x.org')).toBe(true)
    expect(matchesAlias(e, 'missing@x.org')).toBe(false)
  })

  it('matches an alias carried only in Cc', () => {
    const e = email({ to: [{ address: 'other@x.org' }], cc: [{ address: 'alias@x.org' }] })
    expect(matchesAlias(e, 'alias@x.org')).toBe(true)
  })

  it('matches the bridge-recorded envelope recipient when To names another mailbox', () => {
    // Forwarded mail keeps the original receiver in To: while the SMTP
    // envelope recipient (the mailstr inbox) is recorded as deliveredTo.
    const e = email({
      to: [{ address: 'original@gmail.com' }],
      deliveredTo: ['alias@x.org'],
    })
    expect(matchesAlias(e, 'alias@x.org')).toBe(true)
    expect(matchesAlias(e, 'someone-else@x.org')).toBe(false)
  })

  it('matches our own sent copy by its effective From address', () => {
    const e = email({ fromHeader: { address: 'alias@x.org' }, to: [{ address: 'friend@y.org' }] })
    expect(matchesAlias(e, 'alias@x.org', { address: 'alias@x.org' })).toBe(true)
  })

  it('is case-insensitive (the store lowercases the filter)', () => {
    const e = email({ to: [{ address: 'Alias@X.org' }] })
    expect(matchesAlias(e, 'alias@x.org')).toBe(true)
  })

  // Security property: a spoofed header must not file a stranger's message
  // under one of the user's aliases. The effective sender (the npub here) is
  // what is compared, never the claimed header.
  it('does not match an alias on an unbacked header claim', () => {
    const e = email({ fromHeader: { address: 'alias@x.org' }, senderPubkey: 'e'.repeat(64) })
    expect(matchesAlias(e, 'alias@x.org', { address: 'npub1' + 'q'.repeat(58) })).toBe(false)
  })
})
