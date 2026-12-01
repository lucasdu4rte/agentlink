import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openEnvelope, toPublicIdentity, type Payload } from '@agentlink/protocol'
import { createFakeRelay, type FakeRelay } from '../test/fake-relay'
import { createPairedDevices, type Device, type PairedDevices } from '../test/harness'
import { AGENT_CONTEXT_ENV, AGENT_REQUEST_ENV } from './config'
import { GitHubError, type PullRequestInfo } from './github'
import { openMessaging } from './inbound'
import { RelayClient } from './relay-client'
import { submitReview } from './review-submit'
import { ReviewQueue, STDERR_TAIL_BYTES, type KillSignal, type RunnerProcess, type Spawn, type SpawnOptions } from './runner'

const PR_URL = 'https://github.com/labflix/api/pull/42'
const SECOND_PR_URL = 'https://github.com/labflix/api/pull/43'

let relay: FakeRelay
let devices: PairedDevices
let lucas: Device
let luis: Device

function pullRequest(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return { owner: 'labflix', repo: 'api', number: 42, author: 'luis-gh', state: 'OPEN', baseRefName: 'dev', headRefOid: 'abc', checks: 'none', ...overrides }
}

beforeEach(async () => {
  relay = createFakeRelay()
  devices = await createPairedDevices(relay)
  lucas = devices.reviewer
  luis = devices.author
  lucas.github.addPr(pullRequest())
})

afterEach(() => devices.cleanup())

async function receive(prUrl = PR_URL): Promise<string> {
  const known = new Set((await lucas.deps.store()).list({ direction: 'in' }).map((message) => message.id))
  await luis.run('send', 'lucas', 'review-request', '--pr', prUrl)
  await lucas.run('inbox')
  return (await lucas.deps.store()).list({ direction: 'in' }).find((message) => !known.has(message.id))!.id
}

async function openedReplies(): Promise<Payload[]> {
  const sender = toPublicIdentity('lucas', (await lucas.deps.keys.load())!)
  const recipientKeys = (await luis.deps.keys.load())!
  return relay.queued('luis').map((envelope) => {
    const opened = openEnvelope({ envelope, recipientKeys, sender })
    if (!opened.ok) throw new Error(`could not open: ${opened.reason}`)
    return opened.payload
  })
}

function resultBodies(payloads: Payload[]) {
  return payloads.map((payload) => {
    if (payload.type !== 'review-result') throw new Error('expected a review-result')
    return payload.body
  })
}

function immediateProcess(code: number): RunnerProcess {
  return { exited: Promise.resolve(code), kill: () => {} }
}

function queueWith(spawn: Spawn, timeoutMs?: number): ReviewQueue {
  return new ReviewQueue(lucas.deps, { spawn, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
}

async function stored(id: string) {
  return (await lucas.deps.store()).get(id)
}

test('replaces {id} in the command and runs the agent confined with GH_TOKEN', async () => {
  const id = await receive()
  lucas.saveConfig({ ...lucas.config(), runner: { command: ['agent', '--prompt', 'process {id}', '--id={id}', '{id}{id}'] } })
  let seen: { command: string[]; options: SpawnOptions; cwdEntries: string[] } | null = null
  const queue = queueWith((command, options) => {
    seen = { command, options, cwdEntries: readdirSync(options.cwd) }
    return immediateProcess(0)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(seen!.command).toEqual(['agent', '--prompt', `process ${id}`, `--id=${id}`, `${id}${id}`])
  expect(seen!.options.env).toMatchObject({ GH_TOKEN: 'fake-token', [AGENT_CONTEXT_ENV]: '1', [AGENT_REQUEST_ENV]: id })
  expect(seen!.cwdEntries).toEqual([])
  expect(existsSync(seen!.options.cwd)).toBe(false)
})

test('runs one review at a time, in arrival order', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const first = await receive()
  const second = await receive(SECOND_PR_URL)
  const events: string[] = []
  let running = 0
  let peak = 0
  const queue = queueWith((command) => {
    const id = command[command.length - 1]!
    running += 1
    peak = Math.max(peak, running)
    events.push(`start ${id}`)
    const exited = Bun.sleep(15).then(() => {
      running -= 1
      return 0
    })
    return { exited, kill: () => {} }
  })
  lucas.saveConfig({ ...lucas.config(), runner: { command: ['agent', '{id}'] } })

  queue.enqueue(first)
  queue.enqueue(second)
  await queue.idle()

  expect(events).toEqual([`start ${first}`, `start ${second}`])
  expect(peak).toBe(1)
})

test('an id that is already queued or running is not queued twice', async () => {
  const id = await receive()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return { exited: Bun.sleep(10).then(() => 0), kill: () => {} }
  })

  queue.enqueue(id)
  queue.enqueue(id)
  await Bun.sleep(1)
  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(1)
})

test('a runner that exits without submitting fails the request and replies failed', async () => {
  const id = await receive()
  const queue = queueWith(() => immediateProcess(7))

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'runner exited with code 7' })
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'o agente revisor não concluiu a revisão' }])
  expect(lucas.stdout.join('\n')).toContain(`Revisão falhou: ${id} (o agente terminou com código 7)`)
})

