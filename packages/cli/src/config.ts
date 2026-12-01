import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse, stringify } from 'smol-toml'
import { ensurePrivateDir, PRIVATE_FILE_MODE } from './private-files'

export type Mode = 'auto' | 'manual' | 'ignore'

export interface PeerConfig {
  githubLogin: string
  signPublic: string
  boxPublic: string
}

export interface Config {
  handle: string
  relayUrl: string
  github: { ghUser?: string; allowedOrgs: string[]; requireChecks: boolean }
  peers: Record<string, PeerConfig>
  modes: { default: Mode } & Record<string, Mode>
  runner: { command?: string[] }
}

export const AGENT_CONTEXT_ENV = 'AGENTLINK_AGENT_CONTEXT'
export const AGENT_REQUEST_ENV = 'AGENTLINK_AGENT_REQUEST'

export const DEFAULT_RUNNER_COMMAND: readonly string[] = [
  'claude',
  '-p',
  '--tools',
  '',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--output-format',
  'text',
]

const LEGACY_DEFAULT_RUNNER_COMMAND: readonly string[] = [
  'claude',
  '-p',
  '/pr-review-exchange process {id}',
  '--allowedTools',
  'Bash(agentlink review show:*)',
  'Bash(agentlink review submit:*)',
  'Bash(gh pr view:*)',
  'Bash(gh pr diff:*)',
]

const CONFIG_FILE = 'config.toml'
const MODES: readonly string[] = ['auto', 'manual', 'ignore']

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export function defaultConfig(handle: string, relayUrl: string): Config {
  return {
    handle,
    relayUrl,
    github: { allowedOrgs: [], requireChecks: false },
    peers: {},
    modes: { default: 'auto', production: 'manual' },
    runner: {},
  }
}

export function runnerCommand(config: Config): string[] {
  return [...(config.runner.command ?? DEFAULT_RUNNER_COMMAND)]
}

function isLegacyDefault(command: string[]): boolean {
  return command.length === LEGACY_DEFAULT_RUNNER_COMMAND.length && command.every((part, index) => part === LEGACY_DEFAULT_RUNNER_COMMAND[index])
}

export function modeFor(config: Config, baseBranch: string): Mode {
  const listed = Object.hasOwn(config.modes, baseBranch) ? config.modes[baseBranch] : undefined
  return listed ?? config.modes.default
}

export function saveConfig(dir: string, config: Config): void {
  ensurePrivateDir(dir)
  const path = join(dir, CONFIG_FILE)
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, stringify(toFile(config)), { mode: PRIVATE_FILE_MODE })
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

export function loadConfig(dir: string): Config {
  const path = join(dir, CONFIG_FILE)
  const text = readText(path)
  let raw: unknown
  try {
    raw = parse(text)
  } catch (error) {
    throw new ConfigError(`${path}: invalid TOML (${error instanceof Error ? error.message : String(error)})`)
  }
  return fromFile(path, raw)
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new ConfigError(`${path} not found. Run \`agentlink init\` first.`)
  }
}

function toFile(config: Config) {
  return {
    handle: config.handle,
    relay_url: config.relayUrl,
    github: {
      ...(config.github.ghUser === undefined ? {} : { gh_user: config.github.ghUser }),
      allowed_orgs: config.github.allowedOrgs,
      require_checks: config.github.requireChecks,
    },
    peers: Object.fromEntries(
      Object.entries(config.peers).map(([name, peer]) => [
        name,
        { github_login: peer.githubLogin, sign_public: peer.signPublic, box_public: peer.boxPublic },
      ]),
    ),
    modes: config.modes,
    ...(config.runner.command === undefined ? {} : { runner: { command: config.runner.command } }),
  }
}

type Table = Record<string, unknown>

function fromFile(path: string, raw: unknown): Config {
  const fail = (field: string, expected: string): never => {
    throw new ConfigError(`${path}: ${field} must be ${expected}`)
  }
  const table = (value: unknown, field: string, optional = false): Table => {
    if (value === undefined && optional) return {}
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(field, 'a table')
    return value as Table
  }
  const text = (value: unknown, field: string): string =>
    typeof value === 'string' && value !== '' ? value : fail(field, 'a non-empty string')
  const strings = (value: unknown, field: string): string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : fail(field, 'a list of strings')
  const flag = (value: unknown, field: string): boolean =>
    typeof value === 'boolean' ? value : fail(field, 'true or false')
  const mode = (value: unknown, field: string): Mode =>
    typeof value === 'string' && MODES.includes(value) ? (value as Mode) : fail(field, 'one of auto, manual, ignore')

  const root = table(raw, 'config')
  const github = table(root.github, 'github', true)
  const modes = table(root.modes, 'modes', true)
  const runner = table(root.runner, 'runner', true)
  const peers = table(root.peers, 'peers', true)

  const defaults = defaultConfig('', '')
  const command = runner.command === undefined ? undefined : strings(runner.command, 'runner.command')
  return {
    handle: text(root.handle, 'handle'),
    relayUrl: text(root.relay_url, 'relay_url'),
    github: {
      ...(github.gh_user === undefined ? {} : { ghUser: text(github.gh_user, 'github.gh_user') }),
      allowedOrgs: github.allowed_orgs === undefined ? [] : strings(github.allowed_orgs, 'github.allowed_orgs'),
      requireChecks: github.require_checks === undefined ? false : flag(github.require_checks, 'github.require_checks'),
    },
    peers: Object.fromEntries(
      Object.entries(peers).map(([name, value]) => {
        const peer = table(value, `peers.${name}`)
        return [
          name,
          {
            githubLogin: text(peer.github_login, `peers.${name}.github_login`),
            signPublic: text(peer.sign_public, `peers.${name}.sign_public`),
            boxPublic: text(peer.box_public, `peers.${name}.box_public`),
          },
        ]
      }),
    ),
    modes: {
      ...Object.fromEntries(Object.entries(modes).map(([branch, value]) => [branch, mode(value, `modes.${branch}`)])),
      default: modes.default === undefined ? defaults.modes.default : mode(modes.default, 'modes.default'),
    },
    runner: command === undefined || isLegacyDefault(command) ? {} : { command },
  }
}
