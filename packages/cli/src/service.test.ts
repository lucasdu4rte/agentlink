import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from './commands/service'
import type { Exec } from './github'
import { installService, launchdPlist, serviceEnvironment, scheduledTaskArgs, SERVICE_LABEL, type ServiceHost } from './service'
import { createFakeRelay } from '../test/fake-relay'
import { createDevice, type Device } from '../test/harness'

let device: Device
let home: string
let calls: { command: string; args: string[] }[]

beforeEach(() => {
  device = createDevice(createFakeRelay())
  home = mkdtempSync(join(tmpdir(), 'agentlink-home-'))
  calls = []
})

afterEach(() => {
  device.cleanup()
  rmSync(home, { recursive: true, force: true })
})

function hostFor(overrides: Partial<ServiceHost> = {}): ServiceHost {
  const exec: Exec = async (command, args) => {
    calls.push({ command, args })
    return { code: 0, stdout: '', stderr: '' }
  }
  return { platform: 'darwin', executablePath: '/usr/local/bin/agentlink', home, uid: 501, exec, entryPath: '/$bunfs/root/agentlink', ...overrides }
}

const plistFile = () => join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)

test('plist runs "<exe> watch", keeps it alive and starts at load', () => {
  const plist = launchdPlist('/usr/local/bin/agentlink', '/tmp/logs')

  expect(plist).toContain('<string>co.agentlink.watch</string>')
  expect(plist).toContain('<string>/usr/local/bin/agentlink</string>\n    <string>watch</string>')
  expect(plist).toContain('<key>KeepAlive</key>')
  expect(plist).toContain('<key>RunAtLoad</key>')
  expect(plist).toContain('<string>/tmp/logs/watch.err.log</string>')
})

test('plist escapes a path with & and spaces', () => {
  const plist = launchdPlist('/Users/a & b/My Apps/agentlink', '/tmp/l<o>gs')

  expect(plist).toContain('<string>/Users/a &amp; b/My Apps/agentlink</string>')
  expect(plist).toContain('/tmp/l&lt;o&gt;gs/watch.out.log')
  expect(plist).not.toContain('a & b')
})

test('scheduled task runs at logon for the current user with the quoted exe path', () => {
  expect(scheduledTaskArgs('C:\\Program Files\\agentlink\\agentlink.exe')).toEqual([
    '/Create', '/TN', 'agentlink-watch', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', '"C:\\Program Files\\agentlink\\agentlink.exe" watch',
  ])
})

test('install on an unsupported platform exits 1 with a clear message', async () => {
  const failure = await service(['install'], device.deps, hostFor({ platform: 'linux' })).catch((error) => error)

  expect(failure.exitCode).toBe(1)
  expect(failure.message).toBe('A instalação do serviço só é suportada no macOS e no Windows.')
  expect(calls).toEqual([])
})

test('install on macOS writes the plist, creates the log dir and bootstraps the agent', async () => {
  await service(['install'], device.deps, hostFor())

  const plist = readFileSync(plistFile(), 'utf8')
  expect(plist).toContain('<string>/usr/local/bin/agentlink</string>')
  expect(plist).toContain(join(device.deps.configDir, 'logs', 'watch.out.log'))
  expect(existsSync(join(device.deps.configDir, 'logs'))).toBe(true)
  expect(calls.at(-1)).toEqual({ command: 'launchctl', args: ['bootstrap', 'gui/501', plistFile()] })
  expect(device.stdout).toEqual([
    'Serviço instalado: o agentlink watch iniciará a cada login.',
    'Se instalar o gh ou o claude em outro lugar depois, rode "agentlink service install" de novo.',
  ])
})

test('install on Windows creates and starts the scheduled task', async () => {
  const exe = 'C:\\Program Files\\agentlink\\agentlink.exe'
  await service(['install'], device.deps, hostFor({ platform: 'win32', executablePath: exe }))

  expect(calls).toEqual([
    { command: 'schtasks', args: scheduledTaskArgs(exe) },
    { command: 'schtasks', args: ['/Run', '/TN', 'agentlink-watch'] },
  ])
})

