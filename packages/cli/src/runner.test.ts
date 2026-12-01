import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openEnvelope, toPublicIdentity, type Payload } from '@agentlink/protocol'
import { createFakeRelay, type FakeRelay } from '../test/fake-relay'
import { createPairedDevices, type Device, type PairedDevices } from '../test/harness'
import { DEFAULT_DIFF } from '../test/fake-github'
import { GitHubError, type PullRequestInfo } from './github'
import { RelayClient } from './relay-client'
import { AGENT_REVIEW_PREFIX } from './review-submit'
import { MAX_DIFF_BYTES } from './review-prompt'
import { ReviewQueue, STDERR_TAIL_BYTES, STDOUT_MAX_BYTES, type KillSignal, type RunnerProcess, type Spawn, type SpawnOptions } from './runner'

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

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

function immediateProcess(code: number): RunnerProcess {
  return { exited: Promise.resolve(code), kill: () => {} }
}

function printing(stdout: string, code = 0): RunnerProcess {
  return { exited: Promise.resolve(code), kill: () => {}, stdout: streamOf(stdout) }
}

const APPROVE_VERDICT = JSON.stringify({ verdict: 'approve', body: 'tudo certo' })
const COMMENT_VERDICT = JSON.stringify({ verdict: 'comment', body: '- falta um teste' })

function queueWith(spawn: Spawn, timeoutMs?: number): ReviewQueue {
  return new ReviewQueue(lucas.deps, { spawn, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
}

async function stored(id: string) {
  return (await lucas.deps.store()).get(id)
}

test('runs the configured command as is, in an empty temporary directory, with the prompt on stdin and no GitHub token', async () => {
  const id = await receive()
  lucas.saveConfig({ ...lucas.config(), runner: { command: ['agent', '--prompt', 'process {id}', "$& $' {id}"] } })
  Object.assign(lucas.deps.env, { GH_TOKEN: 'ghp_inherited', GITHUB_TOKEN: 'ghp_other', GH_ENTERPRISE_TOKEN: 'ghe', PATH: '/usr/bin', HOME: '/home/lucas' })
  let seen: { command: string[]; options: SpawnOptions; cwdEntries: string[] } | null = null
  const queue = queueWith((command, options) => {
    seen = { command, options, cwdEntries: readdirSync(options.cwd) }
    return printing(APPROVE_VERDICT)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(seen!.command).toEqual(['agent', '--prompt', 'process {id}', "$& $' {id}"])
  expect(seen!.options.env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/lucas' })
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'AGENTLINK_AGENT_CONTEXT', 'AGENTLINK_AGENT_REQUEST']) {
    expect(Object.keys(seen!.options.env)).not.toContain(name)
  }
  expect(JSON.stringify(seen!.options.env)).not.toContain('fake-token')
  expect(seen!.cwdEntries).toEqual([])
  expect(existsSync(seen!.options.cwd)).toBe(false)
  expect(seen!.options.stdin).toStartWith('Revise o pull request abaixo.')
  for (const data of [PR_URL, 'PR 42', 'Descrição do PR', DEFAULT_DIFF]) expect(seen!.options.stdin).toContain(data)
})

test('without a configured command the built-in claude command runs', async () => {
  const id = await receive()
  let command: string[] = []
  const queue = queueWith((spawned) => {
    command = spawned
    return printing(APPROVE_VERDICT)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(command.slice(0, 4)).toEqual(['claude', '-p', '--tools', ''])
})

test('each run uses a new random marker around the PR data', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const prompts: string[] = []
  const queue = queueWith((_command, options) => {
    prompts.push(options.stdin)
    return printing(COMMENT_VERDICT)
  })

  queue.enqueue(await receive())
  queue.enqueue(await receive(SECOND_PR_URL))
  await queue.idle()

  const markers = prompts.map((prompt) => /<<<DADOS-([0-9a-f]{32})\n/.exec(prompt)?.[1])
  expect(markers.every((marker) => marker !== undefined)).toBe(true)
  expect(markers[0]).not.toBe(markers[1])
})

test('runs one review at a time, in arrival order', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const first = await receive()
  const second = await receive(SECOND_PR_URL)
  const events: string[] = []
  let running = 0
  let peak = 0
  const queue = queueWith((_command, options) => {
    running += 1
    peak = Math.max(peak, running)
    events.push(`start ${options.stdin.includes(SECOND_PR_URL) ? 'second' : 'first'}`)
    const exited = Bun.sleep(15).then(() => {
      running -= 1
      return 0
    })
    return { exited, kill: () => {} }
  })

  queue.enqueue(first)
  queue.enqueue(second)
  await queue.idle()

  expect(events).toEqual(['start first', 'start second'])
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

test('a runner that exits with an error code fails the request and replies failed', async () => {
  const id = await receive()
  const queue = queueWith(() => printing(APPROVE_VERDICT, 7))

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'runner exited with code 7' })
  expect(lucas.github.reviews).toEqual([])
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'o agente revisor não concluiu a revisão' }])
  expect(lucas.stdout.join('\n')).toContain(`Revisão falhou: ${id} (o agente terminou com código 7)`)
})

