import { describe, it, expect } from 'vitest'
import { buildShareLink, parseShareLink } from './shareLink'

const PUBKEY = 'a'.repeat(64)
const KEY = 'b'.repeat(64)

describe('buildShareLink / parseShareLink', () => {
  it('round-trips a target with relay hints', () => {
    const url = buildShareLink(
      { kind: 34578, pubkey: PUBKEY, identifier: 's-abc123', relays: ['wss://one.example'] },
      KEY,
    )
    expect(url.startsWith('https://drive.formstr.app/?')).toBe(true)

    const parsed = parseShareLink(url)
    expect(parsed).toEqual({
      target: { kind: 34578, pubkey: PUBKEY, identifier: 's-abc123', relays: ['wss://one.example'] },
      decryptionKey: KEY,
    })
  })

  it('round-trips a target with no relay hints', () => {
    const url = buildShareLink({ kind: 34578, pubkey: PUBKEY, identifier: 's-xyz' }, KEY)
    const parsed = parseShareLink(url)
    expect(parsed?.target.identifier).toBe('s-xyz')
    expect(parsed?.decryptionKey).toBe(KEY)
  })

  it('returns null for a URL missing naddr or key', () => {
    expect(parseShareLink('https://drive.formstr.app/?key=' + KEY)).toBeNull()
    expect(parseShareLink('https://drive.formstr.app/?naddr=naddr1x')).toBeNull()
  })

  it('returns null for an unparseable URL', () => {
    expect(parseShareLink('not a url')).toBeNull()
  })

  it('returns null for a malformed naddr rather than throwing', () => {
    expect(parseShareLink('https://drive.formstr.app/?naddr=naddr1garbage&key=' + KEY)).toBeNull()
  })

  it('returns null for a valid bech32 that is not an naddr', () => {
    // npub-shaped, not naddr-shaped — decode() succeeds but type mismatches.
    const npub = 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqzp7cwj'
    expect(parseShareLink(`https://drive.formstr.app/?naddr=${npub}&key=${KEY}`)).toBeNull()
  })
})
