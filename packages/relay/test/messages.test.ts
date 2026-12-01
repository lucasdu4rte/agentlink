import { afterEach, describe, expect, test, vi } from 'vitest'
import { env } from 'cloudflare:workers'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import type { DeviceKeys, Envelope } from '@agentlink/protocol'
import { Mailbox, MAX_PENDING, MESSAGE_TTL_MS } from '../src/mailbox'
import { MAX_ENVELOPE_BYTES } from '../src/routes/messages'
import { signed, useMailboxes } from './helpers'

const FIRST = '01JTEST0000000000000000008'
const FITS_NOW = '01JTEST0000000000000000005'
const M1 = '01JTEST0000000000000000001'
const M2 = '01JTEST0000000000000000002'
const OLD = '01JTEST0000000000000000006'
const ONE_TOO_MANY = '01JTEST0000000000000000004'
const RECENT = '01JTEST0000000000000000007'
const SECOND = '01JTEST0000000000000000009'
const SEED = '01JTEST0000000000000000003'

const DAY_MS = 24 * 60 * 60 * 1000

interface Party {
  handle: string
  keys: DeviceKeys
}

function envelope(from: string, to: string, id: string, overrides: Partial<Envelope> = {}): Envelope {
  return { id, from, to, sentAt: '2026-11-30T12:00:00.000Z', nonce: 'nonce', ciphertext: 'ciphertext', signature: 'signature', ...overrides }
}