test('an approve verdict is published by the CLI as APPROVE with the agent prefix, replied and marked done', async () => {
  const id = await receive()
  const queue = queueWith(() => printing(`\n${APPROVE_VERDICT}\n`))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.github.reviews).toEqual([{ pr: pullRequest(), event: 'APPROVE', body: `${AGENT_REVIEW_PREFIX} tudo certo` }])
  expect(await stored(id)).toMatchObject({ state: 'done', error: null })
  expect(resultBodies(await openedReplies()).map((body) => body.status)).toEqual(['approved'])
  expect(lucas.stdout.join('\n')).toContain(`Revisão concluída: ${id} (revisão enviada)`)
})

test('a comment verdict is published as COMMENT and never as REQUEST_CHANGES', async () => {
  const id = await receive()
  const queue = queueWith(() => printing('```json\n' + COMMENT_VERDICT + '\n```'))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.github.reviews).toEqual([{ pr: pullRequest(), event: 'COMMENT', body: '- falta um teste' }])
  expect(resultBodies(await openedReplies()).map((body) => body.status)).toEqual(['commented'])
})

test.each([
  ['no output', ''],
  ['plain text', 'Aprovado!'],
  ['text around the JSON', `Segue o resultado: ${APPROVE_VERDICT}`],
  ['a request_changes verdict', JSON.stringify({ verdict: 'request_changes', body: 'bloqueado' })],
  ['an empty body', JSON.stringify({ verdict: 'approve', body: '' })],
])('a runner that prints %s publishes nothing and replies failed with the format message', async (_name, output) => {
  const id = await receive()
  const queue = queueWith(() => printing(output))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.github.reviews).toEqual([])
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'unexpected reviewer output' })
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'resposta do revisor em formato inesperado' }])
  expect(lucas.stdout.join('\n')).toContain(`Revisão falhou: ${id} (resposta do revisor em formato inesperado)`)
})

test('more than 1 MB on stdout is a format error even when it holds a valid verdict', async () => {
  const id = await receive()
  const padded = `${' '.repeat(STDOUT_MAX_BYTES)}${APPROVE_VERDICT}`
  const queue = queueWith(() => printing(padded))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.github.reviews).toEqual([])
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'unexpected reviewer output' })
})

test('a diff larger than the limit is never sent to the runner and the request fails with a reply', async () => {
  const id = await receive()
  lucas.github.materials.set(PR_URL, { title: 't', body: 'b', diff: 'x'.repeat(MAX_DIFF_BYTES + 1) })
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return printing(APPROVE_VERDICT)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(0)
  expect(lucas.github.reviews).toEqual([])
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'diff too large for automatic review' })
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'diff grande demais para revisão automática' }])
})

test('a diff of exactly the limit is sent', async () => {
  const id = await receive()
  lucas.github.materials.set(PR_URL, { title: 't', body: 'b', diff: 'x'.repeat(MAX_DIFF_BYTES) })
  const queue = queueWith(() => printing(APPROVE_VERDICT))

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'done' })
})

test('when the PR material cannot be fetched the runner never starts and the request fails with a reply', async () => {
  const id = await receive()
  lucas.github.reviewMaterial = async () => {
    throw new GitHubError('failed', 'GitHub CLI failed: HTTP 406')
  }
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    return printing(APPROVE_VERDICT)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(starts).toBe(0)
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'could not fetch the pull request: GitHub CLI failed: HTTP 406' })
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'não foi possível obter o PR para revisão' }])
})

test('when publishing to GitHub fails the request fails with a reply instead of staying in processing', async () => {
  const id = await receive()
  lucas.github.submitReview = async () => {
    throw new GitHubError('failed', 'boom')
  }
  const queue = queueWith(() => printing(APPROVE_VERDICT))

  queue.enqueue(id)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'failed' })
  expect((await stored(id))?.error).toStartWith('could not publish the review:')
  expect(resultBodies(await openedReplies())).toEqual([{ prUrl: PR_URL, status: 'failed', summary: 'não foi possível publicar a revisão' }])
})

