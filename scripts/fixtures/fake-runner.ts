import { spawnSync } from 'node:child_process'

const [mode, binary, id, otherId] = process.argv.slice(2)
if (binary === undefined || id === undefined) {
  console.error('usage: fake-runner <approve|probe> <agentlink binary> <id> [other id]')
  process.exit(2)
}

function agentlink(...args: string[]): { code: number; output: string } {
  const result = spawnSync(binary!, args, { encoding: 'utf8' })
  return { code: result.status ?? -1, output: `${result.stdout}${result.stderr}`.trim() }
}

if (mode === 'approve') {
  process.exit(agentlink('review', 'submit', id, '--approve', '--body', 'LGTM').code)
}

if (mode === 'probe' && otherId !== undefined) {
  const attempts = {
    run: agentlink('run', otherId),
    send: agentlink('send', 'lucas', 'review-request', '--pr', 'https://github.com/labflix/api/pull/999'),
    inbox: agentlink('inbox'),
    decline: agentlink('decline', id),
    submitForeign: agentlink('review', 'submit', otherId, '--approve', '--body', 'LGTM'),
    submitBodyFile: agentlink('review', 'submit', id, '--approve', '--body-file', '/etc/hosts'),
  }
  console.log(JSON.stringify(attempts))
  process.exit(0)
}

console.error(`fake-runner: unknown mode ${mode}`)
process.exit(2)
