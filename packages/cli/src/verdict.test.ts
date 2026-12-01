import { expect, test } from 'bun:test'
import { MAX_REVIEW_BODY_LENGTH, parseVerdict } from './verdict'

test('an approve verdict becomes an APPROVE review', () => {
  expect(parseVerdict('{"verdict":"approve","body":"tudo certo"}')).toEqual({ event: 'APPROVE', body: 'tudo certo' })
})

test('a comment verdict becomes a COMMENT review', () => {
  expect(parseVerdict('{"verdict":"comment","body":"- falta teste"}')).toEqual({ event: 'COMMENT', body: '- falta teste' })
})

test('surrounding whitespace is accepted', () => {
  expect(parseVerdict('\n\n  {"verdict":"approve","body":"ok"}  \n')).toEqual({ event: 'APPROVE', body: 'ok' })
})

test.each([
  ['a json fence', '```json\n{"verdict":"comment","body":"veja"}\n```'],
  ['a bare fence', '```\n{"verdict":"comment","body":"veja"}\n```'],
  ['a fence with surrounding whitespace', '\n```json\n  {"verdict":"comment","body":"veja"}  \n```\n'],
])('an object inside %s is accepted', (_name, output) => {
  expect(parseVerdict(output)).toEqual({ event: 'COMMENT', body: 'veja' })
})

test.each([
  ['empty output', ''],
  ['plain text', 'Aprovado, tudo certo.'],
  ['text before the object', 'Segue: {"verdict":"approve","body":"ok"}'],
  ['text after the object', '{"verdict":"approve","body":"ok"} pronto'],
  ['two objects', '{"verdict":"approve","body":"ok"}\n{"verdict":"comment","body":"x"}'],
  ['an unclosed fence', '```json\n{"verdict":"approve","body":"ok"}'],
  ['text after the fence', '```json\n{"verdict":"approve","body":"ok"}\n```\nobs'],
  ['invalid json', '{"verdict":"approve","body":"ok"'],
  ['an array', '[{"verdict":"approve","body":"ok"}]'],
  ['a json string', '"approve"'],
  ['null', 'null'],
  ['an unknown verdict', '{"verdict":"request_changes","body":"bloqueado"}'],
  ['an uppercase verdict', '{"verdict":"APPROVE","body":"ok"}'],
  ['a missing verdict', '{"body":"ok"}'],
  ['a missing body', '{"verdict":"approve"}'],
  ['a non-string body', '{"verdict":"approve","body":42}'],
  ['an empty body', '{"verdict":"approve","body":""}'],
  ['a blank body', '{"verdict":"comment","body":" \\n\\t "}'],
  ['an extra field', '{"verdict":"approve","body":"ok","event":"APPROVE"}'],
])('%s is rejected', (_name, output) => {
  expect(parseVerdict(output)).toBeNull()
})

test(`a body up to ${MAX_REVIEW_BODY_LENGTH} characters is accepted and a longer one is rejected`, () => {
  const verdict = (body: string) => JSON.stringify({ verdict: 'comment', body })

  expect(MAX_REVIEW_BODY_LENGTH).toBe(60_000)
  expect(parseVerdict(verdict('x'.repeat(MAX_REVIEW_BODY_LENGTH)))?.body).toHaveLength(MAX_REVIEW_BODY_LENGTH)
  expect(parseVerdict(verdict('x'.repeat(MAX_REVIEW_BODY_LENGTH + 1)))).toBeNull()
})
