import { afterEach, beforeEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openEnvelope, toPublicIdentity, type Payload } from '@agentlink/protocol'
import { createFakeRelay, type FakeRelay } from '../test/fake-relay'
import { createPairedDevices, RELAY_URL, type Device, type PairedDevices } from '../test/harness'
import { CliError } from './errors'
import { GitHubError, type PullRequestInfo } from './github'
import { LOCK_HELD_MESSAGE } from './commands/run'
import { openMessaging, type Messaging } from './inbound'
import { RelayClient } from './relay-client'
import { ReviewQueue } from './runner'
import { AGENT_REVIEW_PREFIX, StartRefusedError, startReview, submitReview } from './review-submit'

const PR_URL = 'https://github.com/labflix/api/pull/42'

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

async function receivedRequest(): Promise<string> {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await lucas.run('inbox')
  const [stored] = (await lucas.deps.store()).list({ direction: 'in' })
  return stored!.id
}

async function processingRequest(): Promise<{ id: string; messaging: Messaging }> {
  const id = await receivedRequest()
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)
  return { id, messaging }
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

function resultBody(payload: Payload | undefined) {
  if (payload?.type !== 'review-result') throw new Error('expected a review-result')
  return payload.body
}

const approve = (id: string, body = 'tudo certo') => ({ id, event: 'APPROVE' as const, body })
const comment = (id: string, body = 'há um problema') => ({ id, event: 'COMMENT' as const, body })

test('approves, prefixes the body, replies approved and marks done', async () => {
  const { id, messaging } = await processingRequest()

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'submitted', status: 'approved' })

  expect(lucas.github.reviews).toEqual([{ pr: pullRequest(), event: 'APPROVE', body: `${AGENT_REVIEW_PREFIX} tudo certo` }])
  expect(messaging.store.get(id)).toMatchObject({ state: 'done', error: null })
  expect(resultBody((await openedReplies())[0])).toEqual({ prUrl: PR_URL, status: 'approved', summary: `${AGENT_REVIEW_PREFIX} tudo certo` })
})

test('does not duplicate the prefix when the body already has it', async () => {
  const { id, messaging } = await processingRequest()

  await submitReview(messaging, approve(id, `${AGENT_REVIEW_PREFIX} ok`))

  expect(lucas.github.reviews[0]?.body).toBe(`${AGENT_REVIEW_PREFIX} ok`)
})

test('comment replies commented and never sends REQUEST_CHANGES', async () => {
  const { id, messaging } = await processingRequest()

  expect(await submitReview(messaging, comment(id))).toEqual({ kind: 'submitted', status: 'commented' })

  expect(lucas.github.reviews).toEqual([{ pr: pullRequest(), event: 'COMMENT', body: 'há um problema' }])
  expect(resultBody((await openedReplies())[0])).toMatchObject({ status: 'commented', summary: 'há um problema' })
})

test('a pending or done message is refused as not-processing', async () => {
  const id = await receivedRequest()
  const messaging = await openMessaging(lucas.deps)

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'not-processing' })
  messaging.store.update(id, { state: 'done' })
  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'not-processing' })
  expect(await submitReview(messaging, approve('missing'))).toEqual({ kind: 'refused', reason: 'not-processing' })

  expect(lucas.github.reviews).toEqual([])
})

test('an outgoing message is refused as not-processing', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  const messaging = await openMessaging(luis.deps)
  const [outgoing] = messaging.store.list({ direction: 'out' })
  messaging.store.update(outgoing!.id, { state: 'processing' })

  expect(await submitReview(messaging, approve(outgoing!.id))).toEqual({ kind: 'refused', reason: 'not-processing' })
})

test('new commits since the review started return stale and requeue', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.addPr(pullRequest({ headRefOid: 'def' }))

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'stale' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', headSha: null })
  expect(lucas.github.reviews).toEqual([])
  expect(relay.queued('luis')).toEqual([])
})

test('a PR retargeted to production after start is refused as not-released', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))

  lucas.notifications.length = 0

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'not-released' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', headSha: null })
  expect(lucas.github.reviews).toEqual([])
  expect(lucas.notifications).toEqual([{ title: 'agentlink: revisão aguardando você', body: `luis pediu revisão de ${PR_URL}` }])
})

