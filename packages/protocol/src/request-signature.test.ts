import { expect, test } from 'bun:test'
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