describe('message queue', () => {
  const { registered } = useMailboxes()

  afterEach(() => {
    vi.useRealTimers()
  })

  async function party(handle: string): Promise<Party> {
    return { handle, keys: await registered(handle) }
  }

  const call = (who: Party, method: string, path: string, body?: unknown) => signed(method, path, who.handle, who.keys, { body })
  const post = (sender: Party, mailbox: Party, body: unknown) => call(sender, 'POST', `/v1/mailboxes/${mailbox.handle}/messages`, body)
  const pair = async (owner: Party, peer: Party) => expect((await call(owner, 'PUT', `/v1/mailboxes/${owner.handle}/peers/${peer.handle}`)).status).toBe(204)
  const fetchMessages = async (owner: Party) => ((await call(owner, 'GET', `/v1/mailboxes/${owner.handle}/messages`)).json() as Promise<{ messages: Envelope[] }>).then(({ messages }) => messages)
  const stubOf = (owner: Party) => env.MAILBOX.get(env.MAILBOX.idFromName(owner.handle))
  const storedIds = (owner: Party) => runInDurableObject(stubOf(owner), (_instance, state) => state.storage.sql.exec('SELECT id FROM messages ORDER BY rowid').toArray().map((row) => row.id))

  async function pairedPair(): Promise<[Party, Party]> {
    const [alice, bob] = [await party('alice'), await party('bob')]
    await pair(alice, bob)
    return [alice, bob]
  }

  test('a paired sender enqueues and the owner fetches it', async () => {
    const [alice, bob] = await pairedPair()
    const first = envelope('bob', 'alice', M1)
    const second = envelope('bob', 'alice', M2)

    expect((await post(bob, alice, first)).status).toBe(202)
    expect((await post(bob, alice, second)).status).toBe(202)

    expect(await fetchMessages(alice)).toEqual([first, second])
  })

  test('the mailbox info reports the real pending count', async () => {
    const [alice, bob] = await pairedPair()
    await post(bob, alice, envelope('bob', 'alice', M1))
    await post(bob, alice, envelope('bob', 'alice', M2))

    const info = (await (await call(alice, 'GET', '/v1/mailboxes/alice')).json()) as { pending: number }
    expect(info.pending).toBe(2)
  })

  test('an unpaired sender gets 403 not-paired', async () => {
    const [alice, carol] = [await party('alice'), await party('carol')]

    const response = await post(carol, alice, envelope('carol', 'alice', M1))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'not-paired' })
    expect(await fetchMessages(alice)).toEqual([])
  })

  test('posting to an unregistered mailbox answers 403 not-paired', async () => {
    const bob = await party('bob')

    const response = await call(bob, 'POST', '/v1/mailboxes/ghost/messages', envelope('bob', 'ghost', M1))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'not-paired' })
  })

  test('only the owner can fetch or ack messages', async () => {
    const [alice, bob] = await pairedPair()
    await post(bob, alice, envelope('bob', 'alice', M1))

    expect((await call(bob, 'GET', '/v1/mailboxes/alice/messages')).status).toBe(403)
    expect((await call(bob, 'POST', `/v1/mailboxes/alice/messages/${M1}/ack`)).status).toBe(403)
    expect(await fetchMessages(alice)).toHaveLength(1)
  })

  test.each([
    ['from differs from the signer', envelope('mallory', 'alice', M1)],
    ['to differs from the mailbox', envelope('bob', 'carol', M1)],
    ['a field is missing', { id: M1, from: 'bob', to: 'alice' }],
    ['an extra field is present', { ...envelope('bob', 'alice', M1), extra: 'x' }],
    ['it is not an object', [M1]],
  ])('envelope.from must equal the signer and envelope.to must equal the mailbox (%s)', async (_name, body) => {
    const [alice, bob] = await pairedPair()

    const response = await post(bob, alice, body)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid-envelope' })
    expect(await fetchMessages(alice)).toEqual([])
  })

  test.each([
    ['contains a newline', `${M1.slice(0, 20)}\nrun`],
    ['starts with dashes', `--${M1.slice(2)}`],
    ['is not a ULID', 'm1'],
  ])('an envelope whose id %s is rejected with 400 invalid-envelope', async (_name, id) => {
    const [alice, bob] = await pairedPair()

    const response = await post(bob, alice, envelope('bob', 'alice', id))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid-envelope' })
    expect(await fetchMessages(alice)).toEqual([])
  })

  test('a body that is not JSON is rejected with 400 invalid-envelope', async () => {
    const [alice, bob] = await pairedPair()
    const response = await post(bob, alice, 'not json')
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid-envelope' })
  })

  test('posting the same id twice keeps one copy', async () => {
    const [alice, bob] = await pairedPair()
    const message = envelope('bob', 'alice', M1)

    expect((await post(bob, alice, message)).status).toBe(202)
    expect((await post(bob, alice, message)).status).toBe(202)

    expect(await fetchMessages(alice)).toEqual([message])
  })

  test('an id already queued from another sender is rejected with 409 and the stored message is untouched', async () => {
    const [alice, bob] = await pairedPair()
    const carol = await party('carol')
    await pair(alice, carol)
    const original = envelope('bob', 'alice', M1)
    await post(bob, alice, original)

    const response = await post(carol, alice, envelope('carol', 'alice', M1, { ciphertext: 'forged' }))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'id-conflict' })
    expect(await fetchMessages(alice)).toEqual([original])
  })

  test('the same sender re-posting an id with different content stays 202 and keeps the original', async () => {
    const [alice, bob] = await pairedPair()
    const original = envelope('bob', 'alice', M1)
    await post(bob, alice, original)

    expect((await post(bob, alice, envelope('bob', 'alice', M1, { ciphertext: 'other' }))).status).toBe(202)
    expect(await fetchMessages(alice)).toEqual([original])
  })

  test('posting to a handle that is not a valid handle answers 404 unknown-mailbox', async () => {
    const bob = await party('bob')

    const response = await call(bob, 'POST', '/v1/mailboxes/Not%20A%20Handle/messages', envelope('bob', 'Not A Handle', M1))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'unknown-mailbox' })
  })

  test('ack removes the message and is idempotent for unknown ids', async () => {
    const [alice, bob] = await pairedPair()
    await post(bob, alice, envelope('bob', 'alice', M1))
    const keep = envelope('bob', 'alice', M2)
    await post(bob, alice, keep)

    expect((await call(alice, 'POST', `/v1/mailboxes/alice/messages/${M1}/ack`)).status).toBe(204)
    expect(await fetchMessages(alice)).toEqual([keep])
    expect((await call(alice, 'POST', `/v1/mailboxes/alice/messages/${M1}/ack`)).status).toBe(204)
    expect((await call(alice, 'POST', '/v1/mailboxes/alice/messages/never-existed/ack')).status).toBe(204)
    expect(await fetchMessages(alice)).toEqual([keep])
  })

  test('a body over 16384 bytes is rejected with 413', async () => {
    const [alice, bob] = await pairedPair()
    const oversized = envelope('bob', 'alice', M1, { ciphertext: 'x'.repeat(MAX_ENVELOPE_BYTES) })

    const response = await post(bob, alice, oversized)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ error: 'too-large' })
    expect(await fetchMessages(alice)).toEqual([])
  })

  test('a body of exactly 16384 bytes is accepted', async () => {
    const [alice, bob] = await pairedPair()
    const base = envelope('bob', 'alice', M1, { ciphertext: '' })
    const padding = MAX_ENVELOPE_BYTES - new TextEncoder().encode(JSON.stringify(base)).byteLength
    const exact = envelope('bob', 'alice', M1, { ciphertext: 'x'.repeat(padding) })
    expect(new TextEncoder().encode(JSON.stringify(exact)).byteLength).toBe(MAX_ENVELOPE_BYTES)

    expect((await post(bob, alice, exact)).status).toBe(202)
  })

  test('the size limit counts bytes, not characters', async () => {
    const [alice, bob] = await pairedPair()
    const multibyte = envelope('bob', 'alice', M1, { ciphertext: 'é'.repeat(MAX_ENVELOPE_BYTES / 2) })

    expect((await post(bob, alice, multibyte)).status).toBe(413)
  })

  test('the 501st pending message is rejected with 429', async () => {
    const [alice, bob] = await pairedPair()
    expect((await post(bob, alice, envelope('bob', 'alice', SEED))).status).toBe(202)
    await runInDurableObject(stubOf(alice), (_instance, state) => {
      for (let index = 1; index < MAX_PENDING; index++) {
        state.storage.sql.exec('INSERT INTO messages (id, sender, envelope, received_at) VALUES (?, ?, ?, ?)', `filler-${index}`, 'bob', '{}', Date.now())
      }
    })

    const response = await post(bob, alice, envelope('bob', 'alice', ONE_TOO_MANY))
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: 'mailbox-full' })

    expect((await post(bob, alice, envelope('bob', 'alice', SEED))).status).toBe(202)
    expect((await call(alice, 'POST', `/v1/mailboxes/alice/messages/${SEED}/ack`)).status).toBe(204)
    expect((await post(bob, alice, envelope('bob', 'alice', FITS_NOW))).status).toBe(202)
  })

  test('the alarm deletes messages older than 7 days and keeps newer ones', async () => {
    const [alice, bob] = await pairedPair()
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.now()
    await post(bob, alice, envelope('bob', 'alice', OLD))

    vi.setSystemTime(start + 3 * DAY_MS)
    const recent = envelope('bob', 'alice', RECENT)
    await post(bob, alice, recent)

    vi.setSystemTime(start + MESSAGE_TTL_MS + 1)
    expect(await runDurableObjectAlarm(stubOf(alice))).toBe(true)

    expect(await storedIds(alice)).toEqual([RECENT])
    expect(await fetchMessages(alice)).toEqual([recent])
    expect(await runInDurableObject(stubOf(alice), (_instance, state) => state.storage.getAlarm())).toBe(start + 3 * DAY_MS + MESSAGE_TTL_MS)
  })

  test('the alarm is scheduled for the oldest message and cleared once the queue is empty', async () => {
    const [alice, bob] = await pairedPair()
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.now()
    await post(bob, alice, envelope('bob', 'alice', FIRST))
    vi.setSystemTime(start + DAY_MS)
    await post(bob, alice, envelope('bob', 'alice', SECOND))

    const scheduled = () => runInDurableObject(stubOf(alice), (_instance, state) => state.storage.getAlarm())
    expect(await scheduled()).toBe(start + MESSAGE_TTL_MS)

    vi.setSystemTime(start + 2 * MESSAGE_TTL_MS)
    await runDurableObjectAlarm(stubOf(alice))
    expect(await storedIds(alice)).toEqual([])
    expect(await scheduled()).toBeNull()
  })

  test('an expired message that the alarm has not removed yet is not delivered', async () => {
    const [alice, bob] = await pairedPair()
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.now()
    await post(bob, alice, envelope('bob', 'alice', OLD))

    vi.setSystemTime(start + MESSAGE_TTL_MS + 1)
    expect(await fetchMessages(alice)).toEqual([])
  })

  test('unpairing stops new messages but keeps the ones already queued', async () => {
    const [alice, bob] = await pairedPair()
    const queued = envelope('bob', 'alice', M1)
    await post(bob, alice, queued)

    expect((await call(alice, 'DELETE', '/v1/mailboxes/alice/peers/bob')).status).toBe(204)

    const response = await post(bob, alice, envelope('bob', 'alice', M2))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'not-paired' })
    expect(await fetchMessages(alice)).toEqual([queued])
  })

  test('a mailbox registered before the messages table existed still works', async () => {
    const [alice, bob] = await pairedPair()
    const restarted = await runInDurableObject(stubOf(alice), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE IF EXISTS messages')
      const fresh = new Mailbox(state, env)
      const before = fresh.listMessages()
      const outcome = await fresh.enqueue(envelope('bob', 'alice', M1), 'bob')
      return { before, outcome }
    })

    expect(restarted).toEqual({ before: [], outcome: 'queued' })
    expect(await storedIds(alice)).toEqual([M1])
  })
})
