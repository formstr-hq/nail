import { describe, it, expect } from 'vitest'
import {
  effectiveServers,
  hasUsableServer,
  normalizeAttachmentServer,
  normalizeMailServer,
  resolveServerChoice,
  splitServerList,
} from './servers'

describe('server choice helpers', () => {
  it('includes the Formstr default only while enabled', () => {
    expect(effectiveServers(true, 'wss://relay.formstr.app', ['wss://other.example'])).toEqual([
      'wss://relay.formstr.app',
      'wss://other.example',
    ])
    expect(effectiveServers(false, 'wss://relay.formstr.app', ['wss://other.example'])).toEqual([
      'wss://other.example',
    ])
  })

  it('deduplicates trailing slashes and the default from extras', () => {
    expect(
      effectiveServers(true, 'https://blossom.formstr.app', [
        'https://blossom.formstr.app/',
        'https://other.example/',
      ]),
    ).toEqual(['https://blossom.formstr.app', 'https://other.example'])
  })

  it('splits a stored list into default presence and extras', () => {
    expect(
      splitServerList(
        ['wss://relay.formstr.app/', 'wss://one.example', 'wss://one.example/'],
        'wss://relay.formstr.app',
      ),
    ).toEqual({
      includesDefault: true,
      extras: ['wss://one.example'],
    })
    expect(splitServerList(['wss://one.example'], 'wss://relay.formstr.app')).toEqual({
      includesDefault: false,
      extras: ['wss://one.example'],
    })
  })

  it('validates mail and attachment server addresses', () => {
    expect(normalizeMailServer(' wss://relay.example/ ')).toBe('wss://relay.example')
    expect(normalizeMailServer('https://relay.example')).toBeNull()
    expect(normalizeAttachmentServer(' https://blossom.example/ ')).toBe('https://blossom.example')
    expect(normalizeAttachmentServer('wss://blossom.example')).toBeNull()
  })

  it('requires at least one usable server', () => {
    expect(hasUsableServer(true, [])).toBe(true)
    expect(hasUsableServer(false, [])).toBe(false)
    expect(hasUsableServer(false, ['https://blossom.example'])).toBe(true)
  })
})

describe('resolveServerChoice', () => {
  const FORMSTR = 'wss://relay.formstr.app'

  it('believes the published list over the synced preference', () => {
    const custom = { servers: ['wss://one.example'], hasList: true }
    expect(resolveServerChoice(custom, FORMSTR, true)).toEqual({
      defaultOn: false,
      extras: ['wss://one.example'],
      current: ['wss://one.example'],
    })
    expect(resolveServerChoice({ servers: [FORMSTR], hasList: true }, FORMSTR, false).defaultOn).toBe(
      true,
    )
  })

  it('defaults to on without a list unless turned off', () => {
    const none = { servers: [FORMSTR, 'wss://fallback.example'], hasList: false }
    expect(resolveServerChoice(none, FORMSTR, undefined)).toEqual({
      defaultOn: true,
      extras: [],
      current: [FORMSTR],
    })
    expect(resolveServerChoice(none, FORMSTR, false).current).toEqual([])
  })
})
