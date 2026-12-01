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
  entryPath: string
}

export function defaultServiceHost(): ServiceHost {
  return {
    platform: process.platform,
    executablePath: process.execPath,
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    exec: defaultExec,
    entryPath: Bun.main,
  }
}

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] as string)
}

const FALLBACK_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
const UNSAFE_WINDOWS_HOME = /["&|<>^%]/
const BOOTSTRAP_ATTEMPTS = 3
const BOOTSTRAP_PAUSE_MS = 1000

export interface ServiceEnvironment {
  path: string
  agentlinkHome?: string
}

export function serviceEnvironment(env: NodeJS.ProcessEnv): ServiceEnvironment {
  const path = env.PATH === undefined || env.PATH === '' ? FALLBACK_PATH : env.PATH
  const agentlinkHome = env.AGENTLINK_HOME === undefined || env.AGENTLINK_HOME === '' ? undefined : env.AGENTLINK_HOME
  return { path, agentlinkHome }
}

function environmentVariablesXml(environment: ServiceEnvironment): string {
  const home =
    environment.agentlinkHome === undefined
      ? ''
      : `
    <key>AGENTLINK_HOME</key>
    <string>${escapeXml(environment.agentlinkHome)}</string>`
  return `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(environment.path)}</string>${home}
  </dict>
`
}

export function launchdPlist(executablePath: string, logDir: string, environment: ServiceEnvironment = { path: FALLBACK_PATH }): string {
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
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
${environmentVariablesXml(environment)}  <key>StandardOutPath</key>
  <string>${escapeXml(join(logDir, 'watch.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(join(logDir, 'watch.err.log'))}</string>
</dict>
</plist>
`
}

export function scheduledTaskArgs(executablePath: string, agentlinkHome?: string): string[] {
  const action =
    agentlinkHome === undefined ? `"${executablePath}" watch` : `cmd /c "set AGENTLINK_HOME=${agentlinkHome}&& "${executablePath}" watch"`
  return ['/Create', '/TN', SCHEDULED_TASK_NAME, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', action]
}

function plistPath(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
}

const EMBEDDED_ENTRY_PREFIX = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/

function assertCompiledBinary(entryPath: string): void {
  if (EMBEDDED_ENTRY_PREFIX.test(entryPath)) return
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
  writeFileSync(path, launchdPlist(host.executablePath, logDir, serviceEnvironment(deps.env)))
  await host.exec('launchctl', ['bootout', `gui/${host.uid}/${SERVICE_LABEL}`])
  await bootstrapWithRetry(deps, host, path)
}

async function bootstrapWithRetry(deps: Deps, host: ServiceHost, path: string): Promise<void> {
  const args = ['bootstrap', `gui/${host.uid}`, path]
  for (let attempt = 1; attempt < BOOTSTRAP_ATTEMPTS; attempt++) {
    const result = await host.exec('launchctl', args)
    if (result.code === 0) return
    await deps.sleep(BOOTSTRAP_PAUSE_MS)
  }
  await runChecked(host, 'launchctl', args)
}

async function installScheduledTask(deps: Deps, host: ServiceHost): Promise<void> {
  const { agentlinkHome } = serviceEnvironment(deps.env)
  if (agentlinkHome !== undefined && UNSAFE_WINDOWS_HOME.test(agentlinkHome)) {
    throw new CliError('AGENTLINK_HOME contém caracteres não suportados no Windows (" & | < > ^ %). Use outro diretório.')
  }
  await runChecked(host, 'schtasks', scheduledTaskArgs(host.executablePath, agentlinkHome))
  await runChecked(host, 'schtasks', ['/Run', '/TN', SCHEDULED_TASK_NAME])
}

export async function installService(deps: Deps, host: ServiceHost = defaultServiceHost()): Promise<void> {
  if (host.platform !== 'darwin' && host.platform !== 'win32') throw unsupportedPlatform()
  assertCompiledBinary(host.entryPath)
  if (host.platform === 'darwin') await installLaunchAgent(deps, host)
  else await installScheduledTask(deps, host)
  deps.stdout('Serviço instalado: o agentlink watch iniciará a cada login.')
  deps.stdout('Se instalar o gh ou o claude em outro lugar depois, rode "agentlink service install" de novo.')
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