test('install refuses to run when the entry is not embedded in a compiled binary', async () => {
  for (const entryPath of ['/Users/me/agentlink/src/main.ts', 'C:\\work\\main.ts']) {
    const failure = await service(['install'], device.deps, hostFor({ entryPath })).catch((error) => error)

    expect(failure.exitCode).toBe(1)
    expect(failure.message).toBe('O serviço só pode ser instalado a partir do binário compilado do agentlink, não via bun.')
  }
  expect(calls).toEqual([])
  expect(existsSync(plistFile())).toBe(false)
})

test('install accepts the embedded entry prefixes of compiled binaries on every platform', async () => {
  for (const entryPath of ['/$bunfs/root/agentlink', 'B:\\~BUN\\root\\agentlink.exe', 'B:/~BUN/root/agentlink.exe']) {
    await service(['install'], device.deps, hostFor({ entryPath }))
  }
})

test('plist carries PATH and AGENTLINK_HOME from the installing environment, XML-escaped', () => {
  const plist = launchdPlist('/bin/agentlink', '/tmp/logs', { path: '/opt/a&b:/usr/bin', agentlinkHome: '/data/<x>' })

  expect(plist).toContain('<key>EnvironmentVariables</key>')
  expect(plist).toContain('<key>PATH</key>\n    <string>/opt/a&amp;b:/usr/bin</string>')
  expect(plist).toContain('<key>AGENTLINK_HOME</key>\n    <string>/data/&lt;x&gt;</string>')
})

test('plist omits AGENTLINK_HOME when it is not set', () => {
  const plist = launchdPlist('/bin/agentlink', '/tmp/logs', { path: '/usr/bin' })

  expect(plist).toContain('<key>PATH</key>')
  expect(plist).not.toContain('AGENTLINK_HOME')
})

test('plist does not respawn after a clean exit and throttles restarts', () => {
  const plist = launchdPlist('/bin/agentlink', '/tmp/logs')

  expect(plist).toContain('<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>')
  expect(plist).toContain('<key>ThrottleInterval</key>\n  <integer>30</integer>')
})

test('service environment falls back to a Homebrew-aware PATH when PATH is empty or unset', () => {
  const fallback = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

  expect(serviceEnvironment({}).path).toBe(fallback)
  expect(serviceEnvironment({ PATH: '' }).path).toBe(fallback)
  expect(serviceEnvironment({ PATH: '/x/bin' })).toEqual({ path: '/x/bin', agentlinkHome: undefined })
  expect(serviceEnvironment({ PATH: '/x/bin', AGENTLINK_HOME: '' }).agentlinkHome).toBeUndefined()
})

test('install on macOS writes the installing PATH and AGENTLINK_HOME into the plist', async () => {
  const deps = { ...device.deps, env: { PATH: '/opt/homebrew/bin:/a&b', AGENTLINK_HOME: '/data/agentlink' } }

  await service(['install'], deps, hostFor())

  const plist = readFileSync(plistFile(), 'utf8')
  expect(plist).toContain('<string>/opt/homebrew/bin:/a&amp;b</string>')
  expect(plist).toContain('<string>/data/agentlink</string>')
})

test('install on macOS without PATH or AGENTLINK_HOME uses the fallback PATH only', async () => {
  await service(['install'], { ...device.deps, env: {} }, hostFor())

  const plist = readFileSync(plistFile(), 'utf8')
  expect(plist).toContain('<string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>')
  expect(plist).not.toContain('AGENTLINK_HOME')
})

test('scheduled task passes AGENTLINK_HOME through cmd /c only when set', () => {
  expect(scheduledTaskArgs('C:\\a\\agentlink.exe', 'D:\\data dir').at(-1)).toBe(
    'cmd /c "set AGENTLINK_HOME=D:\\data dir&& "C:\\a\\agentlink.exe" watch"',
  )
  expect(scheduledTaskArgs('C:\\a\\agentlink.exe').at(-1)).toBe('"C:\\a\\agentlink.exe" watch')
})

