import { expect, test } from 'bun:test'
import { base64urlDecode } from './encoding'
import { fingerprint, generateDeviceKeys, HANDLE_PATTERN, toPublicIdentity } from './keys'

const a = toPublicIdentity('alice', generateDeviceKeys())
const b = toPublicIdentity('bob', generateDeviceKeys())

test('public identity exposes base64url public keys', () => {
  const keys = generateDeviceKeys()
  const identity = toPublicIdentity('alice', keys)
  expect(base64urlDecode(identity.signPublic)).toEqual(keys.signPublic)
  expect(base64urlDecode(identity.boxPublic)).toEqual(keys.boxPublic)
})

test('fingerprint is the same regardless of argument order', () => {
  expect(fingerprint(a, b)).toBe(fingerprint(b, a))
  expect(fingerprint(a, b)).toMatch(/^\d{4} \d{4} \d{4}$/)
})

test('fingerprint changes when either key changes', () => {
  const original = fingerprint(a, b)
  const other = toPublicIdentity('bob', generateDeviceKeys())
  expect(fingerprint(a, other)).not.toBe(original)
  expect(fingerprint({ ...a, boxPublic: b.boxPublic }, b)).not.toBe(original)
  expect(fingerprint({ ...a, signPublic: b.signPublic }, b)).not.toBe(original)
})

test('fingerprint is order independent when both handles are equal', () => {
  const first = toPublicIdentity('alice', generateDeviceKeys())
  const second = toPublicIdentity('alice', generateDeviceKeys())
  expect(fingerprint(first, second)).toBe(fingerprint(second, first))
})

test.each(['al', 'alice-01', 'a'.repeat(32)])('accepts handle %s', (handle) => {
  expect(HANDLE_PATTERN.test(handle)).toBe(true)
})

test.each(['a', 'Alice', 'al ice', 'a'.repeat(33), ''])('rejects handle "%s"', (handle) => {
  expect(HANDLE_PATTERN.test(handle)).toBe(false)
})
