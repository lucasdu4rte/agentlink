import type { Deps } from '../deps'
import { UsageError } from '../errors'
import { openMessaging } from '../inbound'
import { parseCommand, requirePositionals } from './args'
import { formatView, toView } from './messages-view'

const USAGE = 'Uso: agentlink history [--peer <par>] [--since <data ISO ou 7d ou 12h>] [--json]'
const RELATIVE_SINCE = /^(\d+)([dh])$/
const BARE_NUMBER = /^\d+$/
const UNIT_MS = { d: 86_400_000, h: 3_600_000 }

function parseSince(text: string, now: Date): Date {
  const invalid = () => new UsageError(`Valor inválido para --since: ${text}\n${USAGE}`)
  if (BARE_NUMBER.test(text)) throw invalid()
  const relative = RELATIVE_SINCE.exec(text)
  const since = relative === null ? new Date(text) : new Date(now.getTime() - Number(relative[1]) * UNIT_MS[relative[2] as 'd' | 'h'])
  if (Number.isNaN(since.getTime())) throw invalid()
  return since
}

export async function history(args: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseCommand(
    args,
    { peer: { type: 'string' }, since: { type: 'string' }, json: { type: 'boolean' } },
    USAGE,
  )
  requirePositionals(positionals, 0, USAGE)
  const since = values.since === undefined ? undefined : parseSince(values.since, deps.now())
  const { store } = await openMessaging(deps)

  const views = store.list({ ...(values.peer === undefined ? {} : { peer: values.peer }), ...(since === undefined ? {} : { since }) }).map(toView)
  if (values.json) deps.stdout(JSON.stringify(views, null, 2))
  else if (views.length === 0) deps.stdout('Nenhuma mensagem no histórico.')
  else for (const view of views) deps.stdout(formatView(view))
}
