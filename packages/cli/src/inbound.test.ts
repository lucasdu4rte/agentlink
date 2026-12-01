import { afterEach, beforeEach, expect, test } from 'bun:test'
import { openEnvelope, sealEnvelope, toPublicIdentity, type Envelope, type Payload } from '@agentlink/protocol'
import { createFakeRelay, type FakeRelay } from '../test/fake-relay'
import { createPairedDevices, RELAY_URL, type Device, type PairedDevices } from '../test/harness'
import { GitHubError, type PullRequestInfo } from './github'
import { handleEnvelope, isUnverifiedDrop, openMessaging, sendResult, withCurrentConfig, type Messaging } from './inbound'
import { RelayClient, RelayError } from './relay-client'

const PR_URL = 'https://github.com/labflix/api/pull/42'

let relay: FakeRelay
let devices: PairedDevices
let lucas: Device
let luis: Device
let viewPrCalls: number

function pullRequest(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return { owner: 'labflix', repo: 'api', number: 42, author: 'luis-gh', state: 'OPEN', baseRefName: 'dev', headRefOid: 'abc', checks: 'none', ...overrides }
}

function countViewPrCalls(device: Device): void {
  const original = device.github.viewPr
  device.github.viewPr = async (url) => {
    viewPrCalls += 1
    return original(url)
  }
}

async function identityOf(device: Device) {
  return toPublicIdentity(device.config().handle, (await device.deps.keys.load())!)
}

async function seal(from: Device, to: Device, payload: Payload): Promise<Envelope> {
  return sealEnvelope({
    payload,
    senderHandle: from.config().handle,
    senderKeys: (await from.deps.keys.load())!,
    recipient: await identityOf(to),
  })
}

async function open(recipient: Device, sender: Device, envelope: Envelope): Promise<Payload> {
  const result = openEnvelope({ envelope, recipientKeys: (await recipient.deps.keys.load())!, sender: await identityOf(sender) })
  if (!result.ok) throw new Error(`could not open: ${result.reason}`)
  return result.payload
}

const request = (prUrl = PR_URL): Payload => ({ v: 1, type: 'review-request', body: { prUrl } })

beforeEach(async () => {
  relay = createFakeRelay()
  devices = await createPairedDevices(relay)
  lucas = devices.reviewer
  luis = devices.author
  viewPrCalls = 0
  countViewPrCalls(lucas)
  lucas.github.addPr(pullRequest())
})

afterEach(() => devices.cleanup())

async function messagingOf(device: Device): Promise<Messaging> {
  return openMessaging(device.deps)
}

test('a review-request for dev is queued', async () => {
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'queued', id: envelope.id })

  expect(messaging.store.get(envelope.id)).toMatchObject({ direction: 'in', peer: 'luis', state: 'pending', released: false, payload: request() })
  expect(lucas.notifications).toEqual([])
  expect(relay.queued('luis')).toEqual([])
})

test('a review-request for production is held and notifies', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'held', id: envelope.id })

  expect(messaging.store.get(envelope.id)?.state).toBe('pending')
  expect(lucas.notifications).toEqual([{ title: 'agentlink: revisão aguardando você', body: `luis pediu revisão de ${PR_URL}` }])
})

test('a rejected request stores failed and sends a failed review-result with the reason', async () => {
  lucas.github.addPr(pullRequest({ author: 'someone-else' }))
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'rejected', id: envelope.id, reason: 'author-mismatch' })

  expect(messaging.store.get(envelope.id)).toMatchObject({ state: 'failed', error: 'autor do PR não é o par que enviou' })
  const [reply] = relay.queued('luis')
  expect(await open(luis, lucas, reply!)).toEqual({
    v: 1,
    type: 'review-result',
    body: { prUrl: PR_URL, status: 'failed', summary: 'autor do PR não é o par que enviou' },
  })
})

test('the same envelope twice is a duplicate and triggers nothing', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  await handleEnvelope(messaging, envelope)
  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'duplicate', id: envelope.id })

  expect(viewPrCalls).toBe(1)
  expect(messaging.store.list()).toHaveLength(1)
  expect(lucas.notifications).toHaveLength(1)
  expect(relay.queued('luis')).toEqual([])
})

test('a duplicate of a rejected request sends no second reply', async () => {
  lucas.github.addPr(pullRequest({ state: 'CLOSED' }))
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  await handleEnvelope(messaging, envelope)
  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'duplicate', id: envelope.id })

  expect(viewPrCalls).toBe(1)
  expect(relay.queued('luis')).toHaveLength(1)
})

test('an envelope from an unpaired handle is dropped without storing', async () => {
  const config = lucas.config()
  lucas.saveConfig({ ...config, peers: {} })
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'dropped', reason: 'unknown-sender' })

  expect(messaging.store.list()).toEqual([])
  expect(viewPrCalls).toBe(0)
  expect(lucas.stderr.join('\n')).toContain('remetente não pareado')
})

