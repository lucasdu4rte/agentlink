import { expect, test } from 'bun:test'
import { createGitHub, GitHubError, type Exec, type ExecResult, type PullRequestInfo } from './github'

interface Call {
  command: string
  args: string[]
  env?: Record<string, string>
  unsetEnv?: string[]
  input?: string
}

const URL = 'https://github.com/labflix/api/pull/42'
const TOKEN = 'gho_secrettoken'

function viewJson(override: Record<string, unknown> = {}): string {
  return JSON.stringify({
    author: { login: 'luis-gh' },
    state: 'OPEN',
    baseRefName: 'dev',
    headRefOid: 'abc',
    number: 42,
    url: URL,
    statusCheckRollup: [],
    ...override,
  })
}

function scripted(responder: (call: Call) => ExecResult | Error): { exec: Exec; calls: Call[] } {
  const calls: Call[] = []
  const exec: Exec = async (command, args, options) => {
    const call: Call = { command, args, ...options }
    calls.push(call)
    const outcome = responder(call)
    if (outcome instanceof Error) throw outcome
    return outcome
  }
  return { exec, calls }
}

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' })

function ghFake(prJson: string = viewJson()) {
  return scripted((call) => {
    if (call.args[0] === 'auth') return ok(`${TOKEN}\n`)
    if (call.args[0] === 'pr') return ok(prJson)
    return ok('{}')
  })
}

test('viewPr maps gh json to PullRequestInfo', async () => {
  const { exec, calls } = ghFake()
  const info = await createGitHub({ exec }).viewPr(`${URL}/files`)
  expect(info).toEqual({
    owner: 'labflix',
    repo: 'api',
    number: 42,
    author: 'luis-gh',
    state: 'OPEN',
    baseRefName: 'dev',
    headRefOid: 'abc',
    checks: 'none',
  })
  expect(calls[1]).toMatchObject({
    command: 'gh',
    args: ['pr', 'view', URL, '--json', 'author,state,baseRefName,headRefOid,statusCheckRollup,number,url'],
  })
})

test.each<[string, unknown[], PullRequestInfo['checks']]>([
  ['all passed', [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'SKIPPED' }], 'passing'],
  ['one failed', [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }], 'failing'],
  ['status context error', [{ state: 'ERROR' }], 'failing'],
  ['in progress', [{ status: 'IN_PROGRESS', conclusion: '' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }], 'pending'],
  ['pending status context', [{ state: 'PENDING' }], 'pending'],
  ['failure beats pending', [{ status: 'IN_PROGRESS', conclusion: '' }, { status: 'COMPLETED', conclusion: 'FAILURE' }], 'failing'],
  ['unknown conclusion is not trusted', [{ status: 'COMPLETED', conclusion: 'SOMETHING_NEW' }], 'failing'],
  ['empty', [], 'none'],
])('checks: %s', async (_name, rollup, expected) => {
  const { exec } = ghFake(viewJson({ statusCheckRollup: rollup }))
  expect((await createGitHub({ exec }).viewPr(URL)).checks).toBe(expected)
})

test('maps MERGED and CLOSED states', async () => {
  const merged = ghFake(viewJson({ state: 'MERGED' }))
  expect((await createGitHub({ exec: merged.exec }).viewPr(URL)).state).toBe('MERGED')
  const closed = ghFake(viewJson({ state: 'CLOSED' }))
  expect((await createGitHub({ exec: closed.exec }).viewPr(URL)).state).toBe('CLOSED')
})

test('the token lookup removes inherited GH_TOKEN and GITHUB_TOKEN so --user is honored', async () => {
  const { exec, calls } = ghFake()
  await createGitHub({ exec, ghUser: 'luoduarte' }).viewPr(URL)
  expect(calls[0]?.args).toEqual(['auth', 'token', '--user', 'luoduarte'])
  expect(calls[0]?.unsetEnv).toEqual(['GH_TOKEN', 'GITHUB_TOKEN'])
  expect(calls[1]?.unsetEnv).toBeUndefined()
})

test('an invalid URL is not-found and never reaches gh', async () => {
  const { exec, calls } = ghFake()
  const error = await createGitHub({ exec }).viewPr('https://evil.example/labflix/api/pull/42').catch((e) => e)
  expect(error).toBeInstanceOf(GitHubError)
  expect(error.code).toBe('not-found')
  expect(calls).toEqual([])
})