test('a released production request is approved', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  lucas.holdWatchLock()
  expect(await lucas.run('run', id)).toBe(0)
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'submitted', status: 'approved' })

  expect(lucas.github.reviews).toHaveLength(1)
  expect(messaging.store.get(id)?.state).toBe('done')
})

test('a PR closed after start is refused as pr-not-open and replies failed', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'pr-not-open' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'failed', error: 'o PR não está aberto' })
  expect(resultBody((await openedReplies())[0])).toMatchObject({ status: 'failed', summary: 'o PR não está aberto' })
  expect(lucas.github.reviews).toEqual([])
})

test('an author changed in config after start is refused as author-mismatch', async () => {
  const { id } = await processingRequest()
  const config = lucas.config()
  lucas.saveConfig({ ...config, peers: { ...config.peers, luis: { ...config.peers.luis!, githubLogin: 'someone-else' } } })
  const messaging = await openMessaging(lucas.deps)

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'author-mismatch' })

  expect(messaging.store.get(id)?.state).toBe('failed')
  expect(lucas.github.reviews).toEqual([])
})

test.each(['', '   \n\t '])('an empty body %j is refused', async (body) => {
  const { id, messaging } = await processingRequest()

  expect(await submitReview(messaging, approve(id, body))).toEqual({ kind: 'refused', reason: 'empty-body' })

  expect(messaging.store.get(id)?.state).toBe('processing')
  expect(lucas.github.reviews).toEqual([])
})

test('a summary longer than 500 chars is cut at 500 in the reply', async () => {
  const { id, messaging } = await processingRequest()

  await submitReview(messaging, comment(id, 'x'.repeat(900)))

  expect(lucas.github.reviews[0]?.body).toHaveLength(900)
  expect(resultBody((await openedReplies())[0]).summary).toBe('x'.repeat(500))
})

test('when publishing fails the state stays processing and nothing is sent', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.submitReview = async () => {
    throw new GitHubError('failed', 'boom')
  }

  await expect(submitReview(messaging, approve(id))).rejects.toBeInstanceOf(CliError)

  expect(messaging.store.get(id)?.state).toBe('processing')
  expect(relay.queued('luis')).toEqual([])
})

test('when the PR cannot be fetched at submit nothing is published and the state stays processing', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.viewPr = async () => {
    throw new GitHubError('gh-unauthenticated', 'not logged in')
  }

  await expect(submitReview(messaging, approve(id))).rejects.toBeInstanceOf(CliError)

  expect(messaging.store.get(id)?.state).toBe('processing')
  expect(lucas.github.reviews).toEqual([])
})

test('when the reply fails after publishing, the state is done with error "reply not delivered"', async () => {
  const { id, messaging } = await processingRequest()
  const offline = new RelayClient({
    relayUrl: RELAY_URL,
    handle: 'lucas',
    keys: messaging.session.keys,
    fetch: (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch,
  })

  const outcome = await submitReview({ ...messaging, session: { ...messaging.session, client: offline } }, approve(id))

  expect(outcome).toEqual({ kind: 'submitted', status: 'approved' })
  expect(lucas.github.reviews).toHaveLength(1)
  expect(messaging.store.get(id)).toMatchObject({ state: 'done', error: 'reply not delivered' })
  expect(lucas.stderr.join('\n')).toContain('a resposta ao autor não foi entregue')
})

test('a publish failure releases the claim so the request can be submitted again', async () => {
  const { id, messaging } = await processingRequest()
  const publish = lucas.github.submitReview
  lucas.github.submitReview = async () => {
    throw new GitHubError('failed', 'boom')
  }
  await expect(submitReview(messaging, approve(id))).rejects.toBeInstanceOf(CliError)
  lucas.github.submitReview = publish

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'submitted', status: 'approved' })
  expect(lucas.github.reviews).toHaveLength(1)
})

test('only one of two concurrent submits publishes', async () => {
  const { id, messaging } = await processingRequest()

  const outcomes = await Promise.all([submitReview(messaging, approve(id)), submitReview(messaging, approve(id))])

  expect(outcomes).toContainEqual({ kind: 'submitted', status: 'approved' })
  expect(outcomes).toContainEqual({ kind: 'refused', reason: 'not-processing' })
  expect(lucas.github.reviews).toHaveLength(1)
  expect(relay.queued('luis')).toHaveLength(1)
})