test('a runner that submitted leaves the request done and sends nothing else', async () => {
  const id = await receive()
  const queue = queueWith(() => {
    const exited = openMessaging(lucas.deps)
      .then((messaging) => submitReview(messaging, { id, event: 'APPROVE', body: 'tudo certo' }))
      .then(() => 0)
    return { exited, kill: () => {} }
  })

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'done', error: null })
  expect(resultBodies(await openedReplies()).map((body) => body.status)).toEqual(['approved'])
  expect(lucas.stdout.join('\n')).toContain(`Revisão concluída: ${id} (revisão enviada)`)
})

test('a stale review is retried twice and then failed', async () => {
  const id = await receive()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    lucas.github.addPr(pullRequest({ headRefOid: `commit-${starts}` }))
    const exited = openMessaging(lucas.deps)
      .then((messaging) => submitReview(messaging, { id, event: 'APPROVE', body: 'ok' }))
      .then(() => 0)
    return { exited, kill: () => {} }
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(3)
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'PR keeps changing' })
  expect(lucas.github.reviews).toEqual([])
  expect(resultBodies(await openedReplies()).map((body) => body.status)).toEqual(['failed'])
})

test('a stale review that is fixed on the second try ends done', async () => {
  const id = await receive()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    if (starts === 1) lucas.github.addPr(pullRequest({ headRefOid: 'newer' }))
    const exited = openMessaging(lucas.deps)
      .then((messaging) => submitReview(messaging, { id, event: 'COMMENT', body: 'veja' }))
      .then(() => 0)
    return { exited, kill: () => {} }
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(2)
  expect(await stored(id)).toMatchObject({ state: 'done', attempts: 2 })
  expect(lucas.github.reviews).toHaveLength(1)
})

test('a runner that exceeds the timeout is killed and the request fails', async () => {
  const id = await receive()
  let killed = false
  const queue = queueWith(() => {
    let finish: (code: number) => void = () => {}
    const exited = new Promise<number>((resolve) => {
      finish = resolve
    })
    return {
      exited,
      kill: () => {
        killed = true
        finish(137)
      },
    }
  }, 20)

  queue.enqueue(id)
  await queue.idle()

  expect(killed).toBe(true)
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'runner timed out' })
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'o agente revisor excedeu o tempo limite' }])
})

test('gh-missing fails that request and the next one still runs', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const first = await receive()
  const second = await receive(SECOND_PR_URL)
  const viewPr = lucas.github.viewPr
  lucas.github.viewPr = async (prUrl) => {
    if (prUrl === PR_URL) throw new GitHubError('gh-missing', 'gh is not installed')
    return viewPr(prUrl)
  }
  const started: string[] = []
  const queue = queueWith((command) => {
    started.push(command[command.length - 1]!)
    return immediateProcess(0)
  })
  lucas.saveConfig({ ...lucas.config(), runner: { command: ['agent', '{id}'] } })

  queue.enqueue(first)
  queue.enqueue(second)
  await queue.idle()

  expect(await stored(first)).toMatchObject({ state: 'failed', error: 'Não foi possível consultar o PR: gh is not installed' })
  expect(started).toEqual([second])
  const [reply] = resultBodies(await openedReplies())
  expect(reply).toMatchObject({ prUrl: PR_URL, status: 'failed', summary: 'Não foi possível consultar o PR: gh is not installed' })
})

