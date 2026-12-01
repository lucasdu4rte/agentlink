import type { Deps } from '../deps'
import { watch } from '../watch'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink watch'

export async function watchCommand(args: string[], deps: Deps): Promise<number> {
  const { positionals } = parseCommand(args, {}, USAGE)
  requirePositionals(positionals, 0, USAGE)
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGINT', abort)
  process.on('SIGTERM', abort)
  try {
    return await watch(deps, controller.signal)
  } finally {
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}