test('a request of an unpaired peer is failed on submit with the reply recorded as not delivered', async () => {
  const id = await receivedRequest()
  const started = await openMessaging(lucas.deps)
  await startReview(started, id)
  lucas.saveConfig({ ...lucas.config(), peers: {} })
  const messaging = await openMessaging(lucas.deps)

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'unknown-peer' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'failed', error: 'remetente não é um par configurado (reply not delivered)' })
  expect(lucas.github.reviews).toEqual([])
  expect(relay.queued('luis')).toEqual([])
})

test('startReview of an unpaired peer fails the request and throws the typed refusal', async () => {
  const id = await receivedRequest()
  lucas.saveConfig({ ...lucas.config(), peers: {} })
  const messaging = await openMessaging(lucas.deps)

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect(failure).toBeInstanceOf(StartRefusedError)
  expect((failure as StartRefusedError).reason).toBe('unknown-peer')
  expect(messaging.store.get(id)).toMatchObject({ state: 'failed', error: 'remetente não é um par configurado (reply not delivered)' })
})

test('decline of an unpaired peer still closes the request', async () => {
  const id = await receivedRequest()
  lucas.saveConfig({ ...lucas.config(), peers: {} })

  expect(await lucas.run('decline', id)).toBe(0)

  expect((await lucas.deps.store()).get(id)).toMatchObject({ state: 'failed', error: 'recusado (reply not delivered)' })
  expect(relay.queued('luis')).toEqual([])
})

test('startReview records the head sha, enters processing and returns the PR data', async () => {
  const id = await receivedRequest()
  const messaging = await openMessaging(lucas.deps)

  expect(await startReview(messaging, id)).toEqual({ prUrl: PR_URL, headSha: 'abc' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'processing', headSha: 'abc', attempts: 1 })
})

test('startReview rejects a request the policy now refuses, fails it and replies failed', async () => {
  const id = await receivedRequest()
  lucas.github.addPr(pullRequest({ state: 'MERGED' }))
  const messaging = await openMessaging(lucas.deps)

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect(failure).toBeInstanceOf(StartRefusedError)
  expect((failure as StartRefusedError).reason).toBe('pr-not-open')
  expect(messaging.store.get(id)).toMatchObject({ state: 'failed', error: 'o PR não está aberto' })
  expect(resultBody((await openedReplies())[0])).toMatchObject({ status: 'failed', summary: 'o PR não está aberto' })
})

test('startReview refuses a held request that was not released and leaves it pending', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  const messaging = await openMessaging(lucas.deps)

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect((failure as StartRefusedError).reason).toBe('not-released')
  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', headSha: null })
  expect(relay.queued('luis')).toEqual([])
})

test('startReview only starts pending requests', async () => {
  const { id, messaging } = await processingRequest()

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect((failure as StartRefusedError).reason).toBe('not-pending')
  expect(messaging.store.get(id)?.attempts).toBe(1)
})

test('startReview does not move a request that stopped being pending after it was read', async () => {
  const id = await receivedRequest()
  const messaging = await openMessaging(lucas.deps)
  const github = lucas.github.viewPr
  lucas.github.viewPr = async (prUrl) => {
    messaging.store.update(id, { state: 'processing' })
    return github(prUrl)
  }

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect((failure as StartRefusedError).reason).toBe('not-pending')
  expect(messaging.store.get(id)?.attempts).toBe(0)
})

test('startReview of an unknown id is refused', async () => {
  const messaging = await openMessaging(lucas.deps)

  const failure = await startReview(messaging, 'missing').catch((error: unknown) => error)

  expect((failure as StartRefusedError).reason).toBe('unknown-request')
})

test('decline replies failed with "recusado pelo revisor"', async () => {
  const id = await receivedRequest()

  expect(await lucas.run('decline', id)).toBe(0)

  expect((await lucas.deps.store()).get(id)).toMatchObject({ state: 'failed', error: 'recusado' })
  expect(resultBody((await openedReplies())[0])).toEqual({ prUrl: PR_URL, status: 'failed', summary: 'recusado pelo revisor' })
})

