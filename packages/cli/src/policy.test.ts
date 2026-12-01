import { describe, expect, test } from 'bun:test'
import { defaultConfig, type Config } from './config'
import type { PullRequestInfo } from './github'
import { describeReason, evaluateRequest, type RejectReason } from './policy'

function makeConfig(): Config {
  const config = defaultConfig('lucas', 'https://relay.example')
  config.github.allowedOrgs = ['labflix']
  config.peers.luis = { githubLogin: 'luis-gh', signPublic: 'sign', boxPublic: 'box' }
  return config
}

const pr: PullRequestInfo = {
  owner: 'labflix',
  repo: 'api',
  number: 42,
  author: 'luis-gh',
  state: 'OPEN',
  baseRefName: 'dev',
  headRefOid: 'abc',
  checks: 'none',
}

const evaluate = (override: Partial<PullRequestInfo> = {}, config = makeConfig(), peer = 'luis') =>
  evaluateRequest({ config, peer, pr: { ...pr, ...override } })

test('auto for an allowed PR to dev', () => expect(evaluate()).toEqual({ decision: 'auto' }))

test('manual for production', () => expect(evaluate({ baseRefName: 'production' })).toEqual({ decision: 'manual' }))

test('org comparison ignores case', () => expect(evaluate({ owner: 'LabFlix' })).toEqual({ decision: 'auto' }))

test('author comparison ignores case', () => expect(evaluate({ author: 'Luis-GH' })).toEqual({ decision: 'auto' }))

test.each<[Partial<PullRequestInfo>, RejectReason]>([
  [{ owner: 'other' }, 'org-not-allowed'],
  [{ author: 'someone-else' }, 'author-mismatch'],
  [{ state: 'MERGED' }, 'pr-not-open'],
  [{ state: 'CLOSED' }, 'pr-not-open'],
])('rejects %o as %s', (override, reason) => {
  expect(evaluate(override)).toEqual({ decision: 'reject', reason })
})

test('rejects an unknown peer', () => {
  expect(evaluate({}, makeConfig(), 'stranger')).toEqual({ decision: 'reject', reason: 'unknown-peer' })
  expect(evaluate({}, makeConfig(), 'constructor')).toEqual({ decision: 'reject', reason: 'unknown-peer' })
})

test('rejects when no organization is allowed', () => {
  const config = makeConfig()
  config.github.allowedOrgs = []
  expect(evaluate({}, config)).toEqual({ decision: 'reject', reason: 'org-not-allowed' })
})

test('mode ignore rejects as mode-ignore', () => {
  const config = makeConfig()
  config.modes.dev = 'ignore'
  expect(evaluate({}, config)).toEqual({ decision: 'reject', reason: 'mode-ignore' })
})

test('requireChecks rejects failing and pending, accepts passing and none', () => {
  const config = makeConfig()
  config.github.requireChecks = true
  expect(evaluate({ checks: 'failing' }, config)).toEqual({ decision: 'reject', reason: 'checks-not-passing' })
  expect(evaluate({ checks: 'pending' }, config)).toEqual({ decision: 'reject', reason: 'checks-not-passing' })
  expect(evaluate({ checks: 'passing' }, config)).toEqual({ decision: 'auto' })
  expect(evaluate({ checks: 'none' }, config)).toEqual({ decision: 'auto' })
})

test('failing checks are ignored when requireChecks is off', () => {
  expect(evaluate({ checks: 'failing' })).toEqual({ decision: 'auto' })
})

test('org and author are checked before mode', () => {
  expect(evaluate({ baseRefName: 'production', author: 'someone-else' })).toEqual({
    decision: 'reject',
    reason: 'author-mismatch',
  })
})

describe('describeReason', () => {
  test.each<[RejectReason, string]>([
    ['invalid-url', 'URL de PR inválida'],
    ['unknown-peer', 'remetente não é um par configurado'],
    ['org-not-allowed', 'repositório fora das organizações permitidas'],
    ['author-mismatch', 'autor do PR não é o par que enviou'],
    ['pr-not-open', 'o PR não está aberto'],
    ['mode-ignore', 'revisões para esta branch estão desativadas'],
    ['checks-not-passing', 'os checks do PR não estão passando'],
  ])('%s', (reason, text) => expect(describeReason(reason)).toBe(text))
})
