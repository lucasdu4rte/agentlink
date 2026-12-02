import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateDeviceKeys } from '@agentlink/protocol'
import { createSecretStore, loadDeviceKeys, loadOrCreateStorageKey, saveDeviceKeys, type SecretStore } from './secrets'

let dir: string

function fileStore() {
  return createSecretStore({ AGENTLINK_HOME: dir, AGENTLINK_SECRET_STORE: 'file' })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentlink-secrets-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('the file store returns null for an unknown name and forgets deleted ones', async () => {
  const store = fileStore()
  expect(await store.get('missing')).toBeNull()
  await store.set('token', 'value')
  expect(await store.get('token')).toBe('value')
  await store.delete('token')
  expect(await store.get('token')).toBeNull()
})

test('the file store keeps values across instances in a file only the owner can read', async () => {
  await fileStore().set('token', 'value')
  expect(await fileStore().get('token')).toBe('value')
  if (process.platform === 'win32') return
  expect(statSync(join(dir, 'secrets.json')).mode & 0o777).toBe(0o600)
})

test('device keys round-trip through the store', async () => {
  const store = fileStore()
  expect(await loadDeviceKeys(store)).toBeNull()
  const keys = generateDeviceKeys()
  await saveDeviceKeys(store, keys)
  expect(await loadDeviceKeys(store)).toEqual(keys)
})

test('the storage key is created once and reused', async () => {
  const store = fileStore()
  const first = await loadOrCreateStorageKey(store)
  const second = await loadOrCreateStorageKey(store)
  expect(first).toHaveLength(32)
  expect(second).toEqual(first)
})

function racingStore(): SecretStore {
  const values = new Map<string, string>()
  return {
    get: async (name) => {
      await Bun.sleep(1)
      return values.get(name) ?? null
    },
    set: async (name, value) => {
      await Bun.sleep(1)
      values.set(name, value)
    },
    delete: async (name) => {
      values.delete(name)
    },
  }
}

test('two processes creating the storage key at the same time end up using the same stored key', async () => {
  const store = racingStore()

  const [first, second] = await Promise.all([loadOrCreateStorageKey(store), loadOrCreateStorageKey(store)])

  expect(first).toEqual(second)
  expect(await loadOrCreateStorageKey(store)).toEqual(first)
})

test('Linux keeps secrets in the private file by default, since WSL and servers have no keyring', async () => {
  await createSecretStore({ AGENTLINK_HOME: dir }, 'linux').set('token', 'value')

  expect(statSync(join(dir, 'secrets.json')).mode & 0o777).toBe(0o600)
  expect(await fileStore().get('token')).toBe('value')
})
