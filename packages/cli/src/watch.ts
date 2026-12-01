import type { Envelope } from '@agentlink/protocol'
import type { Deps } from './deps'
import { handleEnvelope, openMessaging, sendResult, type InboundOutcome, type Messaging } from './inbound'
import { acquireLock } from './lock'
import type { Timers } from './relay-connection'
import { incomingRequest } from './review-submit'
import { ReviewQueue } from './runner'

export const RESCAN_INTERVAL_MS = 15_000
export const FETCH_RETRY_DELAY_MS = 30_000
export const ALREADY_RUNNING_MESSAGE = 'já existe um watch rodando'
export const REPLACED_MESSAGE = 'outra instância assumiu esta caixa de entrada'
const INTERRUPTED_SUMMARY = 'revisão interrompida'

export interface WatchOptions {
  timers?: Timers
  rescanIntervalMs?: number
  fetchRetryDelayMs?: number
}

const systemTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function describeOutcome(messaging: Messaging, outcome: InboundOutcome): string | null {
  const request = 'id' in outcome ? incomingRequest(messaging.store.get(outcome.id)) : null
  const origin = request === null ? '' : ` de ${request.peer}: ${request.payload.body.prUrl}`
  switch (outcome.kind) {
    case 'queued':
      return `Pedido recebido${origin}`
    case 'held':
      return `Pedido recebido${origin}. Aguardando liberação: agentlink run ${outcome.id}`
    case 'rejected':
    case 'failed':
      return `Pedido recusado (${outcome.id})`
    case 'result':
      return 'Resposta de revisão recebida'
    case 'unsupported':
      return 'Mensagem de tipo desconhecido guardada'
    default:
      return null
  }
}

function scanPending(messaging: Messaging, queue: ReviewQueue, scope: 'all' | 'released'): void {
  const oldestFirst = messaging.store.list({ direction: 'in', state: 'pending' }).reverse()
  for (const message of oldestFirst) {
    if (incomingRequest(message) === null) continue
    if (scope === 'released' && !message.released) continue
    queue.enqueue(message.id)
  }
}

async function replyInterrupted(messaging: Messaging, id: string): Promise<void> {
  try {
    await sendResult(messaging, id, 'failed', INTERRUPTED_SUMMARY)
  } catch (error) {
    messaging.deps.stderr(`Não foi possível avisar o autor sobre o pedido ${id}: ${describeError(error)}`)
  }
}

export async function watch(deps: Deps, signal: AbortSignal, options: WatchOptions = {}): Promise<number> {
  const lock = acquireLock(deps.configDir)
  if (lock === null) {
    deps.stderr(ALREADY_RUNNING_MESSAGE)
    return 1
  }
  try {
    return await runWatch(deps, signal, options)
  } finally {
    lock.release()
  }
}

async function runWatch(deps: Deps, signal: AbortSignal, options: WatchOptions): Promise<number> {
  const timers = options.timers ?? systemTimers
  const messaging = await openMessaging(deps)
  const { store, session } = messaging
  const queue = new ReviewQueue(deps)

  for (const id of store.recoverInterrupted().failed) await replyInterrupted(messaging, id)
  scanPending(messaging, queue, 'all')

  let exitCode = 0
  let stop: () => void = () => {}
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
  })

  const receive = async (envelope: Envelope): Promise<void> => {
    const outcome = await handleEnvelope(messaging, envelope)
    const line = describeOutcome(messaging, outcome)
    if (line !== null) deps.stdout(line)
    if (outcome.kind === 'queued') queue.enqueue(outcome.id)
  }

  let retryTimer: unknown = null
  const retryFetch = async () => {
    retryTimer = null
    try {
      for (const envelope of await session.client.fetchPending()) {
        await receive(envelope)
        await session.client.ack(envelope.id)
      }
    } catch (error) {
      reportFailure(error)
    }
  }
  const reportFailure = (error: unknown) => {
    deps.stderr(`Falha ao processar uma mensagem recebida: ${describeError(error)}`)
    if (retryTimer !== null || signal.aborted) return
    retryTimer = timers.setTimeout(() => void retryFetch(), options.fetchRetryDelayMs ?? FETCH_RETRY_DELAY_MS)
  }

  const connection = session.client.connect({
    onEnvelope: receive,
    onError: reportFailure,
    onStateChange: (state) => {
      if (state === 'connected') deps.stdout(`Conectado ao relay como ${session.config.handle}`)
      if (state === 'reconnecting') deps.stdout('Conexão com o relay perdida. Reconectando...')
      if (state !== 'replaced') return
      deps.stderr(REPLACED_MESSAGE)
      exitCode = 1
      stop()
    },
  })

  let rescanTimer: unknown = null
  const scheduleRescan = () => {
    rescanTimer = timers.setTimeout(() => {
      scanPending(messaging, queue, 'released')
      scheduleRescan()
    }, options.rescanIntervalMs ?? RESCAN_INTERVAL_MS)
  }
  scheduleRescan()

  if (signal.aborted) stop()
  signal.addEventListener('abort', stop, { once: true })
  await stopped

  signal.removeEventListener('abort', stop)
  connection.close()
  timers.clearTimeout(rescanTimer)
  if (retryTimer !== null) timers.clearTimeout(retryTimer)
  await queue.idle()
  deps.stdout('Watch encerrado')
  return exitCode
}