test('a spawn error (command not found) fails the request with a readable reason', async () => {
  const id = await receive()
  const queue = queueWith(() => {
    throw new Error('Executable not found in $PATH: "claude"')
  })

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'runner could not start: Executable not found in $PATH: "claude"' })
  expect(resultBodies(await openedReplies()).map((body) => body.status)).toEqual(['failed'])
})

test('a held request is left pending and nothing runs', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receive()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return immediateProcess(0)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(0)
  expect(await stored(id)).toMatchObject({ state: 'pending', released: false })
  expect(relay.queued('luis')).toEqual([])
})

test('a request the policy now rejects is failed by startReview and never runs', async () => {
  const id = await receive()
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return immediateProcess(0)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(0)
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'o PR não está aberto' })
})

test('a reply that cannot be delivered still marks the request failed locally', async () => {
  const id = await receive()
  lucas.deps.relay = (relayUrl, handle, keys) =>
    new RelayClient({
      relayUrl,
      handle,
      keys,
      fetch: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
    })
  const queue = queueWith(() => immediateProcess(1))

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'runner exited with code 1 (reply not delivered)' })
  expect(relay.queued('luis')).toEqual([])
})

function gatedProcess() {
  let finish: (code: number) => void = () => {}
  const exited = new Promise<number>((resolve) => {
    finish = resolve
  })
  return { process: { exited, kill: () => {} } satisfies RunnerProcess, finish }
}

async function insertRequest(id: string): Promise<void> {
  const store = await lucas.deps.store()
  store.insert({ id, direction: 'in', peer: 'luis', payload: { v: 1, type: 'review-request', body: { prUrl: PR_URL } }, state: 'pending' })
}

test('stop keeps queued requests pending, ignores later enqueues and waits only for the running one', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const first = await receive()
  const second = await receive(SECOND_PR_URL)
  const gate = gatedProcess()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return gate.process
  })

  queue.enqueue(first)
  queue.enqueue(second)
  await Bun.sleep(20)
  queue.stop()
  queue.enqueue(second)
  gate.finish(0)
  await queue.idle()
  queue.enqueue(second)
  await queue.idle()

  expect(starts).toBe(1)
  expect(await stored(second)).toMatchObject({ state: 'pending' })
})

test('a stale review is not re-queued after stop', async () => {
  const id = await receive()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    lucas.github.addPr(pullRequest({ headRefOid: `commit-${starts}` }))
    queue.stop()
    const exited = openMessaging(lucas.deps)
      .then((messaging) => submitReview(messaging, { id, event: 'APPROVE', body: 'ok' }))
      .then(() => 0)
    return { exited, kill: () => {} }
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(1)
  expect(await stored(id)).toMatchObject({ state: 'pending' })
  expect(relay.queued('luis')).toEqual([])
})

test('a runner interrupted by stop leaves the request for recovery without failing or replying', async () => {
  const id = await receive()
  const gate = gatedProcess()
  const queue = queueWith(() => gate.process)

  queue.enqueue(id)
  await Bun.sleep(20)
  queue.stop()
  gate.finish(130)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'processing', error: null })
  expect(relay.queued('luis')).toEqual([])
  expect(lucas.stdout.join('\n')).toContain(`Revisão interrompida: ${id}`)
  expect(lucas.stdout.join('\n')).not.toContain('Revisão falhou')

  expect((await lucas.deps.store()).recoverInterrupted()).toEqual({ requeued: [id], failed: [] })
  const next = queueWith(() => immediateProcess(0))
  next.enqueue(id)
  await next.idle()
  expect(lucas.stdout.join('\n')).toContain(`Revisão falhou: ${id} (o agente terminou com código 0)`)
})

test('a runner that ignores SIGTERM is killed with SIGKILL after the grace period', async () => {
  const id = await receive()
  const signals: (KillSignal | undefined)[] = []
  let finish: (code: number) => void = () => {}
  const exited = new Promise<number>((resolve) => {
    finish = resolve
  })
  const queue = new ReviewQueue(lucas.deps, {
    spawn: () => ({
      exited,
      kill: (signal) => {
        signals.push(signal)
        if (signal === 'SIGKILL') finish(137)
      },
    }),
    timeoutMs: 10,
    killGraceMs: 20,
    killWaitMs: 1000,
  })

  queue.enqueue(id)
  await queue.idle()

  expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'runner timed out' })
})

