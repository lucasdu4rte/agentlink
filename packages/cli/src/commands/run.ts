import type { Deps } from '../deps'
import { CliError } from '../errors'
import { GitHubError } from '../github'
import { evaluateRequest } from '../policy'
import { incomingRequest } from '../review-submit'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink run <id>'

export async function run(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, USAGE)
  const [id] = requirePositionals(positionals, 1, USAGE) as [string]
  const store = await deps.store()
  const request = incomingRequest(store.get(id))
  if (request === null) throw new CliError(`Pedido de revisão ${id} não encontrado.`)
  if (request.state !== 'pending') throw new CliError(`O pedido ${id} não está pendente (estado: ${request.state}).`)

  let decision
  try {
    const pr = await deps.github.viewPr(request.payload.body.prUrl)
    decision = evaluateRequest({ config: deps.config.load(), peer: request.peer, pr })
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error
    throw new CliError(`Não foi possível consultar o PR: ${error.message}`)
  }
  if (decision.decision !== 'manual') throw new CliError(`O pedido ${id} não está aguardando liberação.`)

  store.update(id, { released: true })
  deps.stdout(`Pedido ${id} liberado. O watch vai iniciar a revisão.`)
}
