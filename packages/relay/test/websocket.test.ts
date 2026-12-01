import { describe, expect, test } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { signRequest, type DeviceKeys, type Envelope } from '@agentlink/protocol'
import { relay, signed, useMailboxes } from './helpers'

const M1 = '01JTEST0000000000000000001'
const M2 = '01JTEST0000000000000000002'

interface Party {
  handle: string
  keys: DeviceKeys
}

function envelope(from: string, to: string, id: string): Envelope {
  return { id, from, to, sentAt: '2026-11-30T12:00:00.000Z', nonce: 'nonce', ciphertext: 'ciphertext', signature: 'signature' }
}

interface Connection {
  socket: WebSocket
  received: string[]
  closed: Promise<{ code: number; reason: string }>
  next(): Promise<string>
}

function wrap(socket: WebSocket): Connection {
  const received: string[] = []
  const waiting: Array<(text: string) => void> = []
  socket.addEventListener('message', (event) => {
    const text = String(event.data)
    const waiter = waiting.shift()
    if (waiter) return waiter(text)
    received.push(text)
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener('close', (event) => {
      socket.close(event.code === 1005 ? 1000 : event.code)
      resolve({ code: event.code, reason: event.reason })
    })
  })
  const next = () => {
    const text = received.shift()
    return text === undefined ? new Promise<string>((resolve) => waiting.push(resolve)) : Promise.resolve(text)
  }
  return { socket, received, closed, next }
}

