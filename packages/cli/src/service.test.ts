import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { service } from './commands/service'
import type { Exec } from './github'
import { launchdPlist, scheduledTaskArgs, SERVICE_LABEL, type ServiceHost } from './service'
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
  return { platform: 'darwin', executablePath: '/usr/local/bin/agentlink', home, uid: 501, exec, ...overrides }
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
  expect(device.stdout).toEqual(['Serviço instalado: o agentlink watch iniciará a cada login.'])
})

test('install on Windows creates and starts the scheduled task', async () => {
  const exe = 'C:\\Program Files\\agentlink\\agentlink.exe'
  await service(['install'], device.deps, hostFor({ platform: 'win32', executablePath: exe }))

  expect(calls).toEqual([
    { command: 'schtasks', args: scheduledTaskArgs(exe) },
    { command: 'schtasks', args: ['/Run', '/TN', 'agentlink-watch'] },
  ])
})

test('install refuses to run through bun instead of a compiled binary', async () => {
  for (const executablePath of ['/opt/homebrew/bin/bun', 'C:\\bun\\bun.exe']) {
    const failure = await service(['install'], device.deps, hostFor({ executablePath })).catch((error) => error)

    expect(failure.exitCode).toBe(1)
    expect(failure.message).toBe('O serviço só pode ser instalado a partir do binário compilado do agentlink, não via bun.')
  }
  expect(calls).toEqual([])
  expect(existsSync(plistFile())).toBe(false)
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
