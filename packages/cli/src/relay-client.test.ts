import { beforeEach, expect, test } from 'bun:test'
import { generateDeviceKeys, verifyRequest, type DeviceKeys, type Envelope, type PublicIdentity, toPublicIdentity } from '@agentlink/protocol'
import { describeRelayError } from './errors'
import {
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  RECONNECT_DELAYS_MS,
  RelayClient,
  RelayError,
  type ConnectionState,
  type RelaySocket,
} from './relay-client'
import { createFakeRelay, INVITE_SECRET, type FakeRelay } from '../test/fake-relay'
import { FakeTimers, flush } from '../test/fake-timers'

const RELAY_URL = 'https://relay.test'

let relay: FakeRelay
let timers: FakeTimers
let seenRequests: Request[]
let seenSocketHeaders: Record<string, string>[]

interface Party {
  handle: string
  keys: DeviceKeys
  client: RelayClient
}

function clientFor(handle: string, keys: DeviceKeys, overrides: Partial<ConstructorParameters<typeof RelayClient>[0]> = {}): RelayClient {
  return new RelayClient({
    relayUrl: RELAY_URL,
    handle,
    keys,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      seenRequests.push(new Request(String(input), init))
      return relay.fetch(input, init)
    }) as typeof fetch,
    now: relay.now,
    createSocket: (url, headers) => {
      seenSocketHeaders.push(headers)
      return relay.openSocket(url, headers)
    },
    timers,
    ...overrides,
  })
}

async function registered(handle: string): Promise<Party> {
  const keys = generateDeviceKeys()
  const client = clientFor(handle, keys)
  await client.register(INVITE_SECRET)
  return { handle, keys, client }
}

const MESSAGE_ID = '01JTEST0000000000000000001'

function envelope(from: string, to: string, id: string): Envelope {
  return { id, from, to, sentAt: '2026-11-30T12:00:00.000Z', nonce: 'n', ciphertext: 'c', signature: 's' }
}

async function pairedParties(): Promise<{ alice: Party; bob: Party }> {
  const alice = await registered('alice')
  const bob = await registered('bob')
  await bob.client.putPeer('alice')
  await alice.client.putPeer('bob')
  return { alice, bob }
}

beforeEach(() => {
  relay = createFakeRelay()
  timers = new FakeTimers()
  seenRequests = []
  seenSocketHeaders = []
})

test('every request carries the three signature headers', async () => {
  const { alice, bob } = await pairedParties()
  seenRequests = []

  await alice.client.mailboxStatus()
  await alice.client.createPairing()
  await alice.client.listPeers()
  await alice.client.send(envelope('alice', 'bob', MESSAGE_ID))
  await bob.client.fetchPending()
  await bob.client.ack(MESSAGE_ID)
  await alice.client.deletePeer('bob')

  expect(seenRequests).toHaveLength(7)
  for (const request of seenRequests) {
    const handle = request.headers.get('x-agentlink-handle')!
    const signer = handle === 'alice' ? alice : bob
    const body = await request.clone().text()
    const verdict = verifyRequest({
      method: request.method,
      path: new URL(request.url).pathname,
      body,
      timestamp: request.headers.get('x-agentlink-timestamp')!,
      signature: request.headers.get('x-agentlink-signature')!,
      signPublic: toPublicIdentity(signer.handle, signer.keys).signPublic,
      now: relay.now(),
    })
    expect(verdict).toEqual({ ok: true })
  }
})

test('the websocket upgrade is signed like any owner request', async () => {
  const { alice } = await pairedParties()
  const connection = alice.client.connect({ onEnvelope: async () => {} })
  await flush()
  connection.close()

  const headers = seenSocketHeaders[0]!
  expect(headers['x-agentlink-handle']).toBe('alice')
  expect(
    verifyRequest({
      method: 'GET',
      path: '/v1/mailboxes/alice/ws',
      body: '',
      timestamp: headers['x-agentlink-timestamp']!,
      signature: headers['x-agentlink-signature']!,
      signPublic: toPublicIdentity('alice', alice.keys).signPublic,
      now: relay.now(),
    }),
  ).toEqual({ ok: true })
})

test('a 401 clock-skew becomes a RelayError the CLI prints as "relógio do sistema fora de sincronia"', async () => {
  const keys = generateDeviceKeys()
  await clientFor('alice', keys).register(INVITE_SECRET)
  const skewed = clientFor('alice', keys, { now: () => new Date(relay.now().getTime() + 5 * 60_000) })

  const error = await skewed.listPeers().catch((caught: unknown) => caught)

  expect(error).toBeInstanceOf(RelayError)
  expect(error).toMatchObject({ status: 401, code: 'clock-skew' })
  expect(describeRelayError(error as RelayError)).toContain('relógio do sistema fora de sincronia')
})