test('decline of a finished or unknown request exits 1 and sends nothing', async () => {
  const id = await receivedRequest()
  ;(await lucas.deps.store()).update(id, { state: 'done' })

  expect(await lucas.run('decline', id)).toBe(1)
  expect(await lucas.run('decline', '01JTEST0000000000000000099')).toBe(1)

  expect(relay.queued('luis')).toEqual([])
})

test('run marks a held request as released for the current head commit', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  lucas.holdWatchLock()

  expect(await lucas.run('run', id)).toBe(0)

  expect((await lucas.deps.store()).get(id)).toMatchObject({ state: 'pending', released: true, releasedSha: 'abc' })
  expect(lucas.stdout.join('\n')).toContain(LOCK_HELD_MESSAGE)
  expect(lucas.stdout.join('\n')).not.toContain('watch')
})

test('run on a request that is not held exits 1', async () => {
  const id = await receivedRequest()

  expect(await lucas.run('run', id)).toBe(1)

  expect((await lucas.deps.store()).get(id)?.released).toBe(false)
  expect(lucas.stderr.join('\n')).toContain('não está aguardando liberação')
})

test('run on a pending request the policy now rejects fails it, replies failed and says why', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  const store = await lucas.deps.store()
  expect(store.get(id)?.state).toBe('pending')
  lucas.github.addPr(pullRequest({ baseRefName: 'production', state: 'CLOSED' }))

  expect(await lucas.run('run', id)).toBe(1)

  expect(store.get(id)).toMatchObject({ state: 'failed', released: false, error: 'o PR não está aberto' })
  expect(lucas.stderr.join('\n')).toContain('o PR não está aberto')
  expect(resultBody((await openedReplies())[0])).toMatchObject({ status: 'failed', summary: 'o PR não está aberto' })
})

test('run exits 1 when the PR cannot be fetched and leaves the request pending', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  lucas.github.viewPr = async () => {
    throw new GitHubError('failed', 'boom')
  }

  expect(await lucas.run('run', id)).toBe(1)

  expect((await lucas.deps.store()).get(id)).toMatchObject({ state: 'pending', released: false })
  expect(lucas.stderr.join('\n')).toContain('Não foi possível consultar o PR')
})

function bodyFile(text: string): string {
  const path = join(lucas.deps.configDir, 'body.md')
  writeFileSync(path, text)
  return path
}

test('review submit --approve publishes the file content and exits 0', async () => {
  const { id } = await processingRequest()

  expect(await lucas.run('review', 'submit', id, '--approve', '--body-file', bodyFile('ótimo'))).toBe(0)

  expect(lucas.github.reviews[0]).toMatchObject({ event: 'APPROVE', body: `${AGENT_REVIEW_PREFIX} ótimo` })
  expect(lucas.stdout.join('\n')).toContain(PR_URL)
})

test('review submit exits 3 when the review is stale', async () => {
  const { id } = await processingRequest()
  lucas.github.addPr(pullRequest({ headRefOid: 'def' }))

  expect(await lucas.run('review', 'submit', id, '--comment', '--body-file', bodyFile('x'))).toBe(3)

  expect(lucas.github.reviews).toEqual([])
})

test('review submit exits 1 with a pt-BR explanation when refused', async () => {
  const { id } = await processingRequest()
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))

  expect(await lucas.run('review', 'submit', id, '--approve', '--body-file', bodyFile('x'))).toBe(1)

  expect(lucas.stderr.join('\n')).toContain('Revisão recusada: o PR não está aberto')
})

test('review submit exits 1 when publishing to GitHub fails', async () => {
  const { id } = await processingRequest()
  lucas.github.submitReview = async () => {
    throw new GitHubError('failed', 'boom')
  }

  expect(await lucas.run('review', 'submit', id, '--approve', '--body-file', bodyFile('x'))).toBe(1)

  expect((await lucas.deps.store()).get(id)?.state).toBe('processing')
})

test('review submit --body publishes the text without a file', async () => {
  const { id } = await processingRequest()

  expect(await lucas.run('review', 'submit', id, '--comment', '--body', 'achei um problema')).toBe(0)

  expect(lucas.github.reviews[0]).toMatchObject({ event: 'COMMENT', body: 'achei um problema' })
})

test('review submit with both --body and --body-file is a usage error', async () => {
  const { id } = await processingRequest()

  expect(await lucas.run('review', 'submit', id, '--approve', '--body', 'x', '--body-file', bodyFile('y'))).toBe(2)

  expect(lucas.github.reviews).toEqual([])
})

