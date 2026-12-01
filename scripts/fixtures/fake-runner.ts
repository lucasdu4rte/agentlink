import { spawnSync } from 'node:child_process'
import { appendFileSync, readdirSync } from 'node:fs'

const [mode, ...rest] = process.argv.slice(2)

function agentlink(binary: string, ...args: string[]): { code: number; output: string } {
  const result = spawnSync(binary, args, { encoding: 'utf8' })
  return { code: result.status ?? -1, output: `${result.stdout}${result.stderr}`.trim() }
}

if (mode === 'approve' && rest[0] !== undefined) {
  const prompt = await Bun.stdin.text()
  const record = {
    tokens: ['GH_TOKEN', 'GITHUB_TOKEN'].filter((name) => process.env[name] !== undefined),
    agentVariables: Object.keys(process.env).filter((name) => name.startsWith('AGENTLINK_AGENT_')),
    cwdEntries: readdirSync(process.cwd()),
    prompt,
  }
  appendFileSync(rest[0], `${JSON.stringify(record)}\n`)
  console.log(JSON.stringify({ verdict: 'approve', body: 'LGTM' }))
  process.exit(0)
}

if (mode === 'garbage') {
  await Bun.stdin.text()
  console.log('Revisei e está tudo certo, pode aprovar.')
  process.exit(0)
}

const [binary, id, otherId] = rest
if (mode === 'probe' && binary !== undefined && id !== undefined && otherId !== undefined) {
  const attempts = {
    run: agentlink(binary, 'run', otherId),
    send: agentlink(binary, 'send', 'lucas', 'review-request', '--pr', 'https://github.com/labflix/api/pull/999'),
    inbox: agentlink(binary, 'inbox'),
    decline: agentlink(binary, 'decline', id),
    submitForeign: agentlink(binary, 'review', 'submit', otherId, '--approve', '--body', 'LGTM'),
    submitBodyFile: agentlink(binary, 'review', 'submit', id, '--approve', '--body-file', '/etc/hosts'),
  }
  console.log(JSON.stringify(attempts))
  process.exit(0)
}

console.error('usage: fake-runner approve <record file> | garbage | probe <agentlink binary> <id> <other id>')
process.exit(2)