test('a runner that survives SIGKILL does not block the queue forever', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const first = await receive()
  const second = await receive(SECOND_PR_URL)
  const signals: (KillSignal | undefined)[] = []
  let starts = 0
  const queue = new ReviewQueue(lucas.deps, {
    spawn: () => {
      starts += 1
      if (starts === 2) return immediateProcess(0)
      return { exited: new Promise<number>(() => {}), kill: (signal) => void signals.push(signal) }
    },
    timeoutMs: 10,
    killGraceMs: 10,
    killWaitMs: 20,
  })

  queue.enqueue(first)
  queue.enqueue(second)
  await queue.idle()

  expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(starts).toBe(2)
  expect(await stored(first)).toMatchObject({ state: 'failed', error: 'runner timed out' })
  expect(lucas.stdout.join('\n')).toContain(`Revisão falhou: ${first} (o agente excedeu o tempo limite)`)
})

test.each([
  ['a newline', '01JTEST00000000000000000\nX'],
  ['a flag shape', '--dangerously-skip-permissions'],
  ['a replacement pattern', '$&$&$&$&$&$&$&$&$&$&$&$&$&'],
])('a stored request whose id has %s never reaches the runner', async (_name, id) => {
  await insertRequest(id)
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return immediateProcess(0)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(0)
  expect(await stored(id)).toMatchObject({ state: 'failed' })
})

test('the id is substituted literally, even when the surrounding text looks like a replacement pattern', async () => {
  const id = await receive()
  lucas.saveConfig({ ...lucas.config(), runner: { command: ['agent', "$& $' $` $1 {id}"] } })
  let seen: string[] = []
  const queue = queueWith((command) => {
    seen = command
    return immediateProcess(0)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(seen).toEqual(['agent', `$& $' $\` $1 ${id}`])
})

test('a temporary directory that cannot be created fails the request instead of leaving it processing', async () => {
  const id = await receive()
  const original = process.env.TMPDIR
  process.env.TMPDIR = join(lucas.deps.configDir, 'does', 'not', 'exist')
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return immediateProcess(0)
  })

  try {
    queue.enqueue(id)
    await queue.idle()
  } finally {
    if (original === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = original
  }

  expect(starts).toBe(0)
  expect(await stored(id)).toMatchObject({ state: 'failed' })
  expect((await stored(id))?.error).toStartWith('runner could not start:')
  expect(resultBodies(await openedReplies()).map((body) => body.status)).toEqual(['failed'])
})

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

test('keeps the last 4 KB of the runner stderr in a private log, overwritten on each run, and never prints it', async () => {
  const id = await receive()
  const noisy = `${'a'.repeat(STDERR_TAIL_BYTES)}SECRET-TAIL`
  const queue = queueWith(() => ({ exited: Promise.resolve(1), kill: () => {}, stderr: streamOf(noisy) }))

  queue.enqueue(id)
  await queue.idle()

  const path = join(lucas.deps.configDir, `runner-${id}.log`)
  const content = readFileSync(path, 'utf8')
  expect(content).toHaveLength(STDERR_TAIL_BYTES)
  expect(content.endsWith('SECRET-TAIL')).toBe(true)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect([...lucas.stdout, ...lucas.stderr].join('\n')).not.toContain('SECRET-TAIL')

  lucas.saveConfig({ ...lucas.config() })
  ;(await lucas.deps.store()).update(id, { state: 'pending' })
  const again = queueWith(() => ({ exited: Promise.resolve(1), kill: () => {}, stderr: streamOf('second run') }))
  again.enqueue(id)
  await again.idle()
  expect(readFileSync(path, 'utf8')).toBe('second run')
})

test('a held request is silent: no "not started" line', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receive()
  const queue = queueWith(() => immediateProcess(0))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.stdout.join('\n')).not.toContain('Revisão não iniciada')
})

test('a policy refusal is described in Portuguese', async () => {
  const id = await receive()
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))
  const queue = queueWith(() => immediateProcess(0))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.stdout.join('\n')).toContain(`Revisão não iniciada: ${id} (o PR não está aberto)`)
})
