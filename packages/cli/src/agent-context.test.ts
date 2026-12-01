import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createFakeRelay, type FakeRelay } from '../test/fake-relay'
import { createPairedDevices, type Device, type PairedDevices } from '../test/harness'
import { AGENT_CONTEXT_ENV, AGENT_REQUEST_ENV } from './config'
import type { PullRequestInfo } from './github'
import { openMessaging } from './inbound'
import { startReview } from './review-submit'

const PR_URL = 'https://github.com/labflix/api/pull/42'
const REFUSAL = 'Este comando não pode ser executado pelo agente revisor.'

let relay: FakeRelay
let devices: PairedDevices
let lucas: Device
let luis: Device

function pullRequest(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return { owner: 'labflix', repo: 'api', number: 42, author: 'luis-gh', state: 'OPEN', baseRefName: 'production', headRefOid: 'abc', checks: 'none', ...overrides }
}

beforeEach(async () => {
  relay = createFakeRelay()
  devices = await createPairedDevices(relay)
  lucas = devices.reviewer
  luis = devices.author
  lucas.github.addPr(pullRequest())
})

afterEach(() => devices.cleanup())

async function heldRequest(): Promise<string> {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  await lucas.run('inbox')
  const [stored] = (await lucas.deps.store()).list({ direction: 'in' })
  return stored!.id
}

function enterAgentContext(requestId?: string): void {
  lucas.deps.env[AGENT_CONTEXT_ENV] = '1'
  if (requestId !== undefined) lucas.deps.env[AGENT_REQUEST_ENV] = requestId
  lucas.stderr.length = 0
}

test('run cannot release a held request from the agent context', async () => {
  const id = await heldRequest()
  enterAgentContext()

  expect(await lucas.run('run', id)).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect((await lucas.deps.store()).get(id)).toMatchObject({ state: 'pending', released: false })
})

test('decline cannot close a request from the agent context', async () => {
  const id = await heldRequest()
  enterAgentContext()

  expect(await lucas.run('decline', id)).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect((await lucas.deps.store()).get(id)?.state).toBe('pending')
  expect(relay.queued('luis')).toEqual([])
})

test('send cannot message a peer from the agent context', async () => {
  enterAgentContext()

  expect(await lucas.run('send', 'luis', 'review-request', '--pr', PR_URL)).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect(relay.queued('luis')).toEqual([])
})

test('unpair cannot remove a peer from the agent context', async () => {
  enterAgentContext()

  expect(await lucas.run('unpair', 'luis')).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect(Object.keys(lucas.config().peers)).toEqual(['luis'])
})

test('ack cannot close a message from the agent context', async () => {
  const id = await heldRequest()
  enterAgentContext()

  expect(await lucas.run('ack', id)).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect((await lucas.deps.store()).get(id)?.state).toBe('pending')
})

test('inbox does not fetch from the relay in the agent context', async () => {
  await luis.run('send', 'lucas', 'review-request', '--pr', PR_URL)
  enterAgentContext()

  expect(await lucas.run('inbox')).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect((await lucas.deps.store()).list()).toEqual([])
})

test.each([
  ['history', []],
  ['status', []],
  ['init', ['lucas', '--relay', 'https://other.example']],
  ['pair', ['create']],
  ['service', ['install']],
  ['service', ['uninstall']],
  ['skill', ['install']],
])('%s is refused in the agent context', async (name, args) => {
  const before = lucas.config()
  enterAgentContext()

  expect(await lucas.run(name, ...args)).toBe(1)

  expect(lucas.stderr).toEqual([REFUSAL])
  expect(lucas.config()).toEqual(before)
})

test('an unknown command or a bare review is refused in the agent context', async () => {
  enterAgentContext()

  expect(await lucas.run('review')).toBe(1)
  expect(await lucas.run('review', 'merge')).toBe(1)
  expect(await lucas.run('nope')).toBe(1)
})

test('review show and review submit still work in the agent context', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'dev' }))
  const id = await heldRequest()
  await startReview(await openMessaging(lucas.deps), id)
  enterAgentContext(id)

  expect(await lucas.run('review', 'show', id, '--json')).toBe(0)
  expect(await lucas.run('review', 'submit', id, '--approve', '--body', 'ok')).toBe(0)

  expect(lucas.stderr).toEqual([])
  expect(lucas.github.reviews).toHaveLength(1)
})

test('review submit refuses --body-file from the agent context without reading it', async () => {
  lucas.github.addPr(pullRequest({ baseRefName: 'dev' }))
  const id = await heldRequest()
  await startReview(await openMessaging(lucas.deps), id)
  enterAgentContext(id)

  expect(await lucas.run('review', 'submit', id, '--approve', '--body-file', '/nonexistent/body.md')).toBe(1)

  expect(lucas.stderr).toEqual(['O agente revisor deve usar --body; --body-file não é permitido.'])
  expect(lucas.github.reviews).toEqual([])
  expect((await lucas.deps.store()).get(id)?.state).toBe('processing')
})

const FOREIGN_REQUEST = 'O agente revisor só pode atuar no pedido que recebeu.'

async function processingRequests(): Promise<{ own: string; other: string }> {
  lucas.github.addPr(pullRequest({ baseRefName: 'dev' }))
  const own = await heldRequest()
  lucas.github.addPr(pullRequest({ number: 43, baseRefName: 'dev' }))
  await luis.run('send', 'lucas', 'review-request', '--pr', 'https://github.com/labflix/api/pull/43')
  await lucas.run('inbox')
  const other = (await lucas.deps.store()).list({ direction: 'in' }).find((message) => message.id !== own)!.id
  const messaging = await openMessaging(lucas.deps)
  await startReview(messaging, own)
  await startReview(messaging, other)
  return { own, other }
}

test('review show and submit refuse a request other than the one assigned to the agent', async () => {
  const { own, other } = await processingRequests()
  enterAgentContext(own)

  expect(await lucas.run('review', 'show', other)).toBe(1)
  expect(await lucas.run('review', 'submit', other, '--approve', '--body', 'ok')).toBe(1)

  expect(lucas.stderr).toEqual([FOREIGN_REQUEST, FOREIGN_REQUEST])
  expect(lucas.github.reviews).toEqual([])
  expect((await lucas.deps.store()).get(other)?.state).toBe('processing')
})

test('review show and submit refuse every request when none is assigned to the agent', async () => {
  const { own } = await processingRequests()
  enterAgentContext()

  expect(await lucas.run('review', 'show', own)).toBe(1)
  expect(await lucas.run('review', 'submit', own, '--approve', '--body', 'ok')).toBe(1)

  expect(lucas.stderr).toEqual([FOREIGN_REQUEST, FOREIGN_REQUEST])
  expect(lucas.github.reviews).toEqual([])
})

test('outside the agent context the assigned request variable is not required', async () => {
  const { other } = await processingRequests()

  expect(await lucas.run('review', 'show', other)).toBe(0)
})
