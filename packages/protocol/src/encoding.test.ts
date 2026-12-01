import { expect, test } from 'bun:test'
import { base64urlDecode, base64urlEncode } from './encoding'

test.each([0, 1, 2, 3, 4, 31, 32, 33])('round-trips %d bytes', (length) => {
  const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 250) % 256)
  expect(base64urlDecode(base64urlEncode(bytes))).toEqual(bytes)
})

test('matches the standard base64url alphabet without padding', () => {
  expect(base64urlEncode(Uint8Array.from([251, 255, 254]))).toBe('-__-')
  expect(base64urlEncode(Uint8Array.from([1, 2]))).toBe('AQI')
})

test.each(['A', 'AB+/', 'AB==', 'AQJ', 'a b c'])('rejects %s', (text) => {
  expect(base64urlDecode(text)).toBeNull()
})

test('rejects non-string input instead of throwing', () => {
  for (const value of [undefined, null, 42, {}, ['AQI']]) {
    expect(base64urlDecode(value as unknown as string)).toBeNull()
  }
})
