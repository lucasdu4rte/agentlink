import type { Deps } from '../deps'
import { CliError } from '../errors'
import { openMessaging } from '../inbound'
import { DECLINED_ERROR, DECLINED_SUMMARY, failReview, incomingRequest } from '../review-submit'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink decline <id>'

export async function decline(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, USAGE)
  const [id] = requirePositionals(positionals, 1, USAGE) as [string]
  const messaging = await openMessaging(deps)
  const request = incomingRequest(messaging.store.get(id))
  if (request === null) throw new CliError(`Pedido de revisão ${id} não encontrado.`)
  if (request.state !== 'pending' && request.state !== 'processing') {
    throw new CliError(`O pedido ${id} já foi encerrado (estado: ${request.state}).`)
  }

  await failReview(messaging, id, DECLINED_ERROR, DECLINED_SUMMARY)
  deps.stdout(`Pedido ${id} recusado.`)
}
