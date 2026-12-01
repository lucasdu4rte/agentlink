import { join } from 'node:path'
import { init } from './commands/init'
import { pair } from './commands/pair'
import { status } from './commands/status'
import { unpair } from './commands/unpair'
import { loadConfig, saveConfig } from './config'
import { keyAccessFor, type Deps } from './deps'
import { CliError, describeRelayError } from './errors'
import { createGitHub, type GitHub } from './github'
import { dataDir } from './paths'
import { promptUser } from './prompt'
import { RelayClient, RelayError } from './relay-client'
import { createSecretStore, loadOrCreateStorageKey } from './secrets'
import { MessageStore } from './store'

const USAGE = `Uso: agentlink <comando>

Comandos:
  init <apelido> --relay <url>   registra este dispositivo no relay
  pair create                    gera um código para parear com outra pessoa
  pair join <apelido> <código>   pareia usando o código da outra pessoa
  unpair <par>                   desfaz o pareamento
  status                         mostra o estado local e a conexão com o relay`

type Command = (args: string[], deps: Deps) => Promise<void>

const COMMANDS: Record<string, Command> = { init, pair, unpair, status }

function lazyGitHub(create: () => GitHub): GitHub {
  let instance: GitHub | null = null
  const current = () => (instance ??= create())
  return {
    viewPr: (prUrl) => current().viewPr(prUrl),
    submitReview: (input) => current().submitReview(input),
    token: () => current().token(),
  }
}

function createDeps(env: NodeJS.ProcessEnv): { deps: Deps; dispose(): void } {
  const configDir = dataDir(env)
  const secrets = createSecretStore(env)
  let store: MessageStore | null = null
  const deps: Deps = {
    configDir,
    env,
    config: { load: () => loadConfig(configDir), save: (config) => saveConfig(configDir, config) },
    secrets,
    github: lazyGitHub(() => createGitHub({ ghUser: loadConfig(configDir).github.ghUser, env })),
    keys: keyAccessFor(secrets),
    store: async () => {
      store ??= new MessageStore(join(configDir, 'messages.db'), await loadOrCreateStorageKey(secrets))
      return store
    },
    relay: (relayUrl, handle, keys) => new RelayClient({ relayUrl, handle, keys }),
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    prompt: promptUser,
    now: () => new Date(),
    sleep: (ms) => Bun.sleep(ms),
  }
  return { deps, dispose: () => store?.close() }
}

function findCommand(name: string | undefined): Command | undefined {
  if (name === undefined || !Object.hasOwn(COMMANDS, name)) return undefined
  return COMMANDS[name]
}

function reportFailure(error: unknown, deps: Deps): number {
  if (error instanceof CliError) {
    deps.stderr(error.message)
    return error.exitCode
  }
  if (error instanceof RelayError) {
    deps.stderr(describeRelayError(error))
    return 1
  }
  deps.stderr(error instanceof Error ? error.message : String(error))
  return 1
}

export async function run(argv: string[], overrides: Partial<Deps> = {}): Promise<number> {
  const { deps: defaults, dispose } = createDeps(overrides.env ?? process.env)
  const deps: Deps = { ...defaults, ...overrides }
  const [name, ...args] = argv
  try {
    if (name === '--help' || name === '-h' || name === 'help') {
      deps.stdout(USAGE)
      return 0
    }
    const command = findCommand(name)
    if (command === undefined) {
      deps.stderr(name === undefined ? USAGE : `Comando desconhecido: ${name}\n\n${USAGE}`)
      return 2
    }
    await command(args, deps)
    return 0
  } catch (error) {
    return reportFailure(error, deps)
  } finally {
    dispose()
  }
}

if (import.meta.main) process.exit(await run(process.argv.slice(2)))