test.each([
  ['a renamed organization', { url: 'https://github.com/other-org/api/pull/42' }],
  ['a renamed repository', { url: 'https://github.com/labflix/other/pull/42' }],
  ['a different number', { number: 43, url: 'https://github.com/labflix/api/pull/43' }],
  ['a missing url', { url: undefined }],
])('%s fails instead of trusting the requested URL', async (_name, override) => {
  const { exec } = ghFake(viewJson(override))
  const error = await createGitHub({ exec }).viewPr(URL).catch((e) => e)
  expect(error).toBeInstanceOf(GitHubError)
  expect(error.code).toBe('failed')
})

test('owner casing differences between url and gh are tolerated', async () => {
  const { exec } = ghFake(viewJson({ url: 'https://github.com/LabFlix/API/pull/42' }))
  const info = await createGitHub({ exec }).viewPr(URL)
  expect(info.owner).toBe('labflix')
})

test('malformed gh output is a failed error', async () => {
  const { exec } = ghFake('not json')
  const error = await createGitHub({ exec }).viewPr(URL).catch((e) => e)
  expect(error.code).toBe('failed')
})

test('uses the token of the configured gh user', async () => {
  const { exec, calls } = ghFake()
  await createGitHub({ ghUser: 'luoduarte', exec }).viewPr(URL)
  expect(calls[0]).toMatchObject({ command: 'gh', args: ['auth', 'token', '--user', 'luoduarte'] })
  expect(calls[0]?.env).toBeUndefined()
  expect(calls[1]?.env).toEqual({ GH_TOKEN: TOKEN })
})

test('uses the default account when no gh user is configured', async () => {
  const { exec, calls } = ghFake()
  await createGitHub({ exec }).viewPr(URL)
  expect(calls[0]?.args).toEqual(['auth', 'token'])
})

test('the token is cached per instance', async () => {
  const { exec, calls } = ghFake()
  const github = createGitHub({ exec })
  await github.viewPr(URL)
  await github.viewPr(URL)
  expect(calls.filter((call) => call.args[0] === 'auth')).toHaveLength(1)
  expect(calls.filter((call) => call.args[0] === 'pr').map((call) => call.env)).toEqual([{ GH_TOKEN: TOKEN }, { GH_TOKEN: TOKEN }])
})

test('the GitHub client never hands out the token', () => {
  expect(Object.keys(createGitHub({ exec: ghFake().exec })).sort()).toEqual(['reviewMaterial', 'submitReview', 'viewPr'])
})

const DIFF = 'diff --git a/x.ts b/x.ts\n-old\n+new\n'

function materialFake(view: string = JSON.stringify({ title: 'Corrige x', body: 'Descrição' }), diff: ExecResult = ok(DIFF)) {
  return scripted((call) => {
    if (call.args[0] === 'auth') return ok(`${TOKEN}\n`)
    if (call.args[1] === 'view') return ok(view)
    return diff
  })
}

test('reviewMaterial reads the title and body with gh pr view and the diff with gh pr diff, on the canonical URL', async () => {
  const { exec, calls } = materialFake()

  expect(await createGitHub({ exec }).reviewMaterial(`${URL}/files`)).toEqual({ title: 'Corrige x', body: 'Descrição', diff: DIFF })

  expect(calls.slice(1).map((call) => call.args)).toEqual([
    ['pr', 'view', URL, '--json', 'title,body'],
    ['pr', 'diff', URL, '--color', 'never'],
  ])
  expect(calls.slice(1).map((call) => call.env)).toEqual([{ GH_TOKEN: TOKEN }, { GH_TOKEN: TOKEN }])
})

test('reviewMaterial accepts an empty description', async () => {
  const { exec } = materialFake(JSON.stringify({ title: 'Corrige x', body: '' }))

  expect((await createGitHub({ exec }).reviewMaterial(URL)).body).toBe('')
})

test.each([
  ['not json', 'oops'],
  ['a missing title', JSON.stringify({ body: 'x' })],
  ['a non-string body', JSON.stringify({ title: 'x', body: null })],
])('reviewMaterial with %s from gh pr view is a failed error', async (_name, view) => {
  const { exec } = materialFake(view)

  const error = await createGitHub({ exec }).reviewMaterial(URL).catch((e) => e)

  expect(error).toBeInstanceOf(GitHubError)
  expect(error.code).toBe('failed')
})

test('a failing gh pr diff is a GitHubError that never leaks the token', async () => {
  const { exec } = materialFake(undefined, { code: 1, stdout: '', stderr: `HTTP 406: diff too large ${TOKEN}` })

  const error = await createGitHub({ exec }).reviewMaterial(URL).catch((e) => e)

  expect(error).toBeInstanceOf(GitHubError)
  expect(error.code).toBe('failed')
  expect(error.message).not.toContain(TOKEN)
})

