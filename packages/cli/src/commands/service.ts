import type { Deps } from '../deps'
import { UsageError } from '../errors'
import { defaultServiceHost, installService, uninstallService, type ServiceHost } from '../service'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink service (install | uninstall)'

export async function service(args: string[], deps: Deps, host: ServiceHost = defaultServiceHost()): Promise<void> {
  const { positionals } = parseCommand(args, {}, USAGE)
  const [action] = requirePositionals(positionals, 1, USAGE)
  if (action === 'install') return installService(deps, host)
  if (action === 'uninstall') return uninstallService(deps, host)
  throw new UsageError(USAGE)
}
