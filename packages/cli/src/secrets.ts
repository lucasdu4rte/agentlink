import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { base64urlDecode, base64urlEncode, type DeviceKeys } from '@agentlink/protocol'
import { dataDir } from './paths'

export interface SecretStore {
  get(name: string): Promise<string | null>
  set(name: string, value: string): Promise<void>
  delete(name: string): Promise<void>
}

const KEYCHAIN_SERVICE = 'agentlink'
const DEVICE_KEYS_NAME = 'device-keys'
const STORAGE_KEY_NAME = 'storage-key'
const STORAGE_KEY_BYTES = 32

class KeychainSecretStore implements SecretStore {
  async get(name: string): Promise<string | null> {
    return Bun.secrets.get({ service: KEYCHAIN_SERVICE, name })
  }

  async set(name: string, value: string): Promise<void> {
    await Bun.secrets.set({ service: KEYCHAIN_SERVICE, name, value, persist: 'local' })
  }

  async delete(name: string): Promise<void> {
    await Bun.secrets.delete({ service: KEYCHAIN_SERVICE, name })
  }
}

class FileSecretStore implements SecretStore {
  constructor(private readonly path: string) {}

  async get(name: string): Promise<string | null> {
    return this.read()[name] ?? null
  }

  async set(name: string, value: string): Promise<void> {
    this.write({ ...this.read(), [name]: value })
  }

  async delete(name: string): Promise<void> {
    const { [name]: _removed, ...rest } = this.read()
    this.write(rest)
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {}
    return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, string>
  }

  private write(values: Record<string, string>): void {
    mkdirSync(join(this.path, '..'), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.tmp`
    writeFileSync(temporary, JSON.stringify(values), { mode: 0o600 })
    chmodSync(temporary, 0o600)
    renameSync(temporary, this.path)
  }
}

function usesFileStore(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (env.AGENTLINK_SECRET_STORE === 'file') return true
  if (env.AGENTLINK_SECRET_STORE === 'keychain') return false
  return platform === 'linux'
}

export function createSecretStore(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): SecretStore {
  if (usesFileStore(env, platform)) return new FileSecretStore(join(dataDir(env, platform), 'secrets.json'))
  return new KeychainSecretStore()
}

interface StoredDeviceKeys {
  signPublic: string
  signSecret: string
  boxPublic: string
  boxSecret: string
}

function decodeKey(encoded: string): Uint8Array {
  const bytes = base64urlDecode(encoded)
  if (!bytes) throw new Error('stored secret is not valid base64url')
  return bytes
}

export async function loadDeviceKeys(store: SecretStore): Promise<DeviceKeys | null> {
  const stored = await store.get(DEVICE_KEYS_NAME)
  if (stored === null) return null
  const parsed = JSON.parse(stored) as StoredDeviceKeys
  return {
    signPublic: decodeKey(parsed.signPublic),
    signSecret: decodeKey(parsed.signSecret),
    boxPublic: decodeKey(parsed.boxPublic),
    boxSecret: decodeKey(parsed.boxSecret),
  }
}

export async function saveDeviceKeys(store: SecretStore, keys: DeviceKeys): Promise<void> {
  const stored: StoredDeviceKeys = {
    signPublic: base64urlEncode(keys.signPublic),
    signSecret: base64urlEncode(keys.signSecret),
    boxPublic: base64urlEncode(keys.boxPublic),
    boxSecret: base64urlEncode(keys.boxSecret),
  }
  await store.set(DEVICE_KEYS_NAME, JSON.stringify(stored))
}

export async function loadOrCreateStorageKey(store: SecretStore): Promise<Uint8Array> {
  const stored = await store.get(STORAGE_KEY_NAME)
  if (stored !== null) return decodeKey(stored)
  await store.set(STORAGE_KEY_NAME, base64urlEncode(crypto.getRandomValues(new Uint8Array(STORAGE_KEY_BYTES))))
  const kept = await store.get(STORAGE_KEY_NAME)
  if (kept === null) throw new Error('the storage key could not be saved in the secret store')
  return decodeKey(kept)
}