describe('websocket delivery', () => {
  const { registered } = useMailboxes()
  const open: Connection[] = []

  async function party(handle: string): Promise<Party> {
    return { handle, keys: await registered(handle) }
  }

  const upgrade = (owner: Party, headers: Record<string, string> = { Upgrade: 'websocket' }) => {
    const path = `/v1/mailboxes/${owner.handle}/ws`
    const signature = signRequest({ method: 'GET', path, body: '', handle: owner.handle, keys: owner.keys })
    return relay(path, { headers: { ...signature, ...headers } })
  }

  async function connect(owner: Party): Promise<Connection> {
    const response = await upgrade(owner)
    expect(response.status).toBe(101)
    const socket = response.webSocket!
    socket.accept()
    const connection = wrap(socket)
    open.push(connection)
    return connection
  }

  const post = (sender: Party, mailbox: Party, body: Envelope) => signed('POST', `/v1/mailboxes/${mailbox.handle}/messages`, sender.handle, sender.keys, { body })
  const pending = async (owner: Party) => {
    const response = await signed('GET', `/v1/mailboxes/${owner.handle}/messages`, owner.handle, owner.keys)
    return ((await response.json()) as { messages: Envelope[] }).messages
  }
  const pair = async (owner: Party, peer: Party) => expect((await signed('PUT', `/v1/mailboxes/${owner.handle}/peers/${peer.handle}`, owner.handle, owner.keys)).status).toBe(204)
  const frame = (message: Envelope) => ({ type: 'message', envelope: message })

  async function pairedPair(): Promise<[Party, Party]> {
    const [alice, bob] = [await party('alice'), await party('bob')]
    await pair(alice, bob)
    return [alice, bob]
  }

  async function closeAll() {
    for (const connection of open.splice(0)) {
      if (connection.socket.readyState !== WebSocket.CLOSED) connection.socket.close(1000)
    }
  }

  const finish = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } finally {
      await closeAll()
    }
  }

  test('pending messages are delivered right after connecting, in order', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      const [first, second] = [envelope('bob', 'alice', M1), envelope('bob', 'alice', M2)]
      await post(bob, alice, first)
      await post(bob, alice, second)

      const connection = await connect(alice)

      expect(JSON.parse(await connection.next())).toEqual(frame(first))
      expect(JSON.parse(await connection.next())).toEqual(frame(second))
    }))

  test('a message enqueued while connected is pushed immediately', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      const connection = await connect(alice)
      const message = envelope('bob', 'alice', M1)

      expect((await post(bob, alice, message)).status).toBe(202)

      expect(JSON.parse(await connection.next())).toEqual(frame(message))
    }))

  test('an ack frame removes the message from the queue', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      await post(bob, alice, envelope('bob', 'alice', M1))
      const keep = envelope('bob', 'alice', M2)
      await post(bob, alice, keep)
      const connection = await connect(alice)
      await connection.next()
      await connection.next()

      connection.socket.send(JSON.stringify({ type: 'ack', id: M1 }))
      connection.socket.send('ping')
      expect(await connection.next()).toBe('pong')

      expect(await pending(alice)).toEqual([keep])
    }))

  test('an ack frame for an unknown id is ignored', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      const message = envelope('bob', 'alice', M1)
      await post(bob, alice, message)
      const connection = await connect(alice)
      await connection.next()

      connection.socket.send(JSON.stringify({ type: 'ack', id: 'never-existed' }))
      connection.socket.send('ping')
      expect(await connection.next()).toBe('pong')

      expect(await pending(alice)).toEqual([message])
    }))

  test('an unacked message is delivered again on the next connection', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      const message = envelope('bob', 'alice', M1)
      await post(bob, alice, message)
      const first = await connect(alice)
      expect(JSON.parse(await first.next())).toEqual(frame(message))
      first.socket.close(1000)
      await first.closed

      const second = await connect(alice)

      expect(JSON.parse(await second.next())).toEqual(frame(message))
    }))

  test('ping gets pong', () =>
    finish(async () => {
      const [alice] = await pairedPair()
      const connection = await connect(alice)

      connection.socket.send('ping')

      expect(await connection.next()).toBe('pong')
    }))

  test('a second connection replaces the first with close code 4000', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      const first = await connect(alice)
      const second = await connect(alice)

      expect(await first.closed).toEqual({ code: 4000, reason: 'replaced' })

      const message = envelope('bob', 'alice', M1)
      await post(bob, alice, message)
      expect(JSON.parse(await second.next())).toEqual(frame(message))
    }))

  test('a message enqueued right after a replace is stored and reaches the new socket', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      await connect(alice)
      const second = await connect(alice)

      const message = envelope('bob', 'alice', M1)
      expect((await post(bob, alice, message)).status).toBe(202)

      expect(JSON.parse(await second.next())).toEqual(frame(message))
      expect(await pending(alice)).toEqual([message])
    }))

  test('a socket that throws on send does not fail the enqueue or skip later sockets', () =>
    finish(async () => {
      const [alice] = await pairedPair()
      const live = await connect(alice)
      const dying = { send: () => { throw new TypeError('socket is closing') }, close: () => { throw new TypeError('socket is closing') } }

      const stub = env.MAILBOX.get(env.MAILBOX.idFromName('alice'))
      const result = await runInDurableObject(stub, async (mailbox, state) => {
        const original = state.getWebSockets.bind(state)
        state.getWebSockets = () => [dying as unknown as WebSocket, ...original()]
        try {
          return await mailbox.enqueue(envelope('bob', 'alice', M1), 'bob')
        } finally {
          state.getWebSockets = original
        }
      })

      expect(result).toBe('queued')
      expect(JSON.parse(await live.next())).toEqual(frame(envelope('bob', 'alice', M1)))
      expect(await pending(alice)).toEqual([envelope('bob', 'alice', M1)])
    }))

  test('upgrade without a valid signature is rejected with 401', async () => {
    const [alice] = await pairedPair()

    const unsigned = await relay('/v1/mailboxes/alice/ws', { headers: { Upgrade: 'websocket' } })
    expect(unsigned.status).toBe(401)
    expect(unsigned.webSocket).toBeNull()

    const wrongKeys = await upgrade({ handle: alice.handle, keys: (await party('carol')).keys })
    expect(wrongKeys.status).toBe(401)
  })

  test("another mailbox's upgrade is rejected with 403", async () => {
    const [, bob] = await pairedPair()

    const response = await relay('/v1/mailboxes/alice/ws', {
      headers: { ...signRequest({ method: 'GET', path: '/v1/mailboxes/alice/ws', body: '', handle: bob.handle, keys: bob.keys }), Upgrade: 'websocket' },
    })

    expect(response.status).toBe(403)
  })

  test('a request without Upgrade: websocket answers 426 upgrade-required', async () => {
    const [alice] = await pairedPair()

    const response = await upgrade(alice, {})

    expect(response.status).toBe(426)
    expect(await response.json()).toEqual({ error: 'upgrade-required' })
  })

  test('a malformed frame is ignored and the socket stays open', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      const connection = await connect(alice)

      for (const junk of ['not json', '{"type":"ack"}', '{"type":"ack","id":7}', '{"type":"other"}', 'null', '[]']) connection.socket.send(junk)
      connection.socket.send(new Uint8Array([1, 2, 3]))
      connection.socket.send('ping')
      expect(await connection.next()).toBe('pong')

      const message = envelope('bob', 'alice', M1)
      await post(bob, alice, message)
      expect(JSON.parse(await connection.next())).toEqual(frame(message))
      expect(connection.socket.readyState).toBe(WebSocket.OPEN)
    }))

  test('an expired message is never pushed', () =>
    finish(async () => {
      const [alice, bob] = await pairedPair()
      await post(bob, alice, envelope('bob', 'alice', M1))
      await runInDurableObject(env.MAILBOX.get(env.MAILBOX.idFromName('alice')), (_instance, state) => {
        state.storage.sql.exec('UPDATE messages SET received_at = 1')
      })

      const connection = await connect(alice)
      connection.socket.send('ping')

      expect(await connection.next()).toBe('pong')
    }))
})
