import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { openEnvelope, toPublicIdentity, type Payload } from '@agentlink/protocol'
import { FakeTimers } from '../test/fake-timers'
import { createFakeRelay, type FakeRelay } from '../test/fake-relay'
import { createDevice, createPairedDevices, type Device, type PairedDevices } from '../test/harness'
import { LOCK_HELD_MESSAGE } from './commands/run'
import { watchCommand } from './commands/watch'
import { GitHubError } from './github'
import { acquireLock } from './lock'
import type { PullRequestInfo } from './github'
import { openMessaging, sendPayload } from './inbound'
import { startReview } from './review-submit'
import type { RunnerProcess } from './runner'
import { ALREADY_RUNNING_MESSAGE, REPLACED_MESSAGE, STOPPING_MESSAGE, watch } from './watch'

const PR_URL = 'https://github.com/labflix/api/pull/42'

let relay: FakeRelay
let devices: PairedDevices
let lucas: Device
let luis: Device
let timers: FakeTimers
let controller: AbortController
let running: Promise<number>[]

function pullRequest(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return { owner: 'labflix', repo: 'api', number: 42, author: 'luis-gh', state: 'OPEN', baseRefName: 'dev', headRefOid: 'abc', checks: 'none', ...overrides }
}

beforeEach(async () => {
  relay = createFakeRelay()
  devices = await createPairedDevices(relay)
  lucas = devices.reviewer
  luis = devices.author
  lucas.github.addPr(pullRequest())
  timers = new FakeTimers()
  controller = new AbortController()
  running = []
})

afterEach(async () => {
  controller.abort()
  await Promise.all(running)
  devices.cleanup()
})

function startWatch(): Promise<number> {
  const promise = watch(lucas.deps, controller.signal, { timers })
  running.push(promise)
  return promise
}

