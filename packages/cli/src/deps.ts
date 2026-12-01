import type { DeviceKeys } from '@agentlink/protocol'
import type { Config } from './config'
import type { GitHub } from './github'
import { loadDeviceKeys, saveDeviceKeys, type SecretStore } from './secrets'
import type { Notifier } from './notify'
import type { Spawn } from './runner'
import type { MessageStore } from './store'
import type { RelayClient } from './relay-client'

export interface ConfigAccess {
  load(): Config
  save(config: Config): void
}

export interface KeyAccess {
  load(): Promise<DeviceKeys | null>
  save(keys: DeviceKeys): Promise<void>
}

export interface PromptOptions {
  secret?: boolean
}

export interface Deps {
  configDir: string
  env: NodeJS.ProcessEnv
  config: ConfigAccess
  secrets: SecretStore
  github: GitHub
  notifier: Notifier
  spawnRunner?: Spawn
  keys: KeyAccess
  store(): Promise<MessageStore>
  relay(relayUrl: string, handle: string, keys: DeviceKeys): RelayClient
  stdout(line: string): void
  stderr(line: string): void
  prompt(question: string, options?: PromptOptions): Promise<string>
  now(): Date
  sleep(ms: number): Promise<void>
}

export function keyAccessFor(secrets: SecretStore): KeyAccess {
  return {
    load: () => loadDeviceKeys(secrets),
    save: (keys) => saveDeviceKeys(secrets, keys),
  }
}