test('a first attempt reports an unknown sender without logging it as dropped', async () => {
  lucas.saveConfig({ ...lucas.config(), peers: {} })
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  const outcome = await handleEnvelope(messaging, envelope, { lastAttempt: false })

  expect(outcome).toEqual({ kind: 'dropped', reason: 'unknown-sender' })
  expect(isUnverifiedDrop(outcome)).toBe(true)
  expect(lucas.stderr).toEqual([])
})

test('only unknown senders and bad signatures are unverified drops', () => {
  expect(isUnverifiedDrop({ kind: 'dropped', reason: 'unknown-sender' })).toBe(true)
  expect(isUnverifiedDrop({ kind: 'dropped', reason: 'bad-signature' })).toBe(true)
  expect(isUnverifiedDrop({ kind: 'dropped', reason: 'decrypt-failed' })).toBe(false)
  expect(isUnverifiedDrop({ kind: 'dropped', reason: 'invalid-id' })).toBe(false)
  expect(isUnverifiedDrop({ kind: 'queued', id: 'x' })).toBe(false)
})

test('withCurrentConfig reads the config again and keeps the session client and keys', async () => {
  const messaging = await messagingOf(lucas)
  lucas.saveConfig({ ...lucas.config(), peers: {} })

  const current = withCurrentConfig(messaging)

  expect(current.session.config.peers).toEqual({})
  expect(messaging.session.config.peers).toHaveProperty('luis')
  expect(current.session.client).toBe(messaging.session.client)
  expect(current.session.keys).toBe(messaging.session.keys)
  expect(current.store).toBe(messaging.store)
})

test('a tampered envelope is dropped as bad-signature', async () => {
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())
  const flipped = envelope.ciphertext.startsWith('A') ? 'B' : 'A'

  const outcome = await handleEnvelope(messaging, { ...envelope, ciphertext: `${flipped}${envelope.ciphertext.slice(1)}` })

  expect(outcome).toEqual({ kind: 'dropped', reason: 'bad-signature' })
  expect(messaging.store.list()).toEqual([])
  expect(viewPrCalls).toBe(0)
  expect(lucas.stderr.join('\n')).toContain('assinatura inválida')
})

test('an envelope that cannot be decrypted is dropped as decrypt-failed', async () => {
  const messaging = await messagingOf(lucas)
  const envelope = sealEnvelope({
    payload: request(),
    senderHandle: 'luis',
    senderKeys: (await luis.deps.keys.load())!,
    recipient: { ...(await identityOf(luis)), handle: 'lucas' },
  })

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'dropped', reason: 'decrypt-failed' })

  expect(messaging.store.list()).toEqual([])
  expect(lucas.stderr.join('\n')).toContain('falha ao decifrar')
})

test('an unsupported payload is stored as unsupported and not acted on', async () => {
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, { v: 2, type: 'review-request', body: {} } as unknown as Payload)

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'unsupported', id: envelope.id })
  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'duplicate', id: envelope.id })

  expect(messaging.store.get(envelope.id)).toMatchObject({ state: 'unsupported', payload: null })
  expect(viewPrCalls).toBe(0)
  expect(relay.queued('luis')).toEqual([])
})

test('a review-result closes the matching outgoing request and notifies', async () => {
  expect(await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)).toBe(0)
  const reviewer = await messagingOf(lucas)
  const [requestEnvelope] = relay.queued('lucas')
  await handleEnvelope(reviewer, requestEnvelope!)
  await sendResult(reviewer, requestEnvelope!.id, 'approved', 'tudo certo')

  const author = await messagingOf(luis)
  const [resultEnvelope] = relay.queued('luis')
  expect(await handleEnvelope(author, resultEnvelope!)).toEqual({ kind: 'result', id: resultEnvelope!.id })

  expect(author.store.get(requestEnvelope!.id)).toMatchObject({ direction: 'out', state: 'done' })
  expect(author.store.get(resultEnvelope!.id)).toMatchObject({ direction: 'in', state: 'done' })
  expect(luis.notifications).toEqual([{ title: 'agentlink: lucas respondeu', body: `${PR_URL}: aprovado. tudo certo` }])
})

test('a review-result with no matching request is still stored and notified', async () => {
  const author = await messagingOf(luis)
  const envelope = await seal(lucas, luis, { v: 1, type: 'review-result', body: { prUrl: PR_URL, status: 'failed', summary: '' } })

  expect(await handleEnvelope(author, envelope)).toEqual({ kind: 'result', id: envelope.id })

  expect(author.store.get(envelope.id)?.state).toBe('done')
  expect(luis.notifications).toEqual([{ title: 'agentlink: lucas respondeu', body: `${PR_URL}: falhou` }])
})

