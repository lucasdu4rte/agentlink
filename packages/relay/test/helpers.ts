import { exports } from 'cloudflare:workers'
import { afterEach, expect } from 'vitest'
import { generateDeviceKeys, signRequest, toPublicIdentity, type DeviceKeys } from '@agentlink/protocol'

export const INVITE = 'test-invite-secret'
export const ADMIN = 'test-admin-secret'

export const relay = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`https://relay.test${path}`, init))

export function register(handle: string, keys: DeviceKeys, invite: string | null = INVITE) {
  return relay('/v1/mailboxes', {
    method: 'POST',
    headers: invite === null ? {} : { 'x-agentlink-invite': invite },
    body: JSON.stringify(toPublicIdentity(handle, keys)),
  })
}

export function signed(method: string, path: string, handle: string, keys: DeviceKeys, options: { body?: unknown; now?: Date } = {}) {
  const body = options.body === undefined ? '' : JSON.stringify(options.body)
  const headers = signRequest({ method, path, body, handle, keys, now: options.now })
  return relay(path, { method, headers: { ...headers }, ...(body ? { body } : {}) })
}

export function signedGet(path: string, handle: string, keys: DeviceKeys, now?: Date) {
  return signed('GET', path, handle, keys, { now })
}

export function useMailboxes() {
  const handles = new Set<string>()

  afterEach(async () => {
    for (const handle of handles) {
      await relay(`/v1/mailboxes/${handle}`, { method: 'DELETE', headers: { 'x-agentlink-admin': ADMIN } })
    }
    handles.clear()
  })

  function trackedRegister(handle: string, keys: DeviceKeys, invite: string | null = INVITE) {
    handles.add(handle)
    return register(handle, keys, invite)
  }

  async function registered(handle: string) {
    const keys = generateDeviceKeys()
    expect((await trackedRegister(handle, keys)).status).toBe(201)
    return keys
  }

  return { register: trackedRegister, registered }
}
