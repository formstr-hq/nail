import { describe, it, expect } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { buildMailRumor, keySigner, sealAndWrap } from '@protocol'
import { wrapEventSize } from './wrapSize'

describe('wrapEventSize', () => {
  it.each([1, 500, 8_000, 20_000, 60_000])('matches the real wrap for %i characters', async (n) => {
    const sk = generateSecretKey()
    const recipient = getPublicKey(generateSecretKey())
    const rumor = buildMailRumor({
      senderPubkey: getPublicKey(sk),
      recipientPubkey: recipient,
      // \u00e9 is one code unit but two bytes, \n is escaped in JSON.
      rfc2822: '\u00e9\n' + 'x'.repeat(n),
      deliverTo: ['b@example.org'],
      wrapSecret: generateSecretKey(),
    })
    const wrap = await sealAndWrap(rumor, recipient, keySigner(sk))
    expect(wrapEventSize(rumor, recipient)).toBe(JSON.stringify(wrap).length)
  })
})