test.each([
  ['neither flag', ['--body-file', 'BODY']],
  ['both flags', ['--approve', '--comment', '--body-file', 'BODY']],
  ['no body file', ['--approve']],
  ['a missing body file', ['--approve', '--body-file', '/nonexistent/body.md']],
])('review submit with %s is a usage error', async (_name, flags) => {
  const { id } = await processingRequest()
  const path = bodyFile('x')

  expect(await lucas.run('review', 'submit', id, ...flags.map((flag) => (flag === 'BODY' ? path : flag)))).toBe(2)

  expect(lucas.github.reviews).toEqual([])
})

test('review with an unknown subcommand is a usage error', async () => {
  expect(await lucas.run('review', 'merge')).toBe(2)
  expect(await lucas.run('review')).toBe(2)
})

test('review show --json prints the request data', async () => {
  const { id } = await processingRequest()
  lucas.stdout.length = 0

  expect(await lucas.run('review', 'show', id, '--json')).toBe(0)

  expect(JSON.parse(lucas.stdout.join('\n'))).toEqual({ id, peer: 'luis', prUrl: PR_URL, headSha: 'abc', state: 'processing' })
})

test('review show prints readable lines and exits 1 for an unknown id', async () => {
  const { id } = await processingRequest()

  expect(await lucas.run('review', 'show', id)).toBe(0)
  expect(lucas.stdout.join('\n')).toContain(PR_URL)
  expect(await lucas.run('review', 'show', '01JTEST0000000000000000099')).toBe(1)
})

function claimedWhileFetching(messaging: Messaging, id: string, pr: PullRequestInfo): void {
  lucas.github.viewPr = async () => {
    messaging.store.update(id, { state: 'submitting' })
    return pr
  }
}

test.each([
  ['a closed PR', { state: 'CLOSED' as const }],
  ['a PR retargeted to production', { baseRefName: 'production' }],
  ['new commits', { headRefOid: 'def' }],
])('%s does not overwrite a claim made by another submit', async (_name, change) => {
  const { id, messaging } = await processingRequest()
  claimedWhileFetching(messaging, id, pullRequest(change))
  lucas.notifications.length = 0

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'refused', reason: 'not-processing' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'submitting', error: null })
  expect(relay.queued('luis')).toEqual([])
  expect(lucas.notifications).toEqual([])
})

async function releasedProductionRequest(): Promise<string> {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  const releaseLock = lucas.holdWatchLock()
  expect(await lucas.run('run', id)).toBe(0)
  releaseLock()
  lucas.notifications.length = 0
  return id
}

const AWAITING_YOU = { title: 'agentlink: revisão aguardando você', body: `luis pediu revisão de ${PR_URL}` }

test('commits pushed between run and the start of the review are not reviewed and the owner is asked again', async () => {
  const id = await releasedProductionRequest()
  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'pushed-after-release' }))
  const messaging = await openMessaging(lucas.deps)

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect((failure as StartRefusedError).reason).toBe('not-released')
  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', released: false, releasedSha: null, attempts: 0 })
  expect(lucas.notifications).toEqual([AWAITING_YOU])
  expect(lucas.github.reviews).toEqual([])
})

test('the queue never runs a request released for an older commit', async () => {
  const id = await releasedProductionRequest()
  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'pushed-after-release' }))

  const queue = new ReviewQueue(lucas.deps)
  queue.enqueue(id)
  await queue.idle()

  expect(lucas.spawned).toEqual([])
  expect(lucas.github.reviews).toEqual([])
  expect((await lucas.deps.store()).get(id)).toMatchObject({ state: 'pending', released: false })
})

test('commits pushed between the start of the review and the submit are not approved', async () => {
  const id = await releasedProductionRequest()
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)
  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'pushed-during-review' }))

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'stale' })

  expect(lucas.github.reviews).toEqual([])
  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', released: false, releasedSha: null, headSha: null })
  expect(lucas.notifications).toEqual([AWAITING_YOU])
  const retry = await startReview(messaging, id).catch((error: unknown) => error)
  expect((retry as StartRefusedError).reason).toBe('not-released')
})

