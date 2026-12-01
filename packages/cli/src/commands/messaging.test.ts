import { afterEach, beforeEach, expect, test } from 'bun:test'
import { openEnvelope, toPublicIdentity, type Envelope, type Payload } from '@agentlink/protocol'
import { createFakeRelay, type FakeRelay } from '../../test/fake-relay'
import { createPairedDevices, RELAY_URL, type Device, type PairedDevices } from '../../test/harness'
import { RelayClient } from '../relay-client'

const PR_URL = 'https://github.com/labflix/api/pull/42'
const OTHER_PR_URL = 'https://github.com/labflix/web/pull/7'
const DAY_MS = 86_400_000

let relay: FakeRelay
let devices: PairedDevices
let lucas: Device
let luis: Device

beforeEach(async () => {
  relay = createFakeRelay()
  devices = await createPairedDevices(relay)
  lucas = devices.reviewer
  luis = devices.author
})

afterEach(() => devices.cleanup())

async function decrypted(recipient: Device, sender: Device, envelope: Envelope): Promise<Payload> {
  const senderKeys = (await sender.deps.keys.load())!
  const result = openEnvelope({
    envelope,
    recipientKeys: (await recipient.deps.keys.load())!,
    sender: toPublicIdentity(sender.config().handle, senderKeys),
  })
  if (!result.ok) throw new Error(`could not open: ${result.reason}`)
  return result.payload
}

async function offlineRelay(device: Device): Promise<void> {
  const keys = (await device.deps.keys.load())!
  device.deps.relay = (relayUrl, handle) =>
    new RelayClient({
      relayUrl,
      handle,
      keys,
      fetch: (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
    })
}

test('send review-request with two PRs sends two envelopes and stores two outgoing rows', async () => {
  expect(await luis.run('send', 'lucas', 'review-request', '--pr', `${PR_URL}/files`, '--pr', OTHER_PR_URL)).toBe(0)

  const queued = relay.queued('lucas')
  expect(queued).toHaveLength(2)
  expect(await Promise.all(queued.map((envelope) => decrypted(lucas, luis, envelope)))).toEqual([
    { v: 1, type: 'review-request', body: { prUrl: PR_URL } },
    { v: 1, type: 'review-request', body: { prUrl: OTHER_PR_URL } },
  ])
  const store = await luis.deps.store()
  const rows = store.list({ direction: 'out' })
  expect(rows).toHaveLength(2)
  expect(rows.map((row) => [row.id, row.state, row.peer]).sort()).toEqual(queued.map((envelope) => [envelope.id, 'pending', 'lucas']).sort())
  expect(luis.stdout).toHaveLength(2)
})

test('send with one invalid url exits 2 and sends nothing', async () => {
  expect(await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL, '--pr', 'https://example.com/x/y/pull/1')).toBe(2)

  expect(relay.queued('lucas')).toEqual([])
  expect((await luis.deps.store()).list()).toEqual([])
  expect(luis.stderr.join('\n')).toContain('URL de PR inválida')
})

test('send to an unknown peer exits 1', async () => {
  expect(await luis.run('send', 'ghost', 'review-request', '--pr', PR_URL)).toBe(1)

  expect(luis.stderr.join('\n')).toContain('ghost não está na lista de pares')
  expect((await luis.deps.store()).list()).toEqual([])
})

test('send when the relay is unreachable exits 1 and leaves no outgoing row', async () => {
  await offlineRelay(luis)

  expect(await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)).toBe(1)

  expect(luis.stderr.join('\n')).toContain('Não foi possível alcançar o relay')
  expect((await luis.deps.store()).list()).toEqual([])
})

test('send review-result truncates and cleans the summary and stores a done row', async () => {
  const summary = `${'a'.repeat(600)}\u001b`

  expect(await lucas.run('send', 'luis', 'review-result', '--pr', PR_URL, '--status', 'commented', '--summary', summary)).toBe(0)

  const [envelope] = relay.queued('luis')
  expect(await decrypted(luis, lucas, envelope!)).toEqual({
    v: 1,
    type: 'review-result',
    body: { prUrl: PR_URL, status: 'commented', summary: 'a'.repeat(500) },
  })
  expect((await lucas.deps.store()).get(envelope!.id)).toMatchObject({ direction: 'out', state: 'done' })
})

test.each([
  [['review-result', '--pr', PR_URL, '--summary', 'x']],
  [['review-result', '--pr', PR_URL, '--status', 'great', '--summary', 'x']],
  [['review-result', '--pr', PR_URL, '--status', 'approved']],
  [['review-request', '--pr', PR_URL, '--status', 'approved']],
  [['review-request']],
  [['something-else', '--pr', PR_URL]],
])('send with bad arguments %j is a usage error', async (args) => {
  expect(await luis.run('send', 'lucas', ...args)).toBe(2)
  expect(relay.queued('lucas')).toEqual([])
})

