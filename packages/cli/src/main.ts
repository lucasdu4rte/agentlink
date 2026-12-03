import { join } from 'node:path'
import { ack } from './commands/ack'
import { decline } from './commands/decline'
import { history } from './commands/history'
import { inbox } from './commands/inbox'
import { init } from './commands/init'
import { pair } from './commands/pair'
import { review } from './commands/review'
import { run as runReview } from './commands/run'
import { send } from './commands/send'
import { service } from './commands/service'
import { skill } from './commands/skill'
import { status } from './commands/status'
import { unpair } from './commands/unpair'
import { watchCommand } from './commands/watch'
import { AGENT_CONTEXT_ENV, loadConfig, saveConfig } from './config'
import { keyAccessFor, type Deps } from './deps'
import { CliError, describeRelayError } from './errors'
import { createGitHub, type GitHub } from './github'
import { createNotifier } from './notify'
import { dataDir } from './paths'
import { promptUser } from './prompt'
import { RelayClient, RelayError } from './relay-client'
import { createSecretStore, loadOrCreateStorageKey } from './secrets'
import { MessageStore } from './store'

const USAGE = `Uso: agentlink <comando>

Comandos:
  init <apelido> --relay <url>   registra este dispositivo no relay
  pair create [--github <login>] [--json]
                                 gera um código para parear com outra pessoa
  pair join <apelido> <código> [--github <login>] [--json]
                                 pareia usando o código da outra pessoa
  unpair <par>                   desfaz o pareamento
  status [--json]                mostra o estado local e a conexão com o relay
  send <par> review-request --pr <url>...
                                 pede revisão de um ou mais PRs
  inbox [--json]                 recebe mensagens do relay e lista as pendentes
  history [--peer <par>] [--since <data|7d|12h>] [--json]
                                 mostra mensagens enviadas e recebidas
  ack <id>                       marca uma mensagem local como concluída
  review show <id> [--json]      mostra o que revisar em um pedido em andamento
  review submit <id> (--approve | --comment) (--body <texto> | --body-file <arquivo>)
                                 publica a revisão no GitHub, após rechecar a política
  run <id>                       libera um pedido que aguarda liberação manual e,
                                 sem watch ativo, executa a revisão
  watch                          recebe pedidos e revisa um de cada vez (Ctrl+C encerra)
  decline <id>                   recusa um pedido e avisa o autor
  skill install [--force]        instala a skill pr-review-exchange no Claude Code
  service install                inicia o watch automaticamente a cada login
  service uninstall              remove o serviço de login`

type Command = (args: string[], deps: Deps) => Promise<void | number>

const COMMANDS: Record<string, Command> = { init, pair, unpair, status, send, inbox, history, ack, review, run: runReview, decline, watch: watchCommand, service, skill }

function lazyGitHub(create: () => GitHub): GitHub {
  let instance: GitHub | null = null
  const current = () => (instance ??= create())
  return {
    viewPr: (prUrl) => current().viewPr(prUrl),
    reviewMaterial: (prUrl) => current().reviewMaterial(prUrl),
    submitReview: (input) => current().submitReview(input),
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
    notifier: createNotifier(),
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

const AGENT_REVIEW_SUBCOMMANDS = ['show', 'submit']

function isAllowedInAgentContext(name: string | undefined, args: string[]): boolean {
  return name === 'review' && args[0] !== undefined && AGENT_REVIEW_SUBCOMMANDS.includes(args[0])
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
    if (deps.env[AGENT_CONTEXT_ENV] === '1' && !isAllowedInAgentContext(name, args)) {
      deps.stderr('Este comando não pode ser executado pelo agente revisor.')
      return 1
    }
    const command = findCommand(name)
    if (command === undefined) {
      deps.stderr(name === undefined ? USAGE : `Comando desconhecido: ${name}\n\n${USAGE}`)
      return 2
    }
    return (await command(args, deps)) ?? 0
  } catch (error) {
    return reportFailure(error, deps)
  } finally {
    dispose()
  }
}

if (import.meta.main) process.exit(await run(process.argv.slice(2)))
