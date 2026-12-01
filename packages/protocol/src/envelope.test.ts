import { expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { base64urlEncode, utf8Encode } from './encoding'
import { isEnvelope, openEnvelope, sealEnvelope, type Envelope } from './envelope'
import { generateDeviceKeys, toPublicIdentity } from './keys'
import type { Payload } from './payload'
import { isMessageId } from './ulid'

const alice = generateDeviceKeys()
const bob = generateDeviceKeys()
const payload: Payload = { v: 1, type: 'review-request', body: { prUrl: 'https://github.com/labflix/api/pull/42' } }
const aliceIdentity = toPublicIdentity('alice', alice)
const seal = () => sealEnvelope({ payload, senderHandle: 'alice', senderKeys: alice, recipient: toPublicIdentity('bob', bob) })
const open = (envelope: Envelope) => openEnvelope({ envelope, recipientKeys: bob, sender: aliceIdentity })

test('round-trips a payload', () => {
  expect(open(seal())).toEqual({ ok: true, payload })
})

test('ciphertext does not contain the PR url', () => {
  expect(JSON.stringify(seal())).not.toContain('labflix')
})

test('tampering with any signed field fails as bad-signature', () => {
  const original = seal()
  for (const field of ['id', 'from', 'to', 'sentAt', 'nonce', 'ciphertext'] as const) {
    const tampered = { ...original, [field]: original[field] + 'A' }
    expect(open(tampered)).toEqual({ ok: false, reason: 'bad-signature' })
  }
})

test('a malformed signature is bad-signature and never throws', () => {
  expect(open({ ...seal(), signature: '!!not base64!!' })).toEqual({ ok: false, reason: 'bad-signature' })
  expect(open({ ...seal(), signature: '' })).toEqual({ ok: false, reason: 'bad-signature' })
})

test('a third party cannot open it', () => {
  const eve = generateDeviceKeys()
  expect(openEnvelope({ envelope: seal(), recipientKeys: eve, sender: aliceIdentity })).toEqual({
    ok: false,
    reason: 'decrypt-failed',
  })
})

test('an envelope signed by someone else is bad-signature', () => {
  const eve = generateDeviceKeys()
  const forged = sealEnvelope({ payload, senderHandle: 'alice', senderKeys: eve, recipient: toPublicIdentity('bob', bob) })
  expect(open(forged)).toEqual({ ok: false, reason: 'bad-signature' })
})

test('a valid envelope with an unknown payload version is unsupported', () => {
  const future = { v: 2, type: 'review-request', body: {} } as unknown as Payload
  const envelope = sealEnvelope({ payload: future, senderHandle: 'alice', senderKeys: alice, recipient: toPublicIdentity('bob', bob) })
  expect(open(envelope)).toEqual({ ok: false, reason: 'unsupported' })
})

test('a valid envelope with a malformed payload is invalid-payload', () => {
  const broken = { v: 1, type: 'review-request', body: { prUrl: 'nope' } } as Payload
  const envelope = sealEnvelope({ payload: broken, senderHandle: 'alice', senderKeys: alice, recipient: toPublicIdentity('bob', bob) })
  expect(open(envelope)).toEqual({ ok: false, reason: 'invalid-payload' })
})

test('ids are ULIDs and unique across calls', () => {
  const ids = Array.from({ length: 50 }, () => seal().id)
  for (const id of ids) expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  expect(new Set(ids).size).toBe(ids.length)
})

test('uses the given id and clock', () => {
  const now = new Date('2026-11-30T12:00:00.000Z')
  const envelope = sealEnvelope({
    payload, senderHandle: 'alice', senderKeys: alice, recipient: toPublicIdentity('bob', bob), id: '01JTEST0000000000000000001', now,
  })
  expect(envelope).toMatchObject({ id: '01JTEST0000000000000000001', from: 'alice', to: 'bob', sentAt: '2026-11-30T12:00:00.000Z' })
})

test('isEnvelope accepts exactly seven string fields', () => {
  const envelope = seal()
  expect(isEnvelope(envelope)).toBe(true)
  expect(isEnvelope({ ...envelope, extra: 'x' })).toBe(false)
  expect(isEnvelope({ ...envelope, nonce: 1 })).toBe(false)
  const { signature: _signature, ...missing } = envelope
  expect(isEnvelope(missing)).toBe(false)
  expect(isEnvelope(null)).toBe(false)
  expect(isEnvelope([])).toBe(false)
})

function resign(envelope: Envelope, signSecret: Uint8Array): Envelope {
  const { id, from, to, sentAt, nonce, ciphertext } = envelope
  const text = utf8Encode(`agentlink/v1/env|${id}|${from}|${to}|${sentAt}|${nonce}|${ciphertext}`)
  return { ...envelope, signature: base64urlEncode(ed25519.sign(text, signSecret)) }
}

test('sealEnvelope rejects ids and handles containing the field separator', () => {
  const recipient = toPublicIdentity('bob', bob)
  const base = { payload, senderHandle: 'alice', senderKeys: alice, recipient }
  expect(() => sealEnvelope({ ...base, id: 'a|b' })).toThrow()
  expect(() => sealEnvelope({ ...base, senderHandle: 'al|ice' })).toThrow()
  expect(() => sealEnvelope({ ...base, recipient: { ...recipient, handle: 'bo|b' } })).toThrow()
})

test('openEnvelope rejects separators in id, from or to as bad-signature', () => {
  const original = seal()
  for (const field of ['id', 'from', 'to'] as const) {
    const injected = resign({ ...original, [field]: `${original[field]}|x` }, alice.signSecret)
    expect(open(injected)).toEqual({ ok: false, reason: 'bad-signature' })
  }
})

test('openEnvelope treats non-string header fields as bad-signature and never throws', () => {
  const original = seal()
  for (const field of ['id', 'from', 'to'] as const) {
    const malformed = { ...original, [field]: 42 } as unknown as Envelope
    expect(open(malformed)).toEqual({ ok: false, reason: 'bad-signature' })
  }
})

test('an envelope whose from differs from the sender handle is bad-signature', () => {
  const impersonated = resign({ ...seal(), from: 'mallory' }, alice.signSecret)
  expect(open(impersonated)).toEqual({ ok: false, reason: 'bad-signature' })
})

test('the signature is domain separated from other signed strings', () => {
  const original = seal()
  const { id, from, to, sentAt, nonce, ciphertext } = original
  const bare = utf8Encode(`${id}|${from}|${to}|${sentAt}|${nonce}|${ciphertext}`)
  const unprefixed = { ...original, signature: base64urlEncode(ed25519.sign(bare, alice.signSecret)) }
  expect(open(unprefixed)).toEqual({ ok: false, reason: 'bad-signature' })
})

test('the recipient is bound as associated data: a re-signed tampered to is decrypt-failed', () => {
  const retargeted = resign({ ...seal(), to: 'carol' }, alice.signSecret)
  expect(open(retargeted)).toEqual({ ok: false, reason: 'decrypt-failed' })
})

test('a validly signed garbage ciphertext is decrypt-failed', () => {
  const garbage = resign({ ...seal(), ciphertext: base64urlEncode(new Uint8Array(48).fill(7)) }, alice.signSecret)
  expect(open(garbage)).toEqual({ ok: false, reason: 'decrypt-failed' })
})

const BAD_IDS = [
  ['a newline', '01JTEST000000000000000000\n'],
  ['a flag shape', '--dangerously-skip-permissions-x'],
  ['a replacement pattern', '$&$&$&$&$&$&$&$&$&$&$&$&$&'],
  ['lowercase letters', '01jtest0000000000000000001'],
  ['an excluded letter', '01JTEST000000000000000000U'],
  ['the wrong length', '01JTEST000000000000000001'],
  ['an empty value', ''],
]

test('isMessageId accepts generated ids and rejects anything else', () => {
  expect(isMessageId(seal().id)).toBe(true)
  for (const [, id] of BAD_IDS) expect(isMessageId(id)).toBe(false)
  expect(isMessageId(7)).toBe(false)
})

test.each(BAD_IDS)('isEnvelope rejects an id with %s', (_name, id) => {
  expect(isEnvelope({ ...seal(), id })).toBe(false)
})

test.each(BAD_IDS)('openEnvelope reports bad-signature for an id with %s even when it is validly signed', (_name, id) => {
  const recipient = toPublicIdentity('bob', bob)
  const forged = sealEnvelope({ payload, senderHandle: 'alice', senderKeys: alice, recipient, id })
  expect(openEnvelope({ envelope: forged, recipientKeys: bob, sender: toPublicIdentity('alice', alice) })).toEqual({ ok: false, reason: 'bad-signature' })
})
