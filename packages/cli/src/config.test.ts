import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, DEFAULT_RUNNER_COMMAND, defaultConfig, loadConfig, modeFor, runnerCommand, saveConfig } from './config'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentlink-config-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('defaultConfig uses auto by default and manual for production', () => {
  const config = defaultConfig('lucas', 'https://relay.example')
  expect(config.modes).toEqual({ default: 'auto', production: 'manual' })
  expect(config.github).toEqual({ allowedOrgs: [], requireChecks: false })
  expect(config.runner).toEqual({})
  expect(runnerCommand(config)).toEqual([...DEFAULT_RUNNER_COMMAND])
})

test('the default runner is claude -p with no tools, no MCP servers, no settings and plain text output', () => {
  expect(DEFAULT_RUNNER_COMMAND).toEqual([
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
  ])
  expect(DEFAULT_RUNNER_COMMAND.join(' ')).not.toContain('{id}')
})

const LEGACY_DEFAULT = [
  'claude',
  '-p',
  '/pr-review-exchange process {id}',
  '--allowedTools',
  'Bash(agentlink review show:*)',
  'Bash(agentlink review submit:*)',
  'Bash(gh pr view:*)',
  'Bash(gh pr diff:*)',
]

function writeConfig(lines: string[]): void {
  writeFileSync(join(dir, 'config.toml'), ['handle = "lucas"', 'relay_url = "https://relay.example"', ...lines].join('\n'))
}

test('saving the default config writes no runner command', () => {
  saveConfig(dir, defaultConfig('lucas', 'https://relay.example'))

  const text = readFileSync(join(dir, 'config.toml'), 'utf8')
  expect(text).not.toContain('command')
  expect(text).not.toContain('claude')
  expect(runnerCommand(loadConfig(dir))).toEqual([...DEFAULT_RUNNER_COMMAND])
})

test('a config without a runner table falls back to the built-in default', () => {
  writeConfig([])

  expect(loadConfig(dir).runner).toEqual({})
  expect(runnerCommand(loadConfig(dir))).toEqual([...DEFAULT_RUNNER_COMMAND])
})

test('a runner command set by the user is kept, saved and used', () => {
  const config = { ...defaultConfig('lucas', 'https://relay.example'), runner: { command: ['my-agent', '--quiet'] } }
  saveConfig(dir, config)

  expect(loadConfig(dir).runner).toEqual({ command: ['my-agent', '--quiet'] })
  expect(runnerCommand(loadConfig(dir))).toEqual(['my-agent', '--quiet'])
})

test('the old default command (with --allowedTools and the skill process mode) counts as not set', () => {
  writeConfig(['[runner]', `command = ${JSON.stringify(LEGACY_DEFAULT)}`])

  const config = loadConfig(dir)
  expect(config.runner).toEqual({})
  expect(runnerCommand(config)).toEqual([...DEFAULT_RUNNER_COMMAND])

  saveConfig(dir, config)
  expect(readFileSync(join(dir, 'config.toml'), 'utf8')).not.toContain('allowedTools')
})

test('a command that only resembles the old default is kept as the user wrote it', () => {
  const custom = [...LEGACY_DEFAULT, '--model', 'opus']
  writeConfig(['[runner]', `command = ${JSON.stringify(custom)}`])

  expect(runnerCommand(loadConfig(dir))).toEqual(custom)
})

test('runnerCommand returns a copy that cannot change the default', () => {
  runnerCommand(defaultConfig('lucas', 'https://relay.example')).push('--dangerously-skip-permissions')

  expect(DEFAULT_RUNNER_COMMAND).not.toContain('--dangerously-skip-permissions')
})

test('modeFor falls back to default for an unlisted branch', () => {
  const config = defaultConfig('lucas', 'https://relay.example')
  expect(modeFor(config, 'production')).toBe('manual')
  expect(modeFor(config, 'homol')).toBe('auto')
  expect(modeFor(config, 'constructor')).toBe('auto')
})

test('save then load round-trips', () => {
  const config = defaultConfig('lucas', 'https://relay.example')
  config.github = { ghUser: 'luoduarte', allowedOrgs: ['labflix', 'acme'], requireChecks: true }
  config.peers.luis = { githubLogin: 'luis-dev', signPublic: 'sign-key', boxPublic: 'box-key' }
  config.modes.homol = 'ignore'
  saveConfig(dir, config)
  expect(loadConfig(dir)).toEqual(config)
})

test('save writes snake_case keys', () => {
  const config = defaultConfig('lucas', 'https://relay.example')
  config.github.ghUser = 'luoduarte'
  config.peers.luis = { githubLogin: 'luis-dev', signPublic: 'a', boxPublic: 'b' }
  saveConfig(dir, config)
  const text = readFileSync(join(dir, 'config.toml'), 'utf8')
  expect(text).toContain('gh_user')
  expect(text).toContain('allowed_orgs')
  expect(text).toContain('require_checks')
  expect(text).toContain('github_login')
})

test('an invalid mode names the file and the field in the error', () => {
  writeFileSync(
    join(dir, 'config.toml'),
    [
      'handle = "lucas"',
      'relay_url = "https://relay.example"',
      '[modes]',
      'default = "auto"',
      'homol = "sometimes"',
    ].join('\n'),
  )
  expect(() => loadConfig(dir)).toThrow(/config\.toml.*modes\.homol/)
  expect(() => loadConfig(dir)).toThrow(ConfigError)
})

test('a missing config tells the user to run agentlink init', () => {
  expect(() => loadConfig(dir)).toThrow(/agentlink init/)
})

test('a missing required field names the file and the field', () => {
  writeFileSync(join(dir, 'config.toml'), 'handle = "lucas"\n')
  expect(() => loadConfig(dir)).toThrow(/config\.toml.*relay_url/)
})

test('a malformed file names the file', () => {
  writeFileSync(join(dir, 'config.toml'), 'handle = = ')
  expect(() => loadConfig(dir)).toThrow(/config\.toml/)
})

test('saveConfig leaves no temporary file behind and replaces an existing config', () => {
  saveConfig(dir, defaultConfig('lucas', 'https://relay.example'))
  saveConfig(dir, defaultConfig('maria', 'https://relay.example'))
  expect(readdirSync(dir)).toEqual(['config.toml'])
  expect(loadConfig(dir).handle).toBe('maria')
})

test('saveConfig removes its temporary file when the rename fails', () => {
  mkdirSync(join(dir, 'config.toml'))
  expect(() => saveConfig(dir, defaultConfig('lucas', 'https://relay.example'))).toThrow()
  expect(readdirSync(dir)).toEqual(['config.toml'])
})

describe.skipIf(process.platform === 'win32')('file permissions', () => {
  test('saveConfig creates a private dir and a config readable only by the owner', () => {
    const nested = join(dir, 'fresh')
    saveConfig(nested, defaultConfig('lucas', 'https://relay.example'))
    expect(statSync(nested).mode & 0o777).toBe(0o700)
    expect(statSync(join(nested, 'config.toml')).mode & 0o777).toBe(0o600)
  })
})
