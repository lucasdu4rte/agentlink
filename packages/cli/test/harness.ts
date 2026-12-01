import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, saveConfig, type Config } from '../src/config'
import { keyAccessFor, type Deps } from '../src/deps'
import { acquireLock, type Lock } from '../src/lock'
import { run } from '../src/main'
import { RelayClient } from '../src/relay-client'
import type { SpawnOptions } from '../src/runner'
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

export interface Notification {
  title: string
  body: string
}

export interface SpawnCall {
  command: string[]
  options: SpawnOptions
}

export interface Device {
  deps: Deps
  spawned: SpawnCall[]
  holdWatchLock(): () => void
  github: FakeGitHub
  notifications: Notification[]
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
  const notifications: Notification[] = []
  const spawned: SpawnCall[] = []
  const heldLocks: Lock[] = []
  let store: MessageStore | null = null

  const deps: Deps = {
    configDir,
    env: { AGENTLINK_INVITE: INVITE_SECRET, ...options.env },
    config: { load: () => loadConfig(configDir), save: (config) => saveConfig(configDir, config) },
    secrets,
    github,
    notifier: {
      notify: async (title, body) => {
        notifications.push({ title, body })
      },
    },
    spawnRunner: (command, spawnOptions) => {
      spawned.push({ command, options: spawnOptions })
      return { exited: Promise.resolve(0), kill: () => {} }
    },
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
    spawned,
    holdWatchLock: () => {
      const lock = acquireLock(configDir)
      if (lock === null) throw new Error('a watch lock is already held')
      heldLocks.push(lock)
      return () => lock.release()
    },
    github,
    notifications,
    stdout,
    stderr,
    prompts,
    answers,
    run: (...argv) => run(argv, deps),
    config: () => loadConfig(configDir),
    saveConfig: (config) => saveConfig(configDir, config),
    cleanup: () => {
      for (const lock of heldLocks) lock.release()
      store?.close()
      rmSync(configDir, { recursive: true, force: true })
    },
  }
}

export interface PairedDevices {
  reviewer: Device
  author: Device
  cleanup(): void
}

async function printedPairingCode(creator: Device): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const line = creator.stdout.find((text) => text.startsWith('Código de pareamento: '))
    if (line) return line.slice('Código de pareamento: '.length)
    await Bun.sleep(1)
  }
  throw new Error('pair create never printed a code')
}

export async function createPairedDevices(fake: FakeRelay): Promise<PairedDevices> {
  const reviewer = createDevice(fake, { answers: ['luis-gh'] })
  const author = createDevice(fake, { answers: ['lucas-gh'] })
  const cleanup = () => {
    reviewer.cleanup()
    author.cleanup()
  }
  await reviewer.run('init', 'lucas', '--relay', RELAY_URL)
  await author.run('init', 'luis', '--relay', RELAY_URL)
  const creating = reviewer.run('pair', 'create')
  await author.run('pair', 'join', 'lucas', await printedPairingCode(reviewer))
  await creating
  for (const device of [reviewer, author]) {
    device.saveConfig({ ...device.config(), github: { allowedOrgs: ['labflix'], requireChecks: false } })
  }
  reviewer.stdout.length = 0
  author.stdout.length = 0
  return { reviewer, author, cleanup }
}
