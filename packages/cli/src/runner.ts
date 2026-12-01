import { chmodSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMessageId } from '@agentlink/protocol'
import { AGENT_CONTEXT_ENV, AGENT_REQUEST_ENV } from './config'
import type { Deps } from './deps'
import { openMessaging, type Messaging } from './inbound'
import { PRIVATE_FILE_MODE } from './private-files'
import { describeStartRefusal, failReview, incomingRequest, StartRefusedError, startReview } from './review-submit'

export const RUNNER_TIMEOUT_MS = 15 * 60 * 1000
export const KILL_GRACE_MS = 5_000
export const KILL_WAIT_MS = 10_000
export const STDERR_TAIL_BYTES = 4096
const STDERR_DRAIN_MS = 250
const MAX_ATTEMPTS = 3

export type KillSignal = 'SIGTERM' | 'SIGKILL'

export interface RunnerProcess {
  exited: Promise<number>
  kill(signal?: KillSignal): void
  stderr?: ReadableStream<Uint8Array>
}

export interface SpawnOptions {
  env: Record<string, string>
  cwd: string
}

export type Spawn = (command: string[], options: SpawnOptions) => RunnerProcess

export interface QueueOptions {
  spawn?: Spawn
  timeoutMs?: number
  killGraceMs?: number
  killWaitMs?: number
}

function killProcessTree(child: Bun.Subprocess, signal: KillSignal): void {
  if (process.platform === 'win32') return child.kill(signal)
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}

const spawnProcess: Spawn = (command, options) => {
  const child = Bun.spawn(command, {
    env: options.env,
    cwd: options.cwd,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
    detached: true,
  })
  return { exited: child.exited, kill: (signal = 'SIGTERM') => killProcessTree(child, signal), stderr: child.stderr }
}

function keepLastBytes(previous: Uint8Array, chunk: Uint8Array): Uint8Array {
  const joined = new Uint8Array(previous.length + chunk.length)
  joined.set(previous)
  joined.set(chunk, previous.length)
  return joined.length <= STDERR_TAIL_BYTES ? joined : joined.slice(joined.length - STDERR_TAIL_BYTES)
}

interface StderrTail {
  current(): Uint8Array
  finished: Promise<void>
}

function collectStderrTail(stream: ReadableStream<Uint8Array>): StderrTail {
  let tail: Uint8Array = new Uint8Array(0)
  const finished = (async () => {
    try {
      for await (const chunk of stream) tail = keepLastBytes(tail, chunk)
    } catch {}
  })()
  return { current: () => tail, finished }
}

function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  const settled = promise.then(
    () => true as const,
    () => true as const,
  )
  return Promise.race([settled, expired]).finally(() => clearTimeout(timer))
}

