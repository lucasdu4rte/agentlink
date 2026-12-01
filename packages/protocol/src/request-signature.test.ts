import { expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { base64urlEncode, utf8Encode } from './encoding'
import { generateDeviceKeys, toPublicIdentity } from './keys'
import { signRequest, verifyRequest } from './request-signature'

const keys = generateDeviceKeys()
const { signPublic } = toPublicIdentity('alice', keys)
const now = new Date('2026-11-30T12:00:00.000Z')
const request = { method: 'POST', path: '/v1/messages', body: '{"a":1}' }

function signed(at: Date = now) {
  const headers = signRequest({ ...request, handle: 'alice', keys, now: at })
  return { timestamp: headers['x-agentlink-timestamp'], signature: headers['x-agentlink-signature'] }
}

const verify = (overrides: Partial<Parameters<typeof verifyRequest>[0]> = {}, at: Date = now) =>
  verifyRequest({ ...request, ...signed(), signPublic, now: at, ...overrides })

test('verifies a fresh signature', () => {
  expect(verify()).toEqual({ ok: true })
})

test('sets the handle and a millisecond timestamp header', () => {
  const headers = signRequest({ ...request, handle: 'alice', keys, now })
  expect(headers['x-agentlink-handle']).toBe('alice')
  expect(headers['x-agentlink-timestamp']).toBe(String(now.getTime()))
})

test('fails as bad-signature when method, path or body differ', () => {
  const bad = { ok: false, reason: 'bad-signature' } as const
  expect(verify({ method: 'GET' })).toEqual(bad)
  expect(verify({ path: '/v1/other' })).toEqual(bad)
  expect(verify({ body: '{"a":2}' })).toEqual(bad)
})

test('fails as bad-signature with another key or a malformed signature', () => {
  const bad = { ok: false, reason: 'bad-signature' } as const
  expect(verify({ signPublic: toPublicIdentity('eve', generateDeviceKeys()).signPublic })).toEqual(bad)
  expect(verify({ signature: '!!' })).toEqual(bad)
  expect(verify({ timestamp: 'abc' })).toEqual(bad)
})

test('fails as clock-skew when the timestamp is 61s old or 61s ahead', () => {
  const skew = { ok: false, reason: 'clock-skew' } as const
  expect(verify({}, new Date(now.getTime() + 61_000))).toEqual(skew)
  expect(verify({}, new Date(now.getTime() - 61_000))).toEqual(skew)
})

test('passes at exactly 60s', () => {
  expect(verify({}, new Date(now.getTime() + 60_000))).toEqual({ ok: true })
  expect(verify({}, new Date(now.getTime() - 60_000))).toEqual({ ok: true })
})

function signOver(timestamp: string): string {
  const bodyHash = bytesToHex(sha256(utf8Encode(request.body)))
  const message = utf8Encode(`agentlink/v1/req\n${request.method}\n${request.path}\n${timestamp}\n${bodyHash}`)
  return base64urlEncode(ed25519.sign(message, keys.signSecret))
}

test('manually signing the canonical timestamp verifies, so the helper matches the signer', () => {
  const timestamp = String(now.getTime())
  expect(verify({ timestamp, signature: signOver(timestamp) })).toEqual({ ok: true })
})

test('rejects timestamps that are not plain digits even when signed as sent', () => {
  const bad = { ok: false, reason: 'bad-signature' } as const
  const stamp = String(now.getTime())
  for (const timestamp of [` ${stamp}`, `${stamp} `, `+${stamp}`, `${stamp}.0`, `0x1`, '', `1e12`, `-${stamp}`]) {
    expect(verify({ timestamp, signature: signOver(timestamp) })).toEqual(bad)
  }
})

test('the signature is domain separated from other signed strings', () => {
  const timestamp = String(now.getTime())
  const bodyHash = bytesToHex(sha256(utf8Encode(request.body)))
  const bare = utf8Encode(`${request.method}\n${request.path}\n${timestamp}\n${bodyHash}`)
  const signature = base64urlEncode(ed25519.sign(bare, keys.signSecret))
  expect(verify({ timestamp, signature })).toEqual({ ok: false, reason: 'bad-signature' })
})
