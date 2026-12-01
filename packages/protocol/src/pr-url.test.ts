import { expect, test } from 'bun:test'
import { parsePrUrl } from './pr-url'

test('parses a canonical PR url', () => {
  expect(parsePrUrl('https://github.com/labflix/api/pull/42')).toEqual({
    owner: 'labflix',
    repo: 'api',
    number: 42,
    canonicalUrl: 'https://github.com/labflix/api/pull/42',
  })
})

test.each([
  'https://github.com/labflix/api/pull/42/files',
  'https://github.com/labflix/api/pull/42?diff=split',
  'https://github.com/labflix/api/pull/42#discussion_r1',
  'http://github.com/labflix/api/pull/42',
])('normalizes %s', (url) => {
  expect(parsePrUrl(url)?.canonicalUrl).toBe('https://github.com/labflix/api/pull/42')
})

test.each([
  'https://gitlab.com/labflix/api/pull/42',
  'https://github.com.evil.io/labflix/api/pull/42',
  'https://github.com/labflix/api/issues/42',
  'https://github.com/labflix/api/pull/0',
  'https://github.com/labflix/api/pull/abc',
  'https://github.com/labflix/api/pull/9007199254740993',
  'not a url',
])('rejects %s', (url) => expect(parsePrUrl(url)).toBeNull())

test('keeps owner casing but lowercases nothing else', () => {
  expect(parsePrUrl('https://github.com/LabFlix/api/pull/1')?.owner).toBe('LabFlix')
})
