import type { Deps } from '../deps'
import { CliError } from '../errors'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink ack <id>'

export async function ack(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, USAGE)
  const [id] = requirePositionals(positionals, 1, USAGE) as [string]
  const store = await deps.store()
  if (store.get(id) === null) throw new CliError(`Mensagem ${id} não encontrada.`)
  store.update(id, { state: 'done' })
  deps.stdout(`Mensagem ${id} marcada como concluída.`)
}
