import type { Deps } from '../deps'
import { CliError } from '../errors'
import { openMessaging } from '../inbound'
import { acquireLock } from '../lock'
import { describeReason, evaluateRequest } from '../policy'
import { fetchPullRequest, incomingRequest, rejectReview } from '../review-submit'
import { ReviewQueue } from '../runner'
import { parseCommand, requireMessageIdArgument } from './args'

const USAGE = 'Uso: agentlink run <id>'

export const LOCK_HELD_MESSAGE = 'Outro processo do agentlink está processando revisões; este pedido será iniciado por ele.'

export async function run(args: string[], deps: Deps): Promise<number> {
  const { positionals } = parseCommand(args, {}, USAGE)
  const id = requireMessageIdArgument(positionals, USAGE)
  const messaging = await openMessaging(deps)
  const { store, session } = messaging
  const request = incomingRequest(store.get(id))
  if (request === null) throw new CliError(`Pedido de revisão ${id} não encontrado.`)
  if (request.state !== 'pending') throw new CliError(`O pedido ${id} não está pendente (estado: ${request.state}).`)

  const pr = await fetchPullRequest(deps.github, request.payload.body.prUrl)
  const decision = evaluateRequest({ config: session.config, peer: request.peer, pr })
  if (decision.decision === 'reject') {
    await rejectReview(messaging, id, decision.reason)
    throw new CliError(`O pedido ${id} foi recusado: ${describeReason(decision.reason)}.`)
  }
  if (decision.decision !== 'manual') throw new CliError(`O pedido ${id} não está aguardando liberação.`)

  store.update(id, { released: true, releasedSha: pr.headRefOid, releaseAsked: false })
  const lock = acquireLock(deps.configDir)
  if (lock === null) {
    deps.stdout(`Pedido ${id} liberado.`)
    deps.stdout(LOCK_HELD_MESSAGE)
    return 0
  }
  try {
    deps.stdout(`Pedido ${id} liberado. Executando a revisão agora.`)
    const queue = new ReviewQueue(deps)
    queue.enqueue(id)
    await queue.idle()
  } finally {
    lock.release()
  }
  const finished = incomingRequest(store.get(id))
  if (finished?.state === 'done') return 0
  if (finished?.state === 'pending' && !finished.released) deps.stdout(`O PR recebeu novos commits; rode agentlink run ${id} de novo para liberar esta versão.`)
  return 1
}
