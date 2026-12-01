import type { Deps } from '../deps'
import { CliError } from '../errors'
import { parseCommand, requirePositionals } from './args'
import { openSession } from './session'

const USAGE = 'Uso: agentlink unpair <par>'

export async function unpair(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, USAGE)
  const [peerHandle] = requirePositionals(positionals, 1, USAGE) as [string]
  const session = await openSession(deps)
  if (!Object.hasOwn(session.config.peers, peerHandle)) throw new CliError(`${peerHandle} não está na lista de pares.`)

  await session.client.deletePeer(peerHandle)
  const { [peerHandle]: _removed, ...remaining } = session.config.peers
  deps.config.save({ ...session.config, peers: remaining })
  deps.stdout(`Pareamento com ${peerHandle} desfeito.`)
}
