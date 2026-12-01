import type { Deps } from '../deps'
import { watch } from '../watch'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink watch'

export interface StopSignals {
  subscribe(handler: () => void): () => void
}

const processSignals: StopSignals = {
  subscribe(handler) {
    process.on('SIGINT', handler)
    process.on('SIGTERM', handler)
    return () => {
      process.off('SIGINT', handler)
      process.off('SIGTERM', handler)
    }
  },
}

export async function watchCommand(args: string[], deps: Deps, signals: StopSignals = processSignals): Promise<number> {
  const { positionals } = parseCommand(args, {}, USAGE)
  requirePositionals(positionals, 0, USAGE)
  const stop = new AbortController()
  const forceStop = new AbortController()
  const onSignal = () => (stop.signal.aborted ? forceStop.abort() : stop.abort())
  const unsubscribe = signals.subscribe(onSignal)
  try {
    return await watch(deps, stop.signal, { forceStop: forceStop.signal })
  } finally {
    unsubscribe()
  }
}
