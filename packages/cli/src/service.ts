import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Deps } from './deps'
import { CliError } from './errors'
import { defaultExec, type Exec } from './github'
import { ensurePrivateDir } from './private-files'

export const SERVICE_LABEL = 'co.agentlink.watch'
export const SCHEDULED_TASK_NAME = 'agentlink-watch'

export interface ServiceHost {
  platform: NodeJS.Platform
  executablePath: string
  home: string
  uid: number
  exec: Exec
}

export function defaultServiceHost(): ServiceHost {
  return {
    platform: process.platform,
    executablePath: process.execPath,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    exec: defaultExec,
  }
}

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] as string)
}

export function launchdPlist(executablePath: string, logDir: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(executablePath)}</string>
    <string>watch</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(join(logDir, 'watch.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(logDir, 'watch.err.log'))}</string>
</dict>
</plist>
`
}

export function scheduledTaskArgs(executablePath: string): string[] {
  return ['/Create', '/TN', SCHEDULED_TASK_NAME, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', `"${executablePath}" watch`]
}

function plistPath(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
}

function assertCompiledBinary(executablePath: string): void {
  const name = (executablePath.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '')
  if (name !== 'bun' && name !== 'node') return
  throw new CliError('O serviço só pode ser instalado a partir do binário compilado do agentlink, não via bun.')
}

function unsupportedPlatform(): CliError {
  return new CliError('A instalação do serviço só é suportada no macOS e no Windows.')
}

async function runChecked(host: ServiceHost, command: string, args: string[]): Promise<void> {
  const result = await host.exec(command, args)
  if (result.code === 0) return
  const detail = result.stderr.trim()
  throw new CliError(`Falha ao executar ${command}${detail === '' ? '' : `: ${detail}`}`)
}

async function installLaunchAgent(deps: Deps, host: ServiceHost): Promise<void> {
  const logDir = join(deps.configDir, 'logs')
  ensurePrivateDir(logDir)
  const path = plistPath(host.home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, launchdPlist(host.executablePath, logDir))
  await host.exec('launchctl', ['bootout', `gui/${host.uid}/${SERVICE_LABEL}`])
  await runChecked(host, 'launchctl', ['bootstrap', `gui/${host.uid}`, path])
}

async function installScheduledTask(deps: Deps, host: ServiceHost): Promise<void> {
  ensurePrivateDir(join(deps.configDir, 'logs'))
  await runChecked(host, 'schtasks', scheduledTaskArgs(host.executablePath))
  await runChecked(host, 'schtasks', ['/Run', '/TN', SCHEDULED_TASK_NAME])
}

export async function installService(deps: Deps, host: ServiceHost = defaultServiceHost()): Promise<void> {
  if (host.platform !== 'darwin' && host.platform !== 'win32') throw unsupportedPlatform()
  assertCompiledBinary(host.executablePath)
  if (host.platform === 'darwin') await installLaunchAgent(deps, host)
  else await installScheduledTask(deps, host)
  deps.stdout('Serviço instalado: o agentlink watch iniciará a cada login.')
}

export async function uninstallService(deps: Deps, host: ServiceHost = defaultServiceHost()): Promise<void> {
  if (host.platform !== 'darwin' && host.platform !== 'win32') throw unsupportedPlatform()
  if (host.platform === 'darwin') {
    await host.exec('launchctl', ['bootout', `gui/${host.uid}/${SERVICE_LABEL}`])
    const path = plistPath(host.home)
    if (existsSync(path)) rmSync(path)
  } else {
    await host.exec('schtasks', ['/Delete', '/TN', SCHEDULED_TASK_NAME, '/F'])
  }
  deps.stdout('Serviço removido.')
}
