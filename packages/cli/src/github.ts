import { parsePrUrl } from '@agentlink/protocol'

export type ChecksState = 'passing' | 'failing' | 'pending' | 'none'

export interface PullRequestInfo {
  owner: string
  repo: string
  number: number
  author: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  baseRefName: string
  headRefOid: string
  checks: ChecksState
}

export type GitHubErrorCode = 'gh-missing' | 'gh-unauthenticated' | 'not-found' | 'failed'

export class GitHubError extends Error {
  constructor(
    readonly code: GitHubErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'GitHubError'
  }
}

export interface ReviewMaterial {
  title: string
  body: string
  diff: string
}

export interface GitHub {
  viewPr(prUrl: string): Promise<PullRequestInfo>
  reviewMaterial(prUrl: string): Promise<ReviewMaterial>
  submitReview(input: { pr: PullRequestInfo; event: 'APPROVE' | 'COMMENT'; body: string }): Promise<void>
}

export interface ExecOptions {
  env?: Record<string, string>
  unsetEnv?: string[]
  input?: string
  timeoutMs?: number
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>

export interface GitHubOptions {
  ghUser?: string
  exec?: Exec
  ghBin?: string
  env?: NodeJS.ProcessEnv
}

const INHERITED_TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN']
const PR_FIELDS = 'author,state,baseRefName,headRefOid,statusCheckRollup,number,url'
const FAILED_RESULTS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'])
const PASSED_RESULTS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const PENDING_STATES = new Set(['PENDING', 'EXPECTED'])
const PR_STATES = new Set(['OPEN', 'CLOSED', 'MERGED'])

export const defaultExec: Exec = async (command, args, options = {}) => {
  const inherited = { ...Bun.env }
  for (const name of options.unsetEnv ?? []) delete inherited[name]
  const child = Bun.spawn([command, ...args], {
    env: { ...inherited, ...options.env },
    stdin: options.input === undefined ? 'ignore' : new TextEncoder().encode(options.input),
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: options.timeoutMs,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, stdout, stderr }
}

export function createGitHub(options: GitHubOptions = {}): GitHub {
  const exec = options.exec ?? defaultExec
  const ghBin = options.env?.AGENTLINK_GH_BIN || options.ghBin || 'gh'
  let cachedToken: Promise<string> | undefined

  async function run(args: string[], runOptions?: ExecOptions): Promise<ExecResult> {
    try {
      return await exec(ghBin, args, runOptions)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new GitHubError('gh-missing', 'GitHub CLI (gh) not found. Install it from https://cli.github.com')
      }
      throw new GitHubError('failed', 'could not run the GitHub CLI')
    }
  }

  async function fetchToken(): Promise<string> {
    const args = options.ghUser === undefined ? ['auth', 'token'] : ['auth', 'token', '--user', options.ghUser]
    const result = await run(args, { unsetEnv: INHERITED_TOKEN_VARIABLES })
    const token = result.stdout.trim()
    if (result.code !== 0 || token === '') {
      throw new GitHubError('gh-unauthenticated', 'GitHub CLI is not authenticated. Run `gh auth login`.')
    }
    return token
  }

  function token(): Promise<string> {
    cachedToken ??= fetchToken().catch((error) => {
      cachedToken = undefined
      throw error
    })
    return cachedToken
  }

  async function authenticated(args: string[], input?: string): Promise<string> {
    const secret = await token()
    const result = await run(args, { env: { GH_TOKEN: secret }, ...(input === undefined ? {} : { input }) })
    if (result.code === 0) return result.stdout
    throw classifyFailure(result.stderr.replaceAll(secret, '***'))
  }

  function requestedPr(prUrl: string) {
    const requested = parsePrUrl(prUrl)
    if (requested === null) throw new GitHubError('not-found', 'invalid pull request URL')
    return requested
  }

  async function viewPr(prUrl: string): Promise<PullRequestInfo> {
    const requested = requestedPr(prUrl)
    const stdout = await authenticated(['pr', 'view', requested.canonicalUrl, '--json', PR_FIELDS])
    return toPullRequestInfo(stdout, requested)
  }

  async function reviewMaterial(prUrl: string): Promise<ReviewMaterial> {
    const { canonicalUrl } = requestedPr(prUrl)
    const description = toDescription(await authenticated(['pr', 'view', canonicalUrl, '--json', 'title,body']))
    const diff = await authenticated(['pr', 'diff', canonicalUrl, '--color', 'never'])
    return { ...description, diff }
  }

  async function submitReview(input: { pr: PullRequestInfo; event: 'APPROVE' | 'COMMENT'; body: string }): Promise<void> {
    const { pr } = input
    const endpoint = `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/reviews`
    const payload = JSON.stringify({ event: input.event, body: input.body, commit_id: pr.headRefOid })
    await authenticated(['api', '--method', 'POST', endpoint, '--input', '-'], payload)
  }

  return { viewPr, reviewMaterial, submitReview }
}

function classifyFailure(stderr: string): GitHubError {
  const text = stderr.trim()
  const lower = text.toLowerCase()
  if (/not logged in|gh auth login|bad credentials|authentication/.test(lower)) {
    return new GitHubError('gh-unauthenticated', 'GitHub CLI is not authenticated. Run `gh auth login`.')
  }
  if (/could not resolve to a pullrequest|not found|http 404/.test(lower)) {
    return new GitHubError('not-found', 'pull request not found or not accessible')
  }
  return new GitHubError('failed', text === '' ? 'GitHub CLI failed' : `GitHub CLI failed: ${text}`)
}

function toDescription(stdout: string): Pick<ReviewMaterial, 'title' | 'body'> {
  const malformed = () => new GitHubError('failed', 'unexpected response from the GitHub CLI')
  let data: { title?: unknown; body?: unknown } | null
  try {
    data = JSON.parse(stdout) as { title?: unknown; body?: unknown } | null
  } catch {
    throw malformed()
  }
  if (typeof data?.title !== 'string' || typeof data.body !== 'string') throw malformed()
  return { title: data.title, body: data.body }
}

interface RequestedPr {
  owner: string
  repo: string
  number: number
}

function toPullRequestInfo(stdout: string, requested: RequestedPr): PullRequestInfo {
  const malformed = () => new GitHubError('failed', 'unexpected response from the GitHub CLI')
  let data: Record<string, unknown>
  try {
    data = JSON.parse(stdout) as Record<string, unknown>
  } catch {
    throw malformed()
  }
  if (typeof data !== 'object' || data === null) throw malformed()

  const returned = typeof data.url === 'string' ? parsePrUrl(data.url) : null
  const author = (data.author as { login?: unknown } | null | undefined)?.login
  if (returned === null || typeof author !== 'string') throw malformed()
  if (!sameRepository(returned, requested) || returned.number !== requested.number || data.number !== requested.number) {
    throw new GitHubError('failed', 'GitHub returned a different pull request than requested')
  }
  if (typeof data.state !== 'string' || !PR_STATES.has(data.state)) throw malformed()
  if (typeof data.baseRefName !== 'string' || typeof data.headRefOid !== 'string') throw malformed()

  return {
    owner: requested.owner,
    repo: requested.repo,
    number: requested.number,
    author,
    state: data.state as PullRequestInfo['state'],
    baseRefName: data.baseRefName,
    headRefOid: data.headRefOid,
    checks: summarizeChecks(data.statusCheckRollup),
  }
}

function sameRepository(a: RequestedPr, b: RequestedPr): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
}

type CheckItem = { status?: unknown; conclusion?: unknown; state?: unknown }

function summarizeChecks(rollup: unknown): ChecksState {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none'
  const outcomes = (rollup as CheckItem[]).map(outcomeOf)
  if (outcomes.includes('failing')) return 'failing'
  if (outcomes.includes('pending')) return 'pending'
  return 'passing'
}

function outcomeOf(item: CheckItem): 'passing' | 'failing' | 'pending' {
  const result = String(item.state ?? item.conclusion ?? '').toUpperCase()
  if (FAILED_RESULTS.has(result)) return 'failing'
  if (PASSED_RESULTS.has(result)) return 'passing'
  if (result === '' || PENDING_STATES.has(result)) return 'pending'
  return 'failing'
}
