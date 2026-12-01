import type { Deps } from '../deps'
import { UsageError } from '../errors'
import { openMessaging } from '../inbound'
import { parseCommand, requirePositionals } from './args'
import { formatView, toView } from './messages-view'

const USAGE = 'Uso: agentlink history [--peer <par>] [--since <data ISO ou 7d ou 12h>] [--json]'
const RELATIVE_SINCE = /^(\d+)([dh])$/
const UNIT_MS = { d: 86_400_000, h: 3_600_000 }

function parseSince(text: string, now: Date): Date {
  const relative = RELATIVE_SINCE.exec(text)
  if (relative !== null) return new Date(now.getTime() - Number(relative[1]) * UNIT_MS[relative[2] as 'd' | 'h'])
  const absolute = new Date(text)
  if (Number.isNaN(absolute.getTime())) throw new UsageError(`Valor inválido para --since: ${text}\n${USAGE}`)
  return absolute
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
