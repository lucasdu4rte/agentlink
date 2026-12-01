import { expect, test } from 'bun:test'
import { isEnvelope, openEnvelope, sealEnvelope, type Envelope } from './envelope'
import { generateDeviceKeys, toPublicIdentity } from './keys'
import type { Payload } from './payload'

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
    payload, senderHandle: 'alice', senderKeys: alice, recipient: toPublicIdentity('bob', bob), id: 'custom-id', now,
  })
  expect(envelope).toMatchObject({ id: 'custom-id', from: 'alice', to: 'bob', sentAt: '2026-11-30T12:00:00.000Z' })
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
