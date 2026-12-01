import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, saveConfig, type Config } from '../src/config'
import { keyAccessFor, type Deps } from '../src/deps'
import { run } from '../src/main'
import { RelayClient } from '../src/relay-client'
import { loadOrCreateStorageKey, type SecretStore } from '../src/secrets'
import { MessageStore } from '../src/store'
import { INVITE_SECRET, type FakeRelay } from './fake-relay'
import { createFakeGitHub, type FakeGitHub } from './fake-github'

export const RELAY_URL = 'https://relay.test'

export function memorySecrets(): SecretStore {
  const values = new Map<string, string>()
  return {
    get: async (name) => values.get(name) ?? null,
    set: async (name, value) => {
      values.set(name, value)
    },
    delete: async (name) => {
      values.delete(name)
    },
  }
}

export interface Prompt {
  question: string
  secret: boolean
}

export interface Device {
  deps: Deps
  github: FakeGitHub
  stdout: string[]
  stderr: string[]
  prompts: Prompt[]
  answers: string[]
  run(...argv: string[]): Promise<number>
  config(): Config
  saveConfig(config: Config): void
  cleanup(): void
}

export interface DeviceOptions {
  answers?: string[]
  env?: NodeJS.ProcessEnv
  sleep?: Deps['sleep']
}

export function createDevice(fake: FakeRelay, options: DeviceOptions = {}): Device {
  const configDir = mkdtempSync(join(tmpdir(), 'agentlink-device-'))
  const secrets = memorySecrets()
  const stdout: string[] = []
  const stderr: string[] = []
  const prompts: Prompt[] = []
  const answers = [...(options.answers ?? [])]
  const github = createFakeGitHub()
  let store: MessageStore | null = null

  const deps: Deps = {
    configDir,
    env: { AGENTLINK_INVITE: INVITE_SECRET, ...options.env },
    config: { load: () => loadConfig(configDir), save: (config) => saveConfig(configDir, config) },
    secrets,
    github,
    keys: keyAccessFor(secrets),
    store: async () => {
      store ??= new MessageStore(join(configDir, 'messages.db'), await loadOrCreateStorageKey(secrets), fake.now)
      return store
    },
    relay: (relayUrl, handle, keys) =>
      new RelayClient({ relayUrl, handle, keys, fetch: fake.fetch, now: fake.now, createSocket: fake.openSocket }),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    prompt: async (question, promptOptions) => {
      prompts.push({ question, secret: promptOptions?.secret === true })
      const answer = answers.shift()
      if (answer === undefined) throw new Error(`unexpected prompt: ${question}`)
      return answer
    },
    now: fake.now,
    sleep: options.sleep ?? (async () => Bun.sleep(1)),
  }

  return {
    deps,
    github,
    stdout,
    stderr,
    prompts,
    answers,
    run: (...argv) => run(argv, deps),
    config: () => loadConfig(configDir),
    saveConfig: (config) => saveConfig(configDir, config),
    cleanup: () => {
      store?.close()
      rmSync(configDir, { recursive: true, force: true })
    },
  }
}