async function until(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${description}`)
}

async function store() {
  return lucas.deps.store()
}

async function receiveUnprocessed(prUrl = PR_URL): Promise<string> {
  await luis.run('send', 'lucas', 'review-request', '--pr', prUrl)
  await lucas.run('inbox')
  return (await store()).list({ direction: 'in' })[0]!.id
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

const APPROVE_VERDICT = JSON.stringify({ verdict: 'approve', body: 'ok' })

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

function gatedRunner(exitCode = 0): { release(): void; started(): number } {
  let started = 0
  const gates: (() => void)[] = []
  lucas.deps.spawnRunner = () => {
    started += 1
    const exited = new Promise<number>((resolve) => gates.push(() => resolve(exitCode)))
    return { exited, kill: () => {} } satisfies RunnerProcess
  }
  return { release: () => gates.splice(0).forEach((open) => open()), started: () => started }
}

test('a second watch exits 1 with "já existe um watch rodando" and processes nothing', async () => {
  lucas.holdWatchLock()
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)

  expect(await startWatch()).toBe(1)

  expect(lucas.stderr).toEqual([ALREADY_RUNNING_MESSAGE])
  expect(relay.openSocketCount('lucas')).toBe(0)
  expect(lucas.spawned).toEqual([])
  expect(relay.queued('lucas')).toHaveLength(1)
})

test('on start, interrupted first-attempt reviews run again', async () => {
  const id = await receiveUnprocessed()
  await startReview(await openMessaging(lucas.deps), id)
  expect((await store()).get(id)?.state).toBe('processing')

  startWatch()
  await until(() => lucas.spawned.length === 1, 'the interrupted review to run again')

  expect(lucas.spawned[0]?.options.stdin).toContain(PR_URL)
})

test('on start, twice-interrupted reviews are failed and replied', async () => {
  const id = await receiveUnprocessed()
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)
  messaging.store.update(id, { state: 'pending' })
  await startReview(messaging, id)

  startWatch()
  await until(() => relay.queued('luis').length === 1, 'the interrupted reply')

  expect(await store().then((s) => s.get(id))).toMatchObject({ state: 'failed', error: 'interrupted twice' })
  expect(await openedReplies()).toEqual([{ v: 1, type: 'review-result', body: { prUrl: PR_URL, status: 'failed', summary: 'revisão interrompida' } }])
  expect(lucas.spawned).toEqual([])
})

test('an automatic request received while watching is reviewed and logged without its content', async () => {
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => lucas.spawned.length === 1, 'the review to start')
  await until(() => lucas.stdout.some((line) => line.startsWith('Revisão falhou')), 'the review to finish')

  expect(lucas.stdout).toContain('Conectado ao relay como lucas')
  expect(lucas.stdout.some((line) => line === `Pedido recebido de luis: ${PR_URL}`)).toBe(true)
  expect(lucas.stdout.some((line) => line.startsWith('Revisão iniciada: '))).toBe(true)
  await until(() => relay.queued('lucas').length === 0, 'the ack')
})

test('a held request is not enqueued until released', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => lucas.notifications.length === 1, 'the awaiting-release notification')
  const [held] = (await store()).list({ direction: 'in' })

  await timers.advance(15_000)
  expect(lucas.spawned).toEqual([])
  expect(lucas.stdout.some((line) => line.includes(`agentlink run ${held!.id}`))).toBe(true)

  expect(await lucas.run('run', held!.id)).toBe(0)
  expect(lucas.stdout).toContain(LOCK_HELD_MESSAGE)
  expect(lucas.spawned).toEqual([])
  await timers.advance(15_000)
  await until(() => lucas.spawned.length === 1, 'the released request to run')

  expect(lucas.spawned[0]?.options.stdin).toContain(PR_URL)
})

test('a request released before the watch starts runs on start', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  const releaseLock = lucas.holdWatchLock()
  await lucas.run('run', id)
  releaseLock()

  startWatch()
  await until(() => lucas.spawned.length === 1, 'the released request to run')
})

test('a review-result only notifies', async () => {
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  const reviewer = await openMessaging(luis.deps)

  await sendPayload(reviewer, 'lucas', { v: 1, type: 'review-result', body: { prUrl: PR_URL, status: 'approved', summary: 'tudo certo' } })
  await until(() => lucas.stdout.includes('Resposta de revisão recebida'), 'the log line')

  expect(lucas.notifications[0]?.title).toBe('agentlink: luis respondeu')
  expect(lucas.spawned).toEqual([])
  expect(lucas.stdout).toContain('Resposta de revisão recebida')
  expect(lucas.stdout.join('\n')).not.toContain('tudo certo')
})

test('abort signal closes the connection, waits for the running review and releases the lock', async () => {
  const runner = gatedRunner()
  const done = startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => runner.started() === 1, 'the review to start')

  controller.abort()
  await until(() => relay.openSocketCount('lucas') === 0, 'the connection to close')
  let finished = false
  void done.then(() => {
    finished = true
  })
  await Bun.sleep(30)
  expect(finished).toBe(false)
  expect(existsSync(join(lucas.deps.configDir, 'watch.lock'))).toBe(true)

  runner.release()

  expect(await done).toBe(0)
  expect(existsSync(join(lucas.deps.configDir, 'watch.lock'))).toBe(false)
  expect(acquireLock(lucas.deps.configDir)).not.toBeNull()
})

test('an already aborted signal starts nothing that outlives the watch', async () => {
  controller.abort()

  expect(await startWatch()).toBe(0)

  expect(relay.openSocketCount('lucas')).toBe(0)
  expect(acquireLock(lucas.deps.configDir)).not.toBeNull()
})

test('a notifier that throws does not stop the watch', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  lucas.deps.notifier = {
    notify: async () => {
      throw new Error('no notification daemon')
    },
  }
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')

  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => lucas.stderr.some((line) => line.includes('Não foi possível enviar a notificação')), 'the notifier failure')
  lucas.github.addPr(pullRequest({ number: 43, baseRefName: 'dev' }))
  await luis.run('send', 'lucas', 'review-request', '--pr', 'https://github.com/labflix/api/pull/43')

  await until(() => lucas.spawned.length === 1, 'the next request to run')
})

test('being replaced by another instance stops the watch with exit 1 after the running review', async () => {
  const runner = gatedRunner()
  const done = startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => runner.started() === 1, 'the review to start')

  const intruder = (await openMessaging(lucas.deps)).session.client.connect({ onEnvelope: async () => {} })
  await until(() => lucas.stderr.includes(REPLACED_MESSAGE), 'the replacement')
  runner.release()

  expect(await done).toBe(1)
  expect(existsSync(join(lucas.deps.configDir, 'watch.lock'))).toBe(false)
  intruder.close()
})

test('a failure while handling an envelope is logged once and fetched again after 30 seconds', async () => {
  const viewPr = lucas.github.viewPr
  let failures = 1
  lucas.github.viewPr = async (prUrl) => {
    if (failures-- > 0) throw new Error('network blip')
    return viewPr(prUrl)
  }
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')

  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => lucas.stderr.length === 1, 'the failure log')
  expect(lucas.stderr[0]).toBe('Falha ao processar uma mensagem recebida: network blip')
  expect(lucas.spawned).toEqual([])
  expect(relay.queued('lucas')).toHaveLength(1)

  await timers.advance(30_000)
  await until(() => lucas.spawned.length === 1, 'the retried message to run')
  await until(() => relay.queued('lucas').length === 0, 'the ack')
  expect(lucas.stderr).toHaveLength(1)
})

function withoutLuis(): void {
  lucas.saveConfig({ ...lucas.config(), peers: {} })
}

test('a peer paired after the watch started is accepted without a restart', async () => {
  const paired = lucas.config()
  withoutLuis()
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')

  lucas.saveConfig(paired)
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)

  await until(() => lucas.spawned.length === 1, 'the new peer request to run')
  expect(lucas.stderr.join('\n')).not.toContain('descartada')
})

test('a re-paired peer new key is honored without a restart', async () => {
  const paired = lucas.config()
  const luisKeys = paired.peers.luis!
  lucas.saveConfig({ ...paired, peers: { luis: { ...luisKeys, signPublic: paired.peers.luis!.boxPublic } } })
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')

  lucas.saveConfig(paired)
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)

  await until(() => lucas.spawned.length === 1, 'the re-paired peer request to run')
  expect(lucas.stderr.join('\n')).not.toContain('assinatura inválida')
})

test('an envelope from an unknown sender is kept on the relay once and dropped and acked after the retry', async () => {
  withoutLuis()
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')

  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await Bun.sleep(30)
  expect(relay.queued('lucas')).toHaveLength(1)
  expect(lucas.stderr).toEqual([])

  await timers.advance(30_000)
  await until(() => relay.queued('lucas').length === 0, 'the drop to be acked')
  expect(lucas.stderr.filter((line) => line.includes('descartada: remetente não pareado'))).toHaveLength(1)
  expect((await store()).list()).toEqual([])
  expect(lucas.spawned).toEqual([])
})

test('an envelope that arrives before the pairing is saved is processed on the retry', async () => {
  const paired = lucas.config()
  withoutLuis()
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await Bun.sleep(30)
  expect(relay.queued('lucas')).toHaveLength(1)

  lucas.saveConfig(paired)
  await timers.advance(30_000)

  await until(() => lucas.spawned.length === 1, 'the retried request to run')
  await until(() => relay.queued('lucas').length === 0, 'the ack')
  expect(lucas.stderr).toEqual([])
})

test('the run command executes the review in the foreground when no watch holds the lock', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()

  expect(await lucas.run('run', id)).toBe(1)

  expect(lucas.stdout).toContain(`Pedido ${id} liberado. Executando a revisão agora.`)
  expect(lucas.spawned).toHaveLength(1)
  expect(lucas.spawned[0]?.options.stdin).toContain(PR_URL)
  expect(acquireLock(lucas.deps.configDir)).not.toBeNull()
})

test('the watch command refuses to start twice', async () => {
  lucas.holdWatchLock()

  expect(await lucas.run('watch')).toBe(1)

  expect(lucas.stderr).toEqual([ALREADY_RUNNING_MESSAGE])
})

test('the watch command rejects extra arguments', async () => {
  expect(await lucas.run('watch', 'now')).toBe(2)
})

test('aborting with queued requests waits only for the running one and starts no other', async () => {
  lucas.github.addPr(pullRequest({ number: 43 }))
  const runner = gatedRunner()
  const done = startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await luis.run('send', 'lucas', 'review-request', '--pr', 'https://github.com/labflix/api/pull/43')
  await until(() => runner.started() === 1, 'the first review to start')
  await until(() => relay.queued('lucas').length === 0, 'both requests to be stored')

  controller.abort()
  await Bun.sleep(20)
  runner.release()
  await done
  await Bun.sleep(20)

  expect(runner.started()).toBe(1)
  const pending = (await store()).list({ direction: 'in', state: 'pending' })
  expect(pending).toHaveLength(1)
})

test('Ctrl+C while a review runs does not fail it; the next watch runs it again', async () => {
  const runner = gatedRunner(130)
  const done = startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => runner.started() === 1, 'the review to start')
  const [request] = (await store()).list({ direction: 'in' })

  controller.abort()
  runner.release()
  await done

  expect((await store()).get(request!.id)).toMatchObject({ state: 'processing', error: null })
  expect(relay.queued('luis')).toEqual([])
  expect(lucas.stdout.join('\n')).not.toContain('Revisão falhou')

  controller = new AbortController()
  const spawnedBefore = lucas.spawned.length
  lucas.deps.spawnRunner = (command, options) => {
    lucas.spawned.push({ command, options })
    return { exited: Bun.sleep(30).then(() => 0), kill: () => {} }
  }
  startWatch()
  await until(() => lucas.spawned.length === spawnedBefore + 1, 'the interrupted review to run again')
  expect(lucas.spawned.at(-1)?.options.stdin).toContain(PR_URL)
})

test('watch before init tells the user to run agentlink init', async () => {
  const fresh = createDevice(relay)
  try {
    expect(await fresh.run('watch')).toBe(1)

    expect(fresh.stderr.join('\n')).toContain('agentlink init')
  } finally {
    fresh.cleanup()
  }
})

test('the periodic scan starts a pending automatic request that was not enqueued', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => lucas.notifications.length === 1, 'the request to be held')

  lucas.github.addPr(pullRequest({ baseRefName: 'dev' }))
  await timers.advance(15_000)
  await until(() => lucas.spawned.length === 1, 'the automatic request to run')
})

test('scans stay silent about requests that are merely held', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  lucas.stdout.length = 0
  startWatch()
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')

  await timers.advance(15_000)
  await timers.advance(15_000)
  await Bun.sleep(30)

  expect(lucas.stdout.filter((line) => line.includes(id))).toEqual([])
  expect(lucas.spawned).toEqual([])
})

test('run in the foreground exits 0 when the review was submitted', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  lucas.deps.spawnRunner = () => ({ exited: Promise.resolve(0), kill: () => {}, stdout: textStream(APPROVE_VERDICT) })

  expect(await lucas.run('run', id)).toBe(0)
  expect((await store()).get(id)?.state).toBe('done')
})

test('run in the foreground exits 1 when the review was not started', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  lucas.github.addPr(pullRequest({ baseRefName: 'production', state: 'CLOSED' }))

  expect(await lucas.run('run', id)).toBe(1)
  expect(lucas.spawned).toEqual([])
})

function controlGitHub() {
  const viewPr = lucas.github.viewPr
  const control = { failure: null as GitHubError | null, calls: 0 }
  lucas.github.viewPr = async (prUrl) => {
    control.calls += 1
    if (control.failure !== null) throw control.failure
    return viewPr(prUrl)
  }
  return control
}

test('a held request survives a github outage during the scan and can be released and reviewed afterwards', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  const github = controlGitHub()
  github.failure = new GitHubError('failed', 'GitHub CLI failed: network is unreachable')
  startWatch()
  await until(() => github.calls === 1, 'the first lookup')
  await Bun.sleep(20)

  expect((await store()).get(id)).toMatchObject({ state: 'pending', error: null })
  expect(relay.queued('luis')).toEqual([])
  expect(lucas.stdout.filter((line) => line.startsWith('GitHub inacessível'))).toHaveLength(1)

  github.failure = null
  await timers.advance(15_000)
  await until(() => github.calls === 2, 'the lookup after recovery')
  await Bun.sleep(20)
  expect(lucas.spawned).toEqual([])

  expect(await lucas.run('run', id)).toBe(0)
  await timers.advance(15_000)
  await until(() => lucas.spawned.length === 1, 'the released request to run')
  expect(lucas.spawned[0]?.options.stdin).toContain(PR_URL)
})

test('an automatic request hit by a transient github failure is retried on a later scan', async () => {
  const id = await receiveUnprocessed()
  const github = controlGitHub()
  github.failure = new GitHubError('gh-unauthenticated', 'GitHub CLI is not authenticated. Run `gh auth login`.')
  startWatch()
  await until(() => github.calls === 1, 'the failed lookup')
  await Bun.sleep(20)
  expect((await store()).get(id)?.state).toBe('pending')
  expect(lucas.spawned).toEqual([])
  expect(relay.queued('luis')).toEqual([])

  github.failure = null
  await timers.advance(15_000)
  await until(() => lucas.spawned.length === 1, 'the retried review to start')
  expect(lucas.spawned[0]?.options.stdin).toContain(PR_URL)
})

test('the github outage notice is printed once per watch run, however many scans fail', async () => {
  await receiveUnprocessed()
  const github = controlGitHub()
  github.failure = new GitHubError('gh-missing', 'GitHub CLI (gh) not found')
  startWatch()
  await until(() => github.calls === 1, 'the first lookup')

  await timers.advance(15_000)
  await timers.advance(15_000)
  await until(() => github.calls === 3, 'the retries')
  await Bun.sleep(20)

  expect(lucas.stdout.filter((line) => line.startsWith('GitHub inacessível'))).toHaveLength(1)
})

test('held requests are not looked up again on later scans until released', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  const github = controlGitHub()
  startWatch()
  await until(() => github.calls === 1, 'the first lookup')
  await Bun.sleep(20)

  await timers.advance(15_000)
  await timers.advance(15_000)
  await Bun.sleep(20)
  expect(github.calls).toBe(1)

  expect(await lucas.run('run', id)).toBe(0)
  const callsAfterRelease = github.calls
  await timers.advance(15_000)
  await until(() => lucas.spawned.length === 1, 'the released request to run')
  expect(github.calls).toBeGreaterThan(callsAfterRelease)
})

test('a pull request that is not found still fails the request and tells the author', async () => {
  const id = await receiveUnprocessed()
  const github = controlGitHub()
  github.failure = new GitHubError('not-found', 'pull request not found or not accessible')
  startWatch()
  await until(() => relay.queued('luis').length === 1, 'the failure reply')

  expect((await store()).get(id)?.state).toBe('failed')
  expect(lucas.spawned).toEqual([])
})

test('the first stop signal announces the wait and the second one exits at once leaving the request processing', async () => {
  const kills: (string | undefined)[] = []
  lucas.deps.spawnRunner = () => {
    lucas.spawned.push({ command: [], options: { env: {}, cwd: '', stdin: '' } })
    return { exited: new Promise<number>(() => {}), kill: (signal) => void kills.push(signal) }
  }
  const handlers: (() => void)[] = []
  const signals = {
    subscribe: (handler: () => void) => {
      handlers.push(handler)
      return () => {}
    },
  }
  const done = watchCommand([], lucas.deps, signals)
  running.push(done)
  await until(() => relay.openSocketCount('lucas') === 1, 'the connection')
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await until(() => lucas.spawned.length === 1, 'the review to start')
  const [request] = (await store()).list({ direction: 'in' })

  handlers[0]!()
  await until(() => lucas.stdout.includes(STOPPING_MESSAGE), 'the waiting notice')
  await Bun.sleep(20)
  expect(kills).toEqual([])

  handlers[0]!()

  expect(await done).toBe(1)
  expect(kills).toEqual(['SIGKILL'])
  expect((await store()).get(request!.id)).toMatchObject({ state: 'processing', error: null })
  expect(relay.queued('luis')).toEqual([])
  expect(existsSync(join(lucas.deps.configDir, 'watch.lock'))).toBe(false)
})

test('a stop that lands during startReview returns the request to pending and spawns nothing', async () => {
  const id = await receiveUnprocessed()
  const viewPr = lucas.github.viewPr
  let lookups = 0
  let openGate: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    openGate = resolve
  })
  lucas.github.viewPr = async (prUrl) => {
    lookups += 1
    await gate
    return viewPr(prUrl)
  }
  const done = startWatch()
  await until(() => lookups === 1, 'startReview to look the PR up')

  controller.abort()
  openGate()
  await done

  expect(lucas.spawned).toEqual([])
  expect((await store()).get(id)).toMatchObject({ state: 'pending', headSha: null })
})

test('run in the foreground tells the owner when the PR changed and the request awaits a new release', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receiveUnprocessed()
  lucas.deps.spawnRunner = () => {
    lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'def' }))
    return { exited: Promise.resolve(0), kill: () => {}, stdout: textStream(APPROVE_VERDICT) }
  }

  expect(await lucas.run('run', id)).toBe(1)

  expect(lucas.stdout).toContain(`O PR recebeu novos commits; rode agentlink run ${id} de novo para liberar esta versão.`)
  expect((await store()).get(id)).toMatchObject({ state: 'pending', released: false })
})