test('install on Windows wraps the action with AGENTLINK_HOME and creates no logs directory', async () => {
  const exe = 'C:\\a\\agentlink.exe'
  const deps = { ...device.deps, env: { AGENTLINK_HOME: 'D:\\data' } }

  await service(['install'], deps, hostFor({ platform: 'win32', executablePath: exe }))

  expect(calls[0]?.args.at(-1)).toBe('cmd /c "set AGENTLINK_HOME=D:\\data&& "C:\\a\\agentlink.exe" watch"')
  expect(existsSync(join(device.deps.configDir, 'logs'))).toBe(false)
})

test('install on Windows rejects an AGENTLINK_HOME with cmd metacharacters', async () => {
  for (const unsafe of ['D:\\a"b', 'D:\\a&b', 'D:\\a|b', 'D:\\a<b', 'D:\\a>b', 'D:\\a^b', 'D:\\%TEMP%']) {
    const deps = { ...device.deps, env: { AGENTLINK_HOME: unsafe } }
    const failure = await service(['install'], deps, hostFor({ platform: 'win32' })).catch((error) => error)

    expect(failure.exitCode).toBe(1)
    expect(failure.message).toContain('AGENTLINK_HOME')
  }
  expect(calls).toEqual([])
})

test('bootstrap is retried with a pause after bootout and succeeds on a later attempt', async () => {
  const sleeps: number[] = []
  let bootstraps = 0
  const exec: Exec = async (command, args) => {
    calls.push({ command, args })
    if (args[0] !== 'bootstrap') return { code: 0, stdout: '', stderr: '' }
    bootstraps += 1
    return { code: bootstraps < 3 ? 5 : 0, stdout: '', stderr: 'busy' }
  }
  const deps = { ...device.deps, sleep: async (ms: number) => void sleeps.push(ms) }

  await installService(deps, hostFor({ exec }))

  expect(bootstraps).toBe(3)
  expect(sleeps).toEqual([1000, 1000])
})

test('bootstrap gives up after three attempts and reports the error', async () => {
  const sleeps: number[] = []
  let bootstraps = 0
  const exec: Exec = async (_command, args) => {
    if (args[0] === 'bootstrap') bootstraps += 1
    return { code: args[0] === 'bootstrap' ? 5 : 0, stdout: '', stderr: 'Bootstrap failed' }
  }
  const deps = { ...device.deps, sleep: async (ms: number) => void sleeps.push(ms) }

  const failure = await installService(deps, hostFor({ exec })).catch((error) => error)

  expect(bootstraps).toBe(3)
  expect(sleeps).toEqual([1000, 1000])
  expect(failure.message).toBe('Falha ao executar launchctl: Bootstrap failed')
})

test('a failing launchctl bootstrap is reported as an error', async () => {
  const exec: Exec = async (_command, args) => ({ code: args[0] === 'bootstrap' ? 5 : 0, stdout: '', stderr: 'Bootstrap failed' })

  const failure = await service(['install'], device.deps, hostFor({ exec })).catch((error) => error)

  expect(failure.exitCode).toBe(1)
  expect(failure.message).toBe('Falha ao executar launchctl: Bootstrap failed')
})

test('uninstall on macOS boots the agent out and removes the plist, and is idempotent', async () => {
  await service(['install'], device.deps, hostFor())
  calls.length = 0

  await service(['uninstall'], device.deps, hostFor())
  await service(['uninstall'], device.deps, hostFor({ exec: async () => ({ code: 3, stdout: '', stderr: 'not loaded' }) }))

  expect(calls).toEqual([{ command: 'launchctl', args: ['bootout', 'gui/501/co.agentlink.watch'] }])
  expect(existsSync(plistFile())).toBe(false)
})

test('uninstall on Windows deletes the scheduled task even when it is already gone', async () => {
  await service(['uninstall'], device.deps, hostFor({ platform: 'win32', exec: async (command, args) => {
    calls.push({ command, args })
    return { code: 1, stdout: '', stderr: 'not found' }
  } }))

  expect(calls).toEqual([{ command: 'schtasks', args: ['/Delete', '/TN', 'agentlink-watch', '/F'] }])
})

test('an unknown service action is a usage error', async () => {
  const failure = await service(['restart'], device.deps, hostFor()).catch((error) => error)

  expect(failure.exitCode).toBe(2)
})
