import { afterEach, describe, expect, test, vi } from 'vitest'
import { toPublicIdentity, type DeviceKeys } from '@agentlink/protocol'
import { signed, useMailboxes } from './helpers'

const PAIRING_TTL_MS = 600_000

interface Party {
  handle: string
  keys: DeviceKeys
}

describe('pairing codes and peer lists', () => {
  const { registered } = useMailboxes()

  afterEach(() => {
    vi.useRealTimers()
  })

  async function party(handle: string): Promise<Party> {
    return { handle, keys: await registered(handle) }
  }

  const call = (who: Party, method: string, path: string, body?: unknown) => signed(method, path, who.handle, who.keys, { body })
  const createCode = async (owner: Party) => ((await call(owner, 'POST', `/v1/mailboxes/${owner.handle}/pairing`)).json() as Promise<{ code: string; expiresAt: number }>).then(({ code }) => code)
  const redeem = (joiner: Party, owner: Party, code: string) => call(joiner, 'POST', `/v1/mailboxes/${owner.handle}/pairing/redeem`, { code })
  const peersOf = async (owner: Party) => ((await call(owner, 'GET', `/v1/mailboxes/${owner.handle}/peers`)).json() as Promise<{ peers: unknown[] }>).then(({ peers }) => peers)
  const wrongCodeFor = (code: string) => (code === '000000' ? '000001' : '000000')

  test('code is 6 digits and expires in 10 minutes', async () => {
    const alice = await party('alice')
    vi.useFakeTimers({ toFake: ['Date'] })
    const now = Date.now()

    const response = await call(alice, 'POST', '/v1/mailboxes/alice/pairing')
    expect(response.status).toBe(201)
    const { code, expiresAt } = (await response.json()) as { code: string; expiresAt: number }
    expect(code).toMatch(/^\d{6}$/)
    expect(expiresAt - now).toBe(PAIRING_TTL_MS)
  })

  test('redeeming adds the joiner to the owner peers and returns the owner identity', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const code = await createCode(alice)

    const response = await redeem(bob, alice, code)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ identity: toPublicIdentity('alice', alice.keys) })
    expect(await peersOf(alice)).toEqual([toPublicIdentity('bob', bob.keys)])
  })

  test('a code works once', async () => {
    const [alice, bob, carol] = [await party('alice'), await party('bob'), await party('carol')]
    const code = await createCode(alice)
    expect((await redeem(bob, alice, code)).status).toBe(200)

    const second = await redeem(carol, alice, code)
    expect(second.status).toBe(410)
    expect(await second.json()).toEqual({ error: 'code-expired' })
    expect(await peersOf(alice)).toEqual([toPublicIdentity('bob', bob.keys)])
  })

  test('five wrong attempts burn the code', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const code = await createCode(alice)

    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await redeem(bob, alice, wrongCodeFor(code))
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'wrong-code' })
    }
    const burned = await redeem(bob, alice, code)
    expect(burned.status).toBe(410)
    expect(await peersOf(alice)).toEqual([])
  })

  test('four wrong attempts leave the code usable', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const code = await createCode(alice)
    for (let attempt = 0; attempt < 4; attempt++) await redeem(bob, alice, wrongCodeFor(code))
    expect((await redeem(bob, alice, code)).status).toBe(200)
  })

  test('an expired code is rejected', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    vi.useFakeTimers({ toFake: ['Date'] })
    const code = await createCode(alice)

    vi.setSystemTime(Date.now() + PAIRING_TTL_MS)
    const atTheLimit = await redeem(bob, alice, wrongCodeFor(code))
    expect(atTheLimit.status).toBe(403)

    vi.setSystemTime(Date.now() + 1)
    const expired = await redeem(bob, alice, code)
    expect(expired.status).toBe(410)
    expect(await expired.json()).toEqual({ error: 'code-expired' })
  })

  test('creating a new code invalidates the previous one', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const first = await createCode(alice)
    const second = await createCode(alice)
    expect(second).not.toBe(first)

    expect((await redeem(bob, alice, first)).status).toBe(403)
    expect((await redeem(bob, alice, second)).status).toBe(200)
  })

  test('redeeming your own code is an invalid request', async () => {
    const alice = await party('alice')
    const code = await createCode(alice)
    const response = await redeem(alice, alice, code)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid-request' })
  })

  test('redeeming against an unknown mailbox is 404 and a malformed code is 400', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const unknown = await call(bob, 'POST', '/v1/mailboxes/ghost/pairing/redeem', { code: '123456' })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({ error: 'unknown-mailbox' })

    await createCode(alice)
    for (const body of [{ code: 123456 }, { code: '12345' }, {}]) {
      const response = await call(bob, 'POST', '/v1/mailboxes/alice/pairing/redeem', body)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'invalid-body' })
    }
  })

  test('only the owner can create codes or read peers', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    for (const [method, path] of [['POST', '/v1/mailboxes/alice/pairing'], ['GET', '/v1/mailboxes/alice/peers'], ['PUT', '/v1/mailboxes/alice/peers/bob'], ['DELETE', '/v1/mailboxes/alice/peers/bob']]) {
      const response = await call(bob, method!, path!)
      expect(response.status, `${method} ${path}`).toBe(403)
      expect(await response.json()).toEqual({ error: 'forbidden' })
    }
    expect(await peersOf(alice)).toEqual([])
  })

  test('PUT peer stores the identity read from the peer mailbox', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const response = await call(alice, 'PUT', '/v1/mailboxes/alice/peers/bob', { handle: 'mallory', signPublic: 'forged', boxPublic: 'forged' })
    expect(response.status).toBe(204)
    expect(await peersOf(alice)).toEqual([toPublicIdentity('bob', bob.keys)])
  })

  test('PUT peer for a mailbox that does not exist is 404', async () => {
    const alice = await party('alice')
    const response = await call(alice, 'PUT', '/v1/mailboxes/alice/peers/ghost')
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'unknown-mailbox' })
  })

  test('DELETE peer removes it from the list', async () => {
    const [alice] = [await party('alice'), await party('bob'), await party('carol')]
    await call(alice, 'PUT', '/v1/mailboxes/alice/peers/bob')
    await call(alice, 'PUT', '/v1/mailboxes/alice/peers/carol')

    expect((await call(alice, 'DELETE', '/v1/mailboxes/alice/peers/bob')).status).toBe(204)
    const remaining = (await peersOf(alice)) as { handle: string }[]
    expect(remaining.map((peer) => peer.handle)).toEqual(['carol'])
  })

  test('adding yourself as a peer is rejected with 400 invalid-request', async () => {
    const alice = await party('alice')

    const response = await call(alice, 'PUT', '/v1/mailboxes/alice/peers/alice')
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid-request' })
    expect(await peersOf(alice)).toEqual([])
  })

  test('the full flow pairs both sides', async () => {
    const [alice, bob] = [await party('alice'), await party('bob')]
    const code = await createCode(alice)
    expect((await redeem(bob, alice, code)).status).toBe(200)
    expect((await call(bob, 'PUT', '/v1/mailboxes/bob/peers/alice')).status).toBe(204)
    expect(await peersOf(bob)).toEqual([toPublicIdentity('alice', alice.keys)])
  })
})