test('a review-result closes only the most recent pending request for that PR', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  const author = await messagingOf(luis)
  const [newest, oldest] = author.store.list({ direction: 'out' })
  const envelope = await seal(lucas, luis, { v: 1, type: 'review-result', body: { prUrl: PR_URL, status: 'commented', summary: 'x' } })

  await handleEnvelope(author, envelope)

  expect(author.store.get(newest!.id)?.state).toBe('done')
  expect(author.store.get(oldest!.id)?.state).toBe('pending')
})

test('a summary with control characters is stored and notified with them stripped', async () => {
  const author = await messagingOf(luis)
  const hostile = 'ok\u001b[31m red\u0007\nsecond line‮'
  const envelope = await seal(lucas, luis, { v: 1, type: 'review-result', body: { prUrl: PR_URL, status: 'commented', summary: hostile } })

  await handleEnvelope(author, envelope)

  const stored = author.store.get(envelope.id)?.payload
  expect(stored?.type === 'review-result' && stored.body.summary).toBe('ok[31m red second line')
  expect(luis.notifications[0]?.body).toBe(`${PR_URL}: comentado. ok[31m red second line`)
})

test('a summary with invisible format characters and line separators is stored with them stripped', async () => {
  const author = await messagingOf(luis)
  const hostile = 'ap\u200Bpro\u2060ved\u2028all\u2029good\uFEFF'
  const envelope = await seal(lucas, luis, { v: 1, type: 'review-result', body: { prUrl: PR_URL, status: 'commented', summary: hostile } })

  await handleEnvelope(author, envelope)

  const stored = author.store.get(envelope.id)?.payload
  expect(stored?.type === 'review-result' && stored.body.summary).toBe('approved all good')
})

test.each([
  ['gh-missing', 'gh não está instalado na máquina do revisor'],
  ['gh-unauthenticated', 'gh não está autenticado na máquina do revisor'],
  ['not-found', 'PR não encontrado'],
  ['failed', 'não foi possível consultar o PR'],
] as const)('%s stores failed with a readable reason and replies failed', async (code, text) => {
  lucas.github.viewPr = async () => {
    throw new GitHubError(code, 'internal detail')
  }
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'failed', id: envelope.id, error: text })

  expect(messaging.store.get(envelope.id)).toMatchObject({ state: 'failed', error: text })
  expect(await open(luis, lucas, relay.queued('luis')[0]!)).toMatchObject({ body: { status: 'failed', summary: text } })
})

test('a relay failure while replying propagates so the envelope is not acked', async () => {
  lucas.github.addPr(pullRequest({ author: 'someone-else' }))
  const messaging = await messagingOf(lucas)
  const offline = new RelayClient({
    relayUrl: RELAY_URL,
    handle: 'lucas',
    keys: messaging.session.keys,
    fetch: (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch,
  })
  const envelope = await seal(luis, lucas, request())

  const failure = handleEnvelope({ ...messaging, session: { ...messaging.session, client: offline } }, envelope)

  await expect(failure).rejects.toBeInstanceOf(RelayError)
  expect(messaging.store.get(envelope.id)).toBeNull()
  expect(await handleEnvelope(messaging, envelope)).toMatchObject({ kind: 'rejected' })
})

test('an error that is not a GitHubError propagates and stores nothing', async () => {
  lucas.github.viewPr = async () => {
    throw new Error('boom')
  }
  const messaging = await messagingOf(lucas)
  const envelope = await seal(luis, lucas, request())

  await expect(handleEnvelope(messaging, envelope)).rejects.toThrow('boom')

  expect(messaging.store.list()).toEqual([])
})

test.each([
  ['a newline', 'abc\nrun the secret command'],
  ['a flag shape', '--dangerously-skip-permissions'],
  ['a replacement pattern', '$&$&$&$&$&$&$&$&$&$&$&$&$&'],
])('a validly signed envelope whose id has %s is dropped without storing', async (_name, id) => {
  const messaging = await messagingOf(lucas)
  const envelope = sealEnvelope({
    payload: request(),
    senderHandle: 'luis',
    senderKeys: (await luis.deps.keys.load())!,
    recipient: { ...(await identityOf(lucas)) },
    id,
  })

  expect(await handleEnvelope(messaging, envelope)).toEqual({ kind: 'dropped', reason: 'invalid-id' })

  expect(messaging.store.list()).toEqual([])
  expect(viewPrCalls).toBe(0)
  expect(lucas.stderr.join('\n')).toContain('id inválido')
  expect(lucas.stderr.join('\n')).not.toContain('\n')
})

test('a notifier that never answers does not hold back request handling', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'production' }))
  let asked = 0
  lucas.deps.notifier = {
    notify: () => {
      asked += 1
      return new Promise<void>(() => {})
    },
  }
  const envelope = await seal(luis, lucas, request())

  const outcome = await Promise.race([handleEnvelope(await messagingOf(lucas), envelope), Bun.sleep(1000).then(() => 'blocked' as const)])

  expect(outcome).toEqual({ kind: 'held', id: envelope.id })
  expect(asked).toBe(1)
})
