import { readFileSync } from 'node:fs'
import { AGENT_CONTEXT_ENV, AGENT_REQUEST_ENV } from '../config'
import type { Deps } from '../deps'
import { CliError, UsageError } from '../errors'
import { openMessaging } from '../inbound'
import { describeRefusal, incomingRequest, submitReview } from '../review-submit'
import { parseCommand, requirePositionals } from './args'

const USAGE = `Uso: agentlink review submit <id> (--approve | --comment) (--body <texto> | --body-file <arquivo>)
     agentlink review show <id> [--json]`
const SUBMIT_USAGE = 'Uso: agentlink review submit <id> (--approve | --comment) (--body <texto> | --body-file <arquivo>)'
const SHOW_USAGE = 'Uso: agentlink review show <id> [--json]'

function readBody(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    throw new UsageError(`Não foi possível ler o arquivo do corpo: ${path}\n${SUBMIT_USAGE}`)
  }
}

const FOREIGN_REQUEST_MESSAGE = 'O agente revisor só pode atuar no pedido que recebeu.'

function assertAgentOwnsRequest(deps: Deps, id: string): void {
  if (deps.env[AGENT_CONTEXT_ENV] !== '1') return
  const assigned = deps.env[AGENT_REQUEST_ENV]
  if (assigned === undefined || assigned === '' || assigned !== id) throw new CliError(FOREIGN_REQUEST_MESSAGE)
}

async function submit(args: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseCommand(
    args,
    { approve: { type: 'boolean' }, comment: { type: 'boolean' }, body: { type: 'string' }, 'body-file': { type: 'string' } },
    SUBMIT_USAGE,
  )
  const [id] = requirePositionals(positionals, 1, SUBMIT_USAGE) as [string]
  assertAgentOwnsRequest(deps, id)
  if ([values.approve, values.comment].filter(Boolean).length !== 1) {
    throw new UsageError(`Informe exatamente um entre --approve e --comment.\n${SUBMIT_USAGE}`)
  }
  const bodyFile = values['body-file']
  if (bodyFile !== undefined && deps.env[AGENT_CONTEXT_ENV] === '1') {
    throw new CliError('O agente revisor deve usar --body; --body-file não é permitido.')
  }
  if ((values.body === undefined) === (bodyFile === undefined)) {
    throw new UsageError(`Informe exatamente um entre --body e --body-file.\n${SUBMIT_USAGE}`)
  }
  const body = values.body ?? readBody(bodyFile as string)

  const messaging = await openMessaging(deps)
  const outcome = await submitReview(messaging, { id, event: values.approve ? 'APPROVE' : 'COMMENT', body })
  if (outcome.kind === 'stale') {
    throw new CliError('Há commits novos no PR desde que a revisão começou. A revisão voltou para a fila e nada foi publicado.', 3)
  }
  if (outcome.kind === 'refused') throw new CliError(`Revisão recusada: ${describeRefusal(outcome.reason)}.`)
  const prUrl = incomingRequest(messaging.store.get(id))?.payload.body.prUrl ?? id
  deps.stdout(`Revisão ${outcome.status === 'approved' ? 'aprovada' : 'comentada'} publicada em ${prUrl}.`)
}

async function show(args: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseCommand(args, { json: { type: 'boolean' } }, SHOW_USAGE)
  const [id] = requirePositionals(positionals, 1, SHOW_USAGE) as [string]
  assertAgentOwnsRequest(deps, id)
  const request = incomingRequest((await deps.store()).get(id))
  if (request === null) throw new CliError(`Pedido de revisão ${id} não encontrado.`)

  const view = { id, peer: request.peer, prUrl: request.payload.body.prUrl, headSha: request.headSha, state: request.state }
  if (values.json) {
    deps.stdout(JSON.stringify(view, null, 2))
    return
  }
  deps.stdout(`PR: ${view.prUrl}`)
  deps.stdout(`Commit: ${view.headSha ?? '-'}`)
  deps.stdout(`Par: ${view.peer}`)
  deps.stdout(`Estado: ${view.state}`)
}

export async function review(args: string[], deps: Deps): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'submit') return submit(rest, deps)
  if (subcommand === 'show') return show(rest, deps)
  throw new UsageError(USAGE)
}