test('reviewMaterial of an invalid URL is not-found and never reaches gh', async () => {
  const { exec, calls } = materialFake()

  const error = await createGitHub({ exec }).reviewMaterial('https://evil.example/labflix/api/pull/42').catch((e) => e)

  expect(error.code).toBe('not-found')
  expect(calls).toEqual([])
})

test('the token never appears on a command line', async () => {
  const { exec, calls } = ghFake()
  const github = createGitHub({ exec })
  await github.viewPr(URL)
  await github.submitReview({ pr: await github.viewPr(URL), event: 'COMMENT', body: 'x' })
  expect(calls.flatMap((call) => call.args).join(' ')).not.toContain(TOKEN)
})

test('ENOENT becomes gh-missing', async () => {
  const { exec } = scripted(() => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }))
  const error = await createGitHub({ exec }).viewPr(URL).catch((e) => e)
  expect(error).toBeInstanceOf(GitHubError)
  expect(error.code).toBe('gh-missing')
})

test('"not logged in" stderr becomes gh-unauthenticated', async () => {
  const { exec } = scripted((call) =>
    call.args[0] === 'auth'
      ? ok(`${TOKEN}\n`)
      : { code: 4, stdout: '', stderr: 'You are not logged into any GitHub hosts. Run gh auth login to authenticate.' },
  )
  const error = await createGitHub({ exec }).viewPr(URL).catch((e) => e)
  expect(error.code).toBe('gh-unauthenticated')
})

test('a failing token command becomes gh-unauthenticated', async () => {
  const { exec } = scripted(() => ({ code: 1, stdout: '', stderr: 'no oauth token found' }))
  const error = await createGitHub({ ghUser: 'luoduarte', exec }).viewPr(URL).catch((e) => e)
  expect(error.code).toBe('gh-unauthenticated')
})

test('a missing pull request becomes not-found', async () => {
  const { exec } = scripted((call) =>
    call.args[0] === 'auth' ? ok(`${TOKEN}\n`) : { code: 1, stdout: '', stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 42.' },
  )
  const error = await createGitHub({ exec }).viewPr(URL).catch((e) => e)
  expect(error.code).toBe('not-found')
})

test('other failures are failed and never leak the token', async () => {
  const { exec } = scripted((call) =>
    call.args[0] === 'auth' ? ok(`${TOKEN}\n`) : { code: 1, stdout: '', stderr: `boom with ${TOKEN} inside` },
  )
  const error = await createGitHub({ exec }).viewPr(URL).catch((e) => e)
  expect(error.code).toBe('failed')
  expect(error.message).not.toContain(TOKEN)
})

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

test('submitReview posts event, body and commit_id of headRefOid', async () => {
  const { exec, calls } = ghFake()
  await createGitHub({ exec }).submitReview({ pr, event: 'APPROVE', body: '[review por agente] ok' })
  const call = calls[1]
  expect(call?.args).toEqual(['api', '--method', 'POST', 'repos/labflix/api/pulls/42/reviews', '--input', '-'])
  expect(call?.env).toEqual({ GH_TOKEN: TOKEN })
  expect(JSON.parse(call?.input ?? '')).toEqual({ event: 'APPROVE', body: '[review por agente] ok', commit_id: 'abc' })
})

test('the review body is never passed as a command line argument', async () => {
  const { exec, calls } = ghFake()
  const body = '--dangerous "quoted" $(rm -rf /)'
  await createGitHub({ exec }).submitReview({ pr, event: 'COMMENT', body })
  expect(calls.flatMap((call) => call.args).join('\n')).not.toContain('dangerous')
  expect(JSON.parse(calls[1]?.input ?? '').body).toBe(body)
})

test('AGENTLINK_GH_BIN overrides ghBin', async () => {
  const { exec, calls } = ghFake()
  await createGitHub({ ghBin: '/other/gh', exec, env: { AGENTLINK_GH_BIN: '/custom/gh' } }).viewPr(URL)
  expect(new Set(calls.map((call) => call.command))).toEqual(new Set(['/custom/gh']))
})

test('ghBin is used when the environment variable is unset', async () => {
  const { exec, calls } = ghFake()
  await createGitHub({ ghBin: '/other/gh', exec }).viewPr(URL)
  expect(calls[0]?.command).toBe('/other/gh')
})
