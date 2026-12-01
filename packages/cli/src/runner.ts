import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_CONTEXT_ENV, AGENT_REQUEST_ENV } from './config'
import type { Deps } from './deps'
import { openMessaging, type Messaging } from './inbound'
import { failReview, incomingRequest, StartRefusedError, startReview } from './review-submit'

export const RUNNER_TIMEOUT_MS = 15 * 60 * 1000
const MAX_ATTEMPTS = 3

export interface RunnerProcess {
  exited: Promise<number>
  kill(): void
}

export interface SpawnOptions {
  env: Record<string, string>
  cwd: string
}

export type Spawn = (command: string[], options: SpawnOptions) => RunnerProcess

export interface QueueOptions {
  spawn?: Spawn
  timeoutMs?: number
}

const spawnProcess: Spawn = (command, options) => {
  const child = Bun.spawn(command, { env: options.env, cwd: options.cwd, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
  return { exited: child.exited, kill: () => child.kill() }
}

type RunResult = { kind: 'exited'; code: number } | { kind: 'timeout' } | { kind: 'spawn-error'; message: string }

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function runnerEnvironment(deps: Deps, id: string, token: string): Record<string, string> {
  const inherited = Object.entries(deps.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  return { ...Object.fromEntries(inherited), GH_TOKEN: token, [AGENT_CONTEXT_ENV]: '1', [AGENT_REQUEST_ENV]: id }
}

const SUMMARIES: Record<string, string> = {
  'PR keeps changing': 'o PR continuou recebendo commits durante a revisão',
  'runner timed out': 'o agente revisor excedeu o tempo limite',
}

function failureReason(outcome: RunResult): string {
  if (outcome.kind === 'exited') return `runner exited with code ${outcome.code}`
  if (outcome.kind === 'timeout') return 'runner timed out'
  return `runner could not start: ${outcome.message}`
}

export class ReviewQueue {
  private readonly waiting: string[] = []
  private readonly tracked = new Set<string>()
  private draining: Promise<void> | null = null
  private readonly spawn: Spawn
  private readonly timeoutMs: number

  constructor(
    private readonly deps: Deps,
    options: QueueOptions = {},
  ) {
    this.spawn = options.spawn ?? deps.spawnRunner ?? spawnProcess
    this.timeoutMs = options.timeoutMs ?? RUNNER_TIMEOUT_MS
  }

  enqueue(id: string): void {
    if (this.tracked.has(id)) return
    this.tracked.add(id)
    this.waiting.push(id)
    this.draining ??= this.drain()
  }

  idle(): Promise<void> {
    return this.draining ?? Promise.resolve()
  }

  private async drain(): Promise<void> {
    for (let id = this.waiting.shift(); id !== undefined; id = this.waiting.shift()) {
      const retry = await this.processSafely(id)
      this.tracked.delete(id)
      if (retry) this.enqueue(id)
    }
    this.draining = null
  }

  private async processSafely(id: string): Promise<boolean> {
    try {
      return await this.process(id)
    } catch (error) {
      this.deps.stderr(`Falha ao processar o pedido ${id}: ${describeError(error)}`)
      return false
    }
  }

  private async process(id: string): Promise<boolean> {
    const messaging = await openMessaging(this.deps)
    const started = await this.start(messaging, id)
    if (started === null) return false

    this.deps.stdout(`Revisão iniciada: ${id} (${started})`)
    const outcome = await this.execute(messaging, id)
    return this.settle(messaging, id, outcome)
  }

  private async start(messaging: Messaging, id: string): Promise<string | null> {
    try {
      return (await startReview(messaging, id)).prUrl
    } catch (error) {
      if (error instanceof StartRefusedError) {
        this.deps.stdout(`Revisão não iniciada: ${id} (${error.reason})`)
        return null
      }
      await this.failUnstarted(messaging, id, describeError(error))
      return null
    }
  }

  private async failUnstarted(messaging: Messaging, id: string, reason: string): Promise<void> {
    this.deps.stdout(`Revisão falhou: ${id} (${reason})`)
    try {
      await failReview(messaging, id, reason, reason)
    } catch (error) {
      this.deps.stderr(`Não foi possível avisar o autor sobre o pedido ${id}: ${describeError(error)}`)
      messaging.store.update(id, { state: 'failed', error: `${reason} (reply not delivered)` })
    }
  }

  private async execute(messaging: Messaging, id: string): Promise<RunResult> {
    const directory = await mkdtemp(join(tmpdir(), 'agentlink-review-'))
    try {
      const token = await this.deps.github.token()
      const command = messaging.session.config.runner.command.map((part) => part.replaceAll('{id}', id))
      return await this.runWithTimeout(command, { env: runnerEnvironment(this.deps, id, token), cwd: directory })
    } catch (error) {
      return { kind: 'spawn-error', message: describeError(error) }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  private async runWithTimeout(command: string[], options: SpawnOptions): Promise<RunResult> {
    const child = this.spawn(command, options)
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs)
    })
    try {
      const winner = await Promise.race([child.exited, expired])
      if (winner !== 'timeout') return { kind: 'exited', code: winner }
      child.kill()
      await child.exited.catch(() => 0)
      return { kind: 'timeout' }
    } finally {
      clearTimeout(timer)
    }
  }

  private async settle(messaging: Messaging, id: string, outcome: RunResult): Promise<boolean> {
    const { store } = messaging
    const current = incomingRequest(store.get(id))
    if (current?.state === 'processing') {
      await this.failProcessing(messaging, id, outcome)
      return false
    }
    if (current?.state !== 'pending') {
      this.deps.stdout(`Revisão concluída: ${id} (${current?.state ?? 'desconhecido'})`)
      return false
    }
    if (current.attempts < MAX_ATTEMPTS) {
      this.deps.stdout(`Revisão reiniciada: ${id} (voltou para a fila)`)
      return true
    }
    await this.failProcessing(messaging, id, outcome, 'PR keeps changing')
    return false
  }

  private async failProcessing(messaging: Messaging, id: string, outcome: RunResult, forcedReason?: string): Promise<void> {
    const { store } = messaging
    const reason = forcedReason ?? failureReason(outcome)
    const claimed = store.transition(id, 'processing', 'failed') || store.transition(id, 'pending', 'failed')
    if (!claimed) return
    this.deps.stdout(`Revisão falhou: ${id} (${reason})`)
    try {
      await failReview(messaging, id, reason, SUMMARIES[reason] ?? 'o agente revisor não concluiu a revisão')
    } catch (error) {
      this.deps.stderr(`Não foi possível avisar o autor sobre o pedido ${id}: ${describeError(error)}`)
      store.update(id, { error: `${reason} (reply not delivered)` })
    }
  }
}