test('inbox --json prints id, peer, type, prUrl, state and createdAt and acks the relay', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  const [envelope] = relay.queued('lucas')
  lucas.github.addPr({ owner: 'labflix', repo: 'api', number: 42, author: 'luis-gh', state: 'OPEN', baseRefName: 'dev', headRefOid: 'abc', checks: 'none' })

  expect(await lucas.run('inbox', '--json')).toBe(0)

  expect(JSON.parse(lucas.stdout.join('\n'))).toEqual([
    {
      id: envelope!.id,
      direction: 'in',
      peer: 'luis',
      type: 'review-request',
      prUrl: PR_URL,
      state: 'pending',
      createdAt: relay.now().toISOString(),
    },
  ])
  expect(relay.queued('lucas')).toEqual([])
})

test('inbox without messages says so', async () => {
  expect(await lucas.run('inbox')).toBe(0)
  expect(lucas.stdout).toEqual(['Nenhuma mensagem pendente.'])
})

test('inbox acks an envelope that was dropped, logging the drop once after the retry', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  lucas.saveConfig({ ...lucas.config(), peers: {} })

  expect(await lucas.run('inbox')).toBe(0)

  expect(relay.queued('lucas')).toEqual([])
  expect(lucas.stderr.filter((line) => line.includes('descartada'))).toHaveLength(1)
})

test('inbox reloads the config before retrying an envelope from an unknown sender', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  const paired = lucas.config()
  const stale = { ...paired, peers: {} }
  let loadsBeforePairingCompletes = 2
  lucas.deps.config = { ...lucas.deps.config, load: () => (loadsBeforePairingCompletes-- > 0 ? stale : paired) }
  lucas.github.addPr({ owner: 'labflix', repo: 'api', number: 42, author: 'luis-gh', state: 'OPEN', baseRefName: 'dev', headRefOid: 'abc', checks: 'none' })

  expect(await lucas.run('inbox')).toBe(0)

  expect(relay.queued('lucas')).toEqual([])
  expect((await lucas.deps.store()).list({ direction: 'in' })).toHaveLength(1)
  expect(lucas.stderr).toEqual([])
})

test('inbox does not ack an envelope whose handling threw and exits 1', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  lucas.github.viewPr = async () => {
    throw new Error('boom')
  }

  expect(await lucas.run('inbox')).toBe(1)

  expect(relay.queued('lucas')).toHaveLength(1)
  expect(lucas.stderr.join('\n')).toContain('boom')
  expect((await lucas.deps.store()).list()).toEqual([])
})

test('history --since 7d excludes older rows', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  relay.advance(8 * DAY_MS)
  await luis.run('send', 'lucas', 'review-request', '--pr', OTHER_PR_URL)
  luis.stdout.length = 0

  expect(await luis.run('history', '--since', '7d', '--json')).toBe(0)

  const rows = JSON.parse(luis.stdout.join('\n')) as { prUrl: string }[]
  expect(rows.map((row) => row.prUrl)).toEqual([OTHER_PR_URL])
})

test('history accepts an ISO date and filters by peer', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  relay.advance(DAY_MS)
  luis.stdout.length = 0

  expect(await luis.run('history', '--since', relay.now().toISOString(), '--peer', 'lucas', '--json')).toBe(0)
  expect(JSON.parse(luis.stdout.join('\n'))).toEqual([])

  luis.stdout.length = 0
  expect(await luis.run('history', '--peer', 'lucas')).toBe(0)
  expect(luis.stdout).toHaveLength(1)
  expect(luis.stdout[0]).toContain(PR_URL)
})

test('history with an invalid --since is a usage error', async () => {
  expect(await luis.run('history', '--since', 'yesterday')).toBe(2)
})

test.each(['7', '2026', '99999999999d', '99999999999999999h'])('history with --since %s is a usage error', async (since) => {
  expect(await luis.run('history', '--since', since)).toBe(2)
  expect(luis.stderr.join('\n')).toContain('Valor inválido para --since')
})

test('ack on an unknown id exits 1', async () => {
  expect(await lucas.run('ack', '01JTEST0000000000000000099')).toBe(1)
  expect(lucas.stderr.join('\n')).toContain('não encontrada')
})

test('ack marks a stored message as done', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  const [envelope] = relay.queued('lucas')

  expect(await luis.run('ack', envelope!.id)).toBe(0)

  expect((await luis.deps.store()).get(envelope!.id)?.state).toBe('done')
})

test('history --json carries the status and summary of a review result and the error of a failed request', async () => {
  await luis.run('send', 'lucas', 'review-result', '--pr', PR_URL, '--status', 'approved', '--summary', 'looks good')
  await lucas.run('inbox')
  luis.github.addPr({ owner: 'labflix', repo: 'api', number: 42, author: 'someone-else', state: 'OPEN', baseRefName: 'dev', headRefOid: 'abc', checks: 'none' })
  await lucas.run('send', 'luis', 'review-request', '--pr', PR_URL)
  await luis.run('inbox')
  lucas.stdout.length = 0
  luis.stdout.length = 0

  expect(await lucas.run('history', '--json')).toBe(0)
  expect(await luis.run('history', '--json')).toBe(0)

  const received = JSON.parse(lucas.stdout.join('\n')) as { type: string; status?: string; summary?: string }[]
  expect(received.find((row) => row.type === 'review-result')).toMatchObject({ status: 'approved', summary: 'looks good' })
  const failed = JSON.parse(luis.stdout.join('\n')) as { state: string; error?: string }[]
  expect(failed.find((row) => row.state === 'failed')?.error).toBe('autor do PR não é o par que enviou')
})
