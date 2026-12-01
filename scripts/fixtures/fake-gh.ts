import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const stateDir = process.env.FAKE_GH_DIR
if (stateDir === undefined) {
  console.error('FAKE_GH_DIR is not set')
  process.exit(2)
}

const CALLS_FILE = join(stateDir, 'calls.jsonl')
const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/

function record(call: Record<string, unknown>): void {
  appendFileSync(CALLS_FILE, `${JSON.stringify(call)}\n`)
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function viewPr(url: string | undefined): void {
  const match = url === undefined ? null : PR_URL.exec(url)
  if (url === undefined || match === null) fail('Could not resolve to a PullRequest')
  const [, owner, repo, number] = match
  const fixture = join(stateDir!, 'prs', `${number}.json`)
  if (!existsSync(fixture)) fail('Could not resolve to a PullRequest with the number')
  const pr = JSON.parse(readFileSync(fixture, 'utf8')) as Record<string, unknown>
  record({ kind: 'pr-view', url })
  console.log(JSON.stringify({ ...pr, number: Number(number), url: `https://github.com/${owner}/${repo}/pull/${number}`, author: { login: pr.author } }))
}

async function api(args: string[]): Promise<void> {
  const endpoint = args.find((arg) => arg.startsWith('repos/'))
  const body = JSON.parse(await Bun.stdin.text()) as Record<string, unknown>
  record({ kind: 'api', endpoint, ...body })
  console.log('{}')
}

const [command, subcommand, ...rest] = process.argv.slice(2)
if (command === 'auth' && subcommand === 'token') {
  record({ kind: 'auth-token' })
  console.log('fake-gh-token')
} else if (command === 'pr' && subcommand === 'view') {
  viewPr(rest[0])
} else if (command === 'api') {
  await api([subcommand ?? '', ...rest])
} else {
  record({ kind: 'unexpected', argv: process.argv.slice(2) })
  fail(`fake-gh: unsupported invocation: ${process.argv.slice(2).join(' ')}`)
}