test('relay error codes keep their status', async () => {
  const { alice } = await pairedParties()
  const error = await alice.client.redeemPairing('alice', '000000').catch((caught: unknown) => caught)
  expect(error).toMatchObject({ status: 400, code: 'invalid-request' })
  const unknown = await alice.client.putPeer('ghost').catch((caught: unknown) => caught)
  expect(unknown).toMatchObject({ status: 404, code: 'unknown-mailbox' })
})

test('a network failure becomes RelayError code "unreachable"', async () => {
  const client = clientFor('alice', generateDeviceKeys(), {
    fetch: (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch,
  })
  const error = await client.listPeers().catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(RelayError)
  expect(error).toMatchObject({ status: 0, code: 'unreachable' })
})

test('a request that outlives the timeout becomes RelayError code "unreachable"', async () => {
  const hanging = (async (_input: string | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })) as typeof fetch
  const client = clientFor('alice', generateDeviceKeys(), { fetch: hanging, requestTimeoutMs: 20 })

  const error = await client.mailboxStatus().catch((caught: unknown) => caught)

  expect(error).toBeInstanceOf(RelayError)
  expect(error).toMatchObject({ status: 0, code: 'unreachable' })
})

test('requests carry an abort signal by default', async () => {
  const { alice } = await pairedParties()
  await alice.client.mailboxStatus()
  expect(seenRequests.at(-1)?.signal).toBeDefined()
})

test('createPairing reports the expiry as an ISO timestamp', async () => {
  const { alice } = await pairedParties()
  const pairing = await alice.client.createPairing()
  expect(pairing.code).toMatch(/^\d{6}$/)
  expect(pairing.expiresAt).toBe(new Date(relay.now().getTime() + 600_000).toISOString())
})

test('connect acks an envelope only after onEnvelope resolves', async () => {
  const { alice, bob } = await pairedParties()
  let finish: () => void = () => {}
  const received: string[] = []
  const connection = bob.client.connect({
    onEnvelope: (incoming) => {
      received.push(incoming.id)
      return new Promise<void>((resolve) => {
        finish = resolve
      })
    },
  })
  await alice.client.send(envelope('alice', 'bob', MESSAGE_ID))
  await flush()

  expect(received).toEqual([MESSAGE_ID])
  expect(relay.queued('bob')).toHaveLength(1)

  finish()
  await flush()

  expect(relay.queued('bob')).toHaveLength(0)
  connection.close()
})

test('connect leaves an envelope on the relay when onEnvelope asks to keep it', async () => {
  const { alice, bob } = await pairedParties()
  const errors: unknown[] = []
  const connection = bob.client.connect({ onEnvelope: async () => 'keep', onError: (error) => errors.push(error) })
  await alice.client.send(envelope('alice', 'bob', MESSAGE_ID))
  await flush()

  expect(relay.queued('bob')).toHaveLength(1)
  expect(errors).toEqual([])
  connection.close()
})

test('connect delivers messages queued before it connected', async () => {
  const { alice, bob } = await pairedParties()
  await alice.client.send(envelope('alice', 'bob', MESSAGE_ID))
  const received: string[] = []
  const connection = bob.client.connect({
    onEnvelope: async (incoming) => {
      received.push(incoming.id)
    },
  })
  await flush()
  expect(received).toEqual([MESSAGE_ID])
  expect(relay.queued('bob')).toHaveLength(0)
  connection.close()
})

test('connect does not ack when onEnvelope rejects', async () => {
  const { alice, bob } = await pairedParties()
  const errors: unknown[] = []
  const connection = bob.client.connect({
    onEnvelope: async () => {
      throw new Error('disk full')
    },
    onError: (error) => errors.push(error),
  })
  await alice.client.send(envelope('alice', 'bob', MESSAGE_ID))
  await flush()

  expect(relay.queued('bob')).toHaveLength(1)
  expect(errors).toHaveLength(1)
  connection.close()
})