type RunResult = { kind: 'exited'; code: number } | { kind: 'timeout' } | { kind: 'spawn-error'; message: string }

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function runnerEnvironment(deps: Deps, id: string, token: string): Record<string, string> {
  const inherited = Object.entries(deps.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  return { ...Object.fromEntries(inherited), GH_TOKEN: token, [AGENT_CONTEXT_ENV]: '1', [AGENT_REQUEST_ENV]: id }
}

interface Failure {
  stored: string
  shown: string
  summary: string
}

const GENERIC_SUMMARY = 'o agente revisor não concluiu a revisão'

const PR_KEEPS_CHANGING: Failure = {
  stored: 'PR keeps changing',
  shown: 'o PR continuou mudando durante a revisão',
  summary: 'o PR continuou recebendo commits durante a revisão',
}

function failureOf(outcome: RunResult): Failure {
  if (outcome.kind === 'exited') {
    return { stored: `runner exited with code ${outcome.code}`, shown: `o agente terminou com código ${outcome.code}`, summary: GENERIC_SUMMARY }
  }
  if (outcome.kind === 'timeout') {
    return { stored: 'runner timed out', shown: 'o agente excedeu o tempo limite', summary: 'o agente revisor excedeu o tempo limite' }
  }
  return { stored: `runner could not start: ${outcome.message}`, shown: `não foi possível iniciar o agente: ${outcome.message}`, summary: GENERIC_SUMMARY }
}

const STATE_TEXTS: Record<string, string> = {
  done: 'revisão enviada',
  failed: 'falhou',
  submitting: 'publicação interrompida',
}

function describeState(state: string | undefined): string {
  return state !== undefined && Object.hasOwn(STATE_TEXTS, state) ? STATE_TEXTS[state]! : 'estado desconhecido'
}

export class ReviewQueue {
  private readonly waiting: string[] = []
  private readonly tracked = new Set<string>()
  private draining: Promise<void> | null = null
  private stopped = false
  private current: RunnerProcess | null = null
  private readonly awaitingRelease = new Set<string>()
  private githubWarningShown = false
  private readonly spawn: Spawn
  private readonly timeoutMs: number
  private readonly killGraceMs: number
  private readonly killWaitMs: number

  constructor(
    private readonly deps: Deps,
    options: QueueOptions = {},
  ) {
    this.spawn = options.spawn ?? deps.spawnRunner ?? spawnProcess
    this.timeoutMs = options.timeoutMs ?? RUNNER_TIMEOUT_MS
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS
    this.killWaitMs = options.killWaitMs ?? KILL_WAIT_MS
  }

  enqueue(id: string): void {
    if (this.stopped || this.tracked.has(id)) return
    this.tracked.add(id)
    this.waiting.push(id)
    this.draining ??= this.drain()
  }

  isRunning(): boolean {
    return this.current !== null
  }

  killRunning(): void {
    this.current?.kill('SIGKILL')
  }

  isWaitingForRelease(request: { id: string; released: boolean }): boolean {
    if (!this.awaitingRelease.has(request.id)) return false
    if (!request.released) return true
    this.awaitingRelease.delete(request.id)
    return false
  }

  stop(): void {
    this.stopped = true
    this.waiting.length = 0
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
    if (this.stopped) return false
    const messaging = await openMessaging(this.deps)
    const started = await this.start(messaging, id)
    if (started === null) return false

    this.deps.stdout(`Revisão iniciada: ${id} (${started})`)
    const outcome = await this.execute(messaging, id)
    return this.settle(messaging, id, outcome)
  }

  private async start(messaging: Messaging, id: string): Promise<string | null> {
    try {
      const { prUrl } = await startReview(messaging, id)
      if (!this.stopped) return prUrl
      this.returnToPending(messaging, id)
      return null
    } catch (error) {
      if (error instanceof StartRefusedError) {
        this.reportRefusal(id, error)
        return null
      }
      await this.failUnstarted(messaging, id, describeError(error))
      return null
    }
  }

  private returnToPending(messaging: Messaging, id: string): void {
    const { store } = messaging
    if (!store.transition(id, 'processing', 'pending')) return
    store.update(id, { headSha: null })
    this.deps.stdout(`Revisão adiada: ${id} (continua na fila)`)
  }

  private reportRefusal(id: string, error: StartRefusedError): void {
    if (error.reason === 'not-released') {
      this.awaitingRelease.add(id)
      return
    }
    if (error.reason === 'github-unavailable') {
      this.warnGitHubUnavailable()
      return
    }
    this.deps.stdout(`Revisão não iniciada: ${id} (${describeStartRefusal(error.reason)})`)
  }

  private warnGitHubUnavailable(): void {
    if (this.githubWarningShown) return
    this.githubWarningShown = true
    this.deps.stdout('GitHub inacessível no momento; as revisões pendentes serão tentadas de novo.')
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
    try {
      return await this.executeInTemporaryDirectory(messaging, id)
    } catch (error) {
      return { kind: 'spawn-error', message: describeError(error) }
    }
  }

  private async executeInTemporaryDirectory(messaging: Messaging, id: string): Promise<RunResult> {
    if (!isMessageId(id)) throw new Error('refusing to start a runner for an invalid message id')
    const directory = await mkdtemp(join(tmpdir(), 'agentlink-review-'))
    try {
      const token = await this.deps.github.token()
      const command = messaging.session.config.runner.command.map((part) => part.replaceAll('{id}', () => id))
      return await this.runWithTimeout(id, command, { env: runnerEnvironment(this.deps, id, token), cwd: directory })
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async runWithTimeout(id: string, command: string[], options: SpawnOptions): Promise<RunResult> {
    const child = this.spawn(command, options)
    this.current = child
    const stderr = child.stderr === undefined ? null : collectStderrTail(child.stderr)
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs)
    })
    try {
      const winner = await Promise.race([child.exited, expired])
      if (winner !== 'timeout') return { kind: 'exited', code: winner }
      await this.terminate(child)
      return { kind: 'timeout' }
    } finally {
      clearTimeout(timer)
      this.current = null
      if (stderr !== null) await this.keepStderr(id, stderr)
    }
  }

  private async terminate(child: RunnerProcess): Promise<void> {
    child.kill('SIGTERM')
    if (await settledWithin(child.exited, this.killGraceMs)) return
    child.kill('SIGKILL')
    await settledWithin(child.exited, this.killWaitMs)
  }

  private async keepStderr(id: string, stderr: StderrTail): Promise<void> {
    await settledWithin(stderr.finished, STDERR_DRAIN_MS)
    const path = join(this.deps.configDir, `runner-${id}.log`)
    try {
      writeFileSync(path, stderr.current(), { mode: PRIVATE_FILE_MODE })
      chmodSync(path, PRIVATE_FILE_MODE)
    } catch (error) {
      this.deps.stderr(`Não foi possível guardar o log do agente do pedido ${id}: ${describeError(error)}`)
    }
  }

  private async settle(messaging: Messaging, id: string, outcome: RunResult): Promise<boolean> {
    const { store } = messaging
    const current = incomingRequest(store.get(id))
    if (current?.state === 'processing') return this.settleUnfinished(messaging, id, outcome)
    if (current?.state !== 'pending') {
      this.deps.stdout(`Revisão concluída: ${id} (${describeState(current?.state)})`)
      return false
    }
    if (this.stopped) {
      this.deps.stdout(`Revisão adiada: ${id} (continua na fila)`)
      return false
    }
    if (current.attempts < MAX_ATTEMPTS) {
      this.deps.stdout(`Revisão reiniciada: ${id} (voltou para a fila)`)
      return true
    }
    await this.failProcessing(messaging, id, PR_KEEPS_CHANGING)
    return false
  }

  private async settleUnfinished(messaging: Messaging, id: string, outcome: RunResult): Promise<boolean> {
    if (this.stopped && outcome.kind === 'exited') {
      this.deps.stdout(`Revisão interrompida: ${id} (será retomada na próxima execução)`)
      return false
    }
    await this.failProcessing(messaging, id, failureOf(outcome))
    return false
  }

  private async failProcessing(messaging: Messaging, id: string, failure: Failure): Promise<void> {
    const { store } = messaging
    const claimed = store.transition(id, 'processing', 'failed') || store.transition(id, 'pending', 'failed')
    if (!claimed) return
    this.deps.stdout(`Revisão falhou: ${id} (${failure.shown})`)
    try {
      await failReview(messaging, id, failure.stored, failure.summary)
    } catch (error) {
      this.deps.stderr(`Não foi possível avisar o autor sobre o pedido ${id}: ${describeError(error)}`)
      store.update(id, { error: `${failure.stored} (reply not delivered)` })
    }
  }
}