test('a verdict for a PR the policy now rejects publishes nothing', async () => {
  const id = await receive()
  const queue = queueWith(() => {
    lucas.github.addPr(pullRequest({ state: 'CLOSED' }))
    return printing(APPROVE_VERDICT)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.github.reviews).toEqual([])
  expect(await stored(id)).toMatchObject({ state: 'failed', error: 'o PR não está aberto' })
})

test('a stale review is retried twice and then failed', async () => {
  const id = await receive()
  let starts = 0
  const queue = queueWith(() => {
    starts += 1
    lucas.github.addPr(pullRequest({ headRefOid: `commit-${starts}` }))
    return printing(APPROVE_VERDICT)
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
    return printing(COMMENT_VERDICT)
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

test('gh-missing keeps that request pending without a reply and the next one still runs', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const first = await receive()
  const second = await receive(SECOND_PR_URL)
  const viewPr = lucas.github.viewPr
  lucas.github.viewPr = async (prUrl) => {
    if (prUrl === PR_URL) throw new GitHubError('gh-missing', 'gh is not installed')
    return viewPr(prUrl)
  }
  const started: string[] = []
  const queue = queueWith((_command, options) => {
    started.push(options.stdin.includes(SECOND_PR_URL) ? 'second' : 'first')
    return immediateProcess(0)
  })

  queue.enqueue(first)
  queue.enqueue(second)
  await queue.idle()

  expect(await stored(first)).toMatchObject({ state: 'pending', error: null })
  expect(started).toEqual(['second'])
  expect(resultBodies(await openedReplies()).map((body) => body.prUrl)).toEqual([SECOND_PR_URL])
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
    return printing(APPROVE_VERDICT)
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
  expect(lucas.stdout.join('\n')).toContain(`Revisão falhou: ${id} (resposta do revisor em formato inesperado)`)
})

test('a verdict the runner prints after stop is still published', async () => {
  const id = await receive()
  let finish: (code: number) => void = () => {}
  const exited = new Promise<number>((resolve) => {
    finish = resolve
  })
  const queue = queueWith(() => ({ exited, kill: () => {}, stdout: streamOf(APPROVE_VERDICT) }))

  queue.enqueue(id)
  await Bun.sleep(20)
  queue.stop()
  finish(0)
  await queue.idle()

  expect(await stored(id)).toMatchObject({ state: 'done' })
  expect(lucas.github.reviews).toHaveLength(1)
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

const AWAITING_YOU = { title: 'agentlink: revisão aguardando você', body: `luis pediu revisão de ${PR_URL}` }

test('a request retargeted to a manual branch after arriving asks the owner once, even across restarts', async () => {
  const id = await receive()
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  expect(lucas.notifications).toEqual([])

  for (let restart = 0; restart < 3; restart += 1) {
    const queue = queueWith(() => printing(APPROVE_VERDICT))
    queue.enqueue(id)
    await queue.idle()
  }

  expect(lucas.notifications).toEqual([AWAITING_YOU])
  expect(lucas.github.reviews).toEqual([])
  expect(await stored(id)).toMatchObject({ state: 'pending', releaseAsked: true })
})

test('a held request already announced on arrival is not announced again by the queue', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receive()
  expect(lucas.notifications).toEqual([AWAITING_YOU])

  const queue = queueWith(() => printing(APPROVE_VERDICT))
  queue.enqueue(id)
  await queue.idle()

  expect(lucas.notifications).toEqual([AWAITING_YOU])
})

test('a request released and then outdated by new commits asks the owner again, once', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receive()
  const releaseLock = lucas.holdWatchLock()
  expect(await lucas.run('run', id)).toBe(0)
  releaseLock()
  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'pushed' }))
  lucas.notifications.length = 0

  for (let restart = 0; restart < 2; restart += 1) {
    const queue = queueWith(() => printing(APPROVE_VERDICT))
    queue.enqueue(id)
    await queue.idle()
  }

  expect(lucas.notifications).toEqual([AWAITING_YOU])
})

test('a verdict that finds the PR retargeted to a manual branch asks the owner once and publishes nothing', async () => {
  const id = await receive()
  const queue = queueWith(() => {
    lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
    return printing(APPROVE_VERDICT)
  })

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.github.reviews).toEqual([])
  expect(lucas.notifications).toEqual([AWAITING_YOU])
  expect(await stored(id)).toMatchObject({ state: 'pending', released: false })
})

test('a policy refusal is described in Portuguese', async () => {
  const id = await receive()
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))
  const queue = queueWith(() => immediateProcess(0))

  queue.enqueue(id)
  await queue.idle()

  expect(lucas.stdout.join('\n')).toContain(`Revisão não iniciada: ${id} (o PR não está aberto)`)
})