test('no pong within 10s closes the socket and reconnects', async () => {
  const { bob } = await pairedParties()
  const states: ConnectionState[] = []
  const connection = bob.client.connect({ onEnvelope: async () => {}, onStateChange: (state) => states.push(state) })
  await flush()
  expect(states).toEqual(['connected'])

  relay.dropPongs()
  await timers.advance(PING_INTERVAL_MS)
  await timers.advance(PONG_TIMEOUT_MS)
  expect(states).toEqual(['connected', 'reconnecting'])

  relay.dropPongs(false)
  await timers.advance(RECONNECT_DELAYS_MS[0]!)
  await flush()
  expect(states).toEqual(['connected', 'reconnecting', 'connected'])
  expect(seenSocketHeaders).toHaveLength(2)
  connection.close()
})

test('a pong keeps the connection alive across ping intervals', async () => {
  const { bob } = await pairedParties()
  const states: ConnectionState[] = []
  const connection = bob.client.connect({ onEnvelope: async () => {}, onStateChange: (state) => states.push(state) })
  await flush()

  for (let round = 0; round < 3; round += 1) {
    await timers.advance(PING_INTERVAL_MS)
    await flush()
  }

  expect(states).toEqual(['connected'])
  expect(seenSocketHeaders).toHaveLength(1)
  connection.close()
})

function failingSocket(): RelaySocket {
  const closers: Array<(event: { code: number; reason: string }) => void> = []
  queueMicrotask(() => closers.forEach((close) => close({ code: 1006, reason: '' })))
  return {
    addEventListener: ((type: string, listener: (event: { code: number; reason: string }) => void) => {
      if (type === 'close') closers.push(listener)
    }) as RelaySocket['addEventListener'],
    send: () => {},
    close: () => {},
  }
}

test('reconnect delays follow 1s, 2s, 5s, 15s, 30s, 60s and stay at 60s', async () => {
  const { bob } = await pairedParties()
  let attempts = 0
  const client = clientFor('bob', bob.keys, {
    createSocket: () => {
      attempts += 1
      return failingSocket()
    },
  })
  const connection = client.connect({ onEnvelope: async () => {} })
  await flush()
  expect(attempts).toBe(1)

  const delays = [...RECONNECT_DELAYS_MS, 60_000, 60_000]
  for (const [index, delay] of delays.entries()) {
    await timers.advance(delay - 1)
    await flush()
    expect(attempts).toBe(index + 1)
    await timers.advance(1)
    await flush()
    expect(attempts).toBe(index + 2)
  }
  connection.close()
})

test('a successful connection resets the delay', async () => {
  const { bob } = await pairedParties()
  let attempts = 0
  let healthy = false
  const client = clientFor('bob', bob.keys, {
    createSocket: (url, headers) => {
      attempts += 1
      return healthy ? relay.openSocket(url, headers) : failingSocket()
    },
  })
  const connection = client.connect({ onEnvelope: async () => {} })
  await flush()
  await timers.advance(1_000)
  await flush()
  await timers.advance(2_000)
  await flush()
  expect(attempts).toBe(3)

  healthy = true
  await timers.advance(5_000)
  await flush()
  expect(attempts).toBe(4)
  expect(relay.openSocketCount('bob')).toBe(1)

  relay.dropSockets('bob')
  await flush()
  const before = attempts
  await timers.advance(1_000)
  await flush()
  expect(attempts).toBe(before + 1)
  connection.close()
})

test('close code 4000 stops reconnecting and reports "replaced"', async () => {
  const { bob } = await pairedParties()
  const states: ConnectionState[] = []
  const first = bob.client.connect({ onEnvelope: async () => {}, onStateChange: (state) => states.push(state) })
  await flush()
  const second = bob.client.connect({ onEnvelope: async () => {} })
  await flush()

  expect(states).toEqual(['connected', 'replaced'])
  await timers.advance(RECONNECT_DELAYS_MS[0]! * 10)
  await flush()
  expect(seenSocketHeaders).toHaveLength(2)
  expect(timers.pending()).toBe(1)
  first.close()
  second.close()
})

test('closing the connection stops pings and reconnects', async () => {
  const { bob } = await pairedParties()
  const connection = bob.client.connect({ onEnvelope: async () => {} })
  await flush()
  connection.close()
  await timers.advance(PING_INTERVAL_MS * 3)
  expect(timers.pending()).toBe(0)
  expect(seenSocketHeaders).toHaveLength(1)
})

test('identities from the relay round-trip through the client', async () => {
  const { alice } = await pairedParties()
  const peers: PublicIdentity[] = await alice.client.listPeers()
  expect(peers.map((peer) => peer.handle)).toEqual(['bob'])
})
