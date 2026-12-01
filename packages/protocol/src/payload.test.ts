import { expect, test } from 'bun:test'
import { parsePayload, SUMMARY_MAX_LENGTH, type Payload } from './payload'

const prUrl = 'https://github.com/labflix/api/pull/42'

function expectAccepted(value: unknown) {
  expect(parsePayload(value)).toEqual({ ok: true, payload: value as Payload })
}

test('accepts a review-request', () => {
  const value = { v: 1, type: 'review-request', body: { prUrl } }
  expectAccepted(value)
})

test('accepts a review-result with a summary at the limit', () => {
  const value = {
    v: 1,
    type: 'review-result',
    body: { prUrl, status: 'commented', summary: 'x'.repeat(SUMMARY_MAX_LENGTH) },
  }
  expectAccepted(value)
})

test('rejects a summary over 500 chars', () => {
  const value = {
    v: 1,
    type: 'review-result',
    body: { prUrl, status: 'approved', summary: 'x'.repeat(501) },
  }
  expect(parsePayload(value)).toEqual({ ok: false, reason: 'invalid-payload' })
})

test('unknown type and higher version are unsupported', () => {
  expect(parsePayload({ v: 1, type: 'chat', body: {} })).toEqual({ ok: false, reason: 'unsupported' })
  expect(parsePayload({ v: 2, type: 'review-request', body: {} })).toEqual({
    ok: false,
    reason: 'unsupported',
  })
})

test('rejects non-object values', () => {
  for (const value of [null, undefined, 'text', 42, [], { type: 'review-request' }]) {
    expect(parsePayload(value)).toEqual({ ok: false, reason: 'invalid-payload' })
  }
})

test('rejects a prUrl that parsePrUrl rejects, an unknown status and extra body keys', () => {
  const invalid = [
    { v: 1, type: 'review-request', body: { prUrl: 'https://gitlab.com/a/b/pull/1' } },
    { v: 1, type: 'review-request', body: {} },
    { v: 1, type: 'review-request', body: { prUrl, extra: true } },
    { v: 1, type: 'review-result', body: { prUrl, status: 'rejected', summary: 'ok' } },
    { v: 1, type: 'review-result', body: { prUrl, status: 'approved', summary: 7 } },
    { v: 1, type: 'review-result', body: { prUrl, status: 'approved', summary: 'ok', extra: 1 } },
    { v: 1, type: 'review-result', body: { prUrl: 'nope', status: 'approved', summary: 'ok' } },
  ]
  for (const value of invalid) {
    expect(parsePayload(value)).toEqual({ ok: false, reason: 'invalid-payload' })
  }
})

test('returns prUrl exactly as received', () => {
  const value = { v: 1, type: 'review-request', body: { prUrl: `${prUrl}/files` } }
  expectAccepted(value)
})
