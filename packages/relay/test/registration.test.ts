import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, test } from 'vitest'
import { generateDeviceKeys, signRequest, toPublicIdentity, type DeviceKeys } from '@agentlink/protocol'

const INVITE = 'test-invite-secret'
const ADMIN = 'test-admin-secret'

const relay = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`https://relay.test${path}`, init))

function register(handle: string, keys: DeviceKeys, invite: string | null = INVITE) {
  return relay('/v1/mailboxes', {
    method: 'POST',
    headers: invite === null ? {} : { 'x-agentlink-invite': invite },
    body: JSON.stringify(toPublicIdentity(handle, keys)),
  })
}

function signedGet(path: string, handle: string, keys: DeviceKeys, now = new Date()) {
  const headers = signRequest({ method: 'GET', path, body: '', handle, keys, now })
  return relay(path, { headers: { ...headers } })
}

async function registered(handle: string) {
  const keys = generateDeviceKeys()
  expect((await register(handle, keys)).status).toBe(201)
  return keys
}

describe('mailbox registration and auth', () => {
  afterEach(async () => {
    for (const handle of ['alice', 'bob']) {
      await relay(`/v1/mailboxes/${handle}`, { method: 'DELETE', headers: { 'x-agentlink-admin': ADMIN } })
    }
  })

  test('registers a mailbox with the invite secret', async () => {
    const response = await register('alice', generateDeviceKeys())
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ handle: 'alice' })
  })

  test('rejects a wrong or missing invite secret', async () => {
    for (const invite of ['wrong', '', null]) {
      const response = await register('alice', generateDeviceKeys(), invite)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'invalid-invite' })
    }
    const keys = generateDeviceKeys()
    expect((await register('alice', keys)).status).toBe(201)
  })

  test('a taken handle cannot be overwritten', async () => {
    const original = await registered('alice')
    const takeover = await register('alice', generateDeviceKeys())
    expect(takeover.status).toBe(409)
    expect(await takeover.json()).toEqual({ error: 'handle-taken' })

    const read = await signedGet('/v1/mailboxes/alice', 'alice', original)
    expect(read.status).toBe(200)
    expect(((await read.json()) as { identity: unknown }).identity).toEqual(toPublicIdentity('alice', original))
  })

  test('rejects handles outside the pattern', async () => {
    for (const handle of ['A', 'a b', 'a'.repeat(33), 'a', '']) {
      const response = await register(handle, generateDeviceKeys())
      expect(response.status, handle).toBe(400)
      expect(await response.json()).toEqual({ error: 'invalid-handle' })
    }
  })

  test('rejects malformed registration bodies', async () => {
    const identity = toPublicIdentity('alice', generateDeviceKeys())
    const bodies = ['not json', '[]', JSON.stringify({ ...identity, signPublic: 'AAAA' }), JSON.stringify({ ...identity, boxPublic: 7 })]
    for (const body of bodies) {
      const response = await relay('/v1/mailboxes', { method: 'POST', headers: { 'x-agentlink-invite': INVITE }, body })
      expect(response.status, body).toBe(400)
      expect(await response.json()).toEqual({ error: 'invalid-body' })
    }
  })

  test('owner reads its mailbox with a signed request', async () => {
    const keys = await registered('alice')
    const response = await signedGet('/v1/mailboxes/alice', 'alice', keys)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ identity: toPublicIdentity('alice', keys), pending: 0 })
  })

  test('requests without valid signature headers or from unknown handles are bad-signature', async () => {
    const keys = await registered('alice')
    const headers = signRequest({ method: 'GET', path: '/v1/mailboxes/alice', body: '', handle: 'alice', keys })
    const attempts: Record<string, string>[] = [
      {},
      { ...headers, 'x-agentlink-signature': '' },
      { ...headers, 'x-agentlink-handle': 'ghost' },
      { ...headers, 'x-agentlink-signature': signRequest({ method: 'GET', path: '/v1/mailboxes/alice', body: '', handle: 'alice', keys: generateDeviceKeys() })['x-agentlink-signature'] },
    ]
    for (const attempt of attempts) {
      const response = await relay('/v1/mailboxes/alice', { headers: attempt })
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'bad-signature' })
    }
  })

  test('the query string is not part of the signed path', async () => {
    const keys = await registered('alice')
    const headers = signRequest({ method: 'GET', path: '/v1/mailboxes/alice', body: '', handle: 'alice', keys })
    const response = await relay('/v1/mailboxes/alice?verbose=1', { headers: { ...headers } })
    expect(response.status).toBe(200)
  })

  test('a signature older than 60s is rejected as clock-skew', async () => {
    const keys = await registered('alice')
    const response = await signedGet('/v1/mailboxes/alice', 'alice', keys, new Date(Date.now() - 61_000))
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'clock-skew' })
  })

  test('another registered user cannot read someone else mailbox', async () => {
    await registered('alice')
    const bob = await registered('bob')
    const response = await signedGet('/v1/mailboxes/alice', 'bob', bob)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'forbidden' })
  })

  test('admin secret deletes a mailbox, then the handle is free again', async () => {
    const original = await registered('alice')
    const removal = await relay('/v1/mailboxes/alice', { method: 'DELETE', headers: { 'x-agentlink-admin': ADMIN } })
    expect(removal.status).toBe(204)

    const gone = await signedGet('/v1/mailboxes/alice', 'alice', original)
    expect(gone.status).toBe(401)

    const replacement = await registered('alice')
    expect((await signedGet('/v1/mailboxes/alice', 'alice', replacement)).status).toBe(200)
  })

  test('deleting an unknown mailbox is 404 and a wrong admin secret is 401', async () => {
    const unknown = await relay('/v1/mailboxes/ghost', { method: 'DELETE', headers: { 'x-agentlink-admin': ADMIN } })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({ error: 'unknown-mailbox' })

    await registered('alice')
    const attempts: Record<string, string>[] = [{}, { 'x-agentlink-admin': 'wrong' }, { 'x-agentlink-admin': INVITE }]
    for (const headers of attempts) {
      const response = await relay('/v1/mailboxes/alice', { method: 'DELETE', headers })
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'invalid-admin' })
    }
  })

  test('secrets are compared in constant time and never echoed in errors', async () => {
    const attempt = 'super-secret-guess-123'
    const invite = await register('alice', generateDeviceKeys(), attempt)
    expect(invite.status).toBe(401)
    expect(await invite.text()).not.toContain(attempt)

    const admin = await relay('/v1/mailboxes/alice', { method: 'DELETE', headers: { 'x-agentlink-admin': attempt } })
    expect(admin.status).toBe(401)
    expect(await admin.text()).not.toContain(attempt)

    const longer = await register('alice', generateDeviceKeys(), `${INVITE}-extra`)
    expect(longer.status).toBe(401)
  })

  test('unknown routes and methods answer a JSON error', async () => {
    const missing = await relay('/v1/nope')
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'not-found' })

    const wrongMethod = await relay('/v1/mailboxes', { method: 'GET' })
    expect(wrongMethod.status).toBe(405)
    expect(await wrongMethod.json()).toEqual({ error: 'method-not-allowed' })
  })
})