test('a review interrupted by a crash keeps its release bound to the released commit', async () => {
  const id = await releasedProductionRequest()
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)

  expect(messaging.store.recoverInterrupted()).toEqual({ requeued: [id], failed: [] })
  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', released: true, releasedSha: 'abc' })

  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'pushed-during-crash' }))
  const failure = await startReview(messaging, id).catch((error: unknown) => error)
  expect((failure as StartRefusedError).reason).toBe('not-released')
  expect(messaging.store.get(id)).toMatchObject({ released: false, releasedSha: null })
})

test('after a crash the released commit is still reviewed when the PR did not change', async () => {
  const id = await releasedProductionRequest()
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)
  messaging.store.recoverInterrupted()

  expect(await startReview(messaging, id)).toEqual({ prUrl: PR_URL, headSha: 'abc' })
  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'submitted', status: 'approved' })
  expect(lucas.github.reviews.map((review) => review.pr.headRefOid)).toEqual(['abc'])
})

test('a release recorded without a commit (before the upgrade) is withdrawn and asked again', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  const messaging = await openMessaging(lucas.deps)
  messaging.store.update(id, { released: true, releasedSha: null, releaseAsked: false })
  lucas.notifications.length = 0

  const failure = await startReview(messaging, id).catch((error: unknown) => error)

  expect((failure as StartRefusedError).reason).toBe('not-released')
  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', released: false })
  expect(lucas.notifications).toEqual([AWAITING_YOU])
})

test('releasing again after new commits binds the release to the new head', async () => {
  const id = await releasedProductionRequest()
  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'def' }))
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id).catch(() => {})
  lucas.holdWatchLock()

  expect(await lucas.run('run', id)).toBe(0)
  expect(await startReview(messaging, id)).toEqual({ prUrl: PR_URL, headSha: 'def' })
  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'submitted', status: 'approved' })
})

test('a stale requeue of a manual request clears the release and asks the owner again', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const id = await receivedRequest()
  lucas.holdWatchLock()
  await lucas.run('run', id)
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, id)
  lucas.github.addPr(pullRequest({ baseRefName: 'production', headRefOid: 'def' }))
  lucas.notifications.length = 0

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'stale' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'pending', headSha: null, released: false, releasedSha: null })
  expect(lucas.notifications).toEqual([{ title: 'agentlink: revisão aguardando você', body: `luis pediu revisão de ${PR_URL}` }])
})

test('a stale requeue of an automatic request keeps it silent', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.addPr(pullRequest({ headRefOid: 'def' }))
  lucas.notifications.length = 0

  expect(await submitReview(messaging, approve(id))).toEqual({ kind: 'stale' })

  expect(lucas.notifications).toEqual([])
})

test('a policy rejection whose reply cannot be delivered still records why the request failed', async () => {
  const { id, messaging } = await processingRequest()
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))
  lucas.deps.relay = (relayUrl, handle, keys) =>
    new RelayClient({
      relayUrl,
      handle,
      keys,
      fetch: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
    })

  expect(await submitReview(await openMessaging(lucas.deps), approve(id))).toEqual({ kind: 'refused', reason: 'pr-not-open' })

  expect(messaging.store.get(id)).toMatchObject({ state: 'failed', error: 'o PR não está aberto (reply not delivered)' })
  expect(lucas.github.reviews).toEqual([])
})

test.each([
  ['ack', ['ack']],
  ['decline', ['decline']],
  ['run', ['run']],
  ['review show', ['review', 'show']],
  ['review submit', ['review', 'submit']],
])('%s rejects an id that is not a ULID with exit 2 and never echoes it', async (_name, command) => {
  const hostile = ['xyzzy\nbreak', '$&', 'short', '01JTEST000000000000000000\u001b[31m']
  for (const id of hostile) {
    const extra = command[0] === 'review' && command[1] === 'submit' ? ['--approve', '--body', 'ok'] : []
    expect(await lucas.run(...command, id, ...extra)).toBe(2)
  }
  expect(await lucas.run(...command, '--', '--dangerous')).toBe(2)

  const printed = lucas.stderr.join('\n')
  expect(printed).not.toContain('xyzzy')
  expect(printed).not.toContain('\u001b')
  expect(printed).not.toContain('--dangerous')
  expect(relay.queued('luis')).toEqual([])
})
