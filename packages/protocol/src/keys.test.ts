import { expect, test } from 'bun:test'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64urlDecode, utf8Encode } from './encoding'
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
})

test('fingerprint is 30 digits in six groups of five', () => {
  expect(fingerprint(a, b)).toMatch(/^\d{5}( \d{5}){5}$/)
})

test('fingerprint is the last 30 decimal digits of the SHA-256 of both identities, zero padded', () => {
  const line = (identity: typeof a) => `${identity.handle}|${identity.signPublic}|${identity.boxPublic}`
  const [first, second] = [line(a), line(b)].sort()
  const digest = sha256(utf8Encode(`${first}\n${second}`))
  const value = digest.reduce((total, byte) => (total << 8n) | BigInt(byte), 0n)
  const digits = (value % 10n ** 30n).toString().padStart(30, '0')

  expect(fingerprint(a, b).replaceAll(' ', '')).toBe(digits)
})

test('fingerprints of many key pairs spread over the leading digit', () => {
  const leading = new Set(Array.from({ length: 200 }, () => fingerprint(a, toPublicIdentity('bob', generateDeviceKeys()))[0]))
  expect(leading.size).toBe(10)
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
