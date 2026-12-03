import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Deps } from './deps'
import { CliError } from './errors'
import { runChecked, type ServiceEnvironment, type ServiceHost } from './service'

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const RUN_VALUE_NAME = 'agentlink'
export const LEGACY_SCHEDULED_TASK_NAME = 'agentlink-watch'
export const RESTART_PAUSE_SECONDS = 30

const NATIVE_SCRIPT_NAME = 'watch.cmd'
const WSL_SCRIPT_NAME = 'watch.sh'
const UNSAFE_CMD_TEXT = /["&|<>^%\r\n]/
const UNSAFE_COMMAND_LINE_TEXT = /["\r\n]/

export interface WindowsLaunch {
  file: string
  args: string[]
}

export interface WindowsTools {
  reg: string
  powershell: string
}

const NATIVE_TOOLS: WindowsTools = { reg: 'reg', powershell: 'powershell' }
const WSL_TOOLS: WindowsTools = { reg: 'reg.exe', powershell: 'powershell.exe' }

function quoteForCommandLine(value: string): string {
  if (UNSAFE_COMMAND_LINE_TEXT.test(value)) throw new CliError(`Caminho com caracteres não suportados no Windows: ${value}`)
  return /\s/.test(value) ? `"${value}"` : value
}

function quoteForPowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function quoteForShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function runCommandLine(launch: WindowsLaunch): string {
  return ['conhost.exe', '--headless', launch.file, ...launch.args].map(quoteForCommandLine).join(' ')
}

export function registerArgs(launch: WindowsLaunch): string[] {
  return ['add', RUN_KEY, '/v', RUN_VALUE_NAME, '/t', 'REG_SZ', '/d', runCommandLine(launch), '/f']
}

export function unregisterArgs(): string[] {
  return ['delete', RUN_KEY, '/v', RUN_VALUE_NAME, '/f']
}

export function startHiddenArgs(launch: WindowsLaunch): string[] {
  const argumentList = ['--headless', launch.file, ...launch.args].map((arg) => quoteForPowerShell(quoteForCommandLine(arg))).join(',')
  const script = `Start-Process -WindowStyle Hidden -FilePath 'conhost.exe' -ArgumentList ${argumentList}`
  return ['-NoProfile', '-NonInteractive', '-Command', script]
}

export function nativeWatchScript(executablePath: string, agentlinkHome?: string): string {
  if (UNSAFE_CMD_TEXT.test(executablePath)) throw new CliError('O caminho do agentlink contém caracteres não suportados no Windows (" & | < > ^ %). Mova o executável para outra pasta.')
  if (agentlinkHome !== undefined && UNSAFE_CMD_TEXT.test(agentlinkHome)) {
    throw new CliError('AGENTLINK_HOME contém caracteres não suportados no Windows (" & | < > ^ %). Use outro diretório.')
  }
  const home = agentlinkHome === undefined ? [] : [`set "AGENTLINK_HOME=${agentlinkHome}"`]
  return [
    '@echo off',
    ...home,
    ':loop',
    `"${executablePath}" watch`,
    `ping -n ${RESTART_PAUSE_SECONDS + 1} 127.0.0.1 >nul`,
    'goto loop',
    '',
  ].join('\r\n')
}

export function wslWatchScript(executablePath: string, environment: ServiceEnvironment): string {
  const home = environment.agentlinkHome === undefined ? [] : [`export AGENTLINK_HOME=${quoteForShell(environment.agentlinkHome)}`]
  return [
    '#!/bin/sh',
    `export PATH=${quoteForShell(environment.path)}`,
    ...home,
    'while :; do',
    `  ${quoteForShell(executablePath)} watch`,
    `  sleep ${RESTART_PAUSE_SECONDS}`,
    'done',
    '',
  ].join('\n')
}

export function nativeLaunch(scriptPath: string): WindowsLaunch {
  return { file: 'cmd.exe', args: ['/d', '/c', scriptPath] }
}

export function wslLaunch(env: NodeJS.ProcessEnv, scriptPath: string): WindowsLaunch {
  const distro = env.WSL_DISTRO_NAME ?? ''
  const user = env.USER ?? ''
  const userArgs = user === '' ? [] : ['-u', user]
  return { file: 'wsl.exe', args: ['-d', distro, ...userArgs, '--exec', '/bin/sh', scriptPath] }
}

async function register(host: ServiceHost, tools: WindowsTools, launch: WindowsLaunch): Promise<void> {
  await runChecked(host, tools.reg, registerArgs(launch))
  await runChecked(host, tools.powershell, startHiddenArgs(launch))
}

export async function installNativeAutostart(deps: Deps, host: ServiceHost, environment: ServiceEnvironment): Promise<void> {
  const scriptPath = join(deps.configDir, NATIVE_SCRIPT_NAME)
  writeFileSync(scriptPath, nativeWatchScript(host.executablePath, environment.agentlinkHome))
  await host.exec('schtasks', ['/Delete', '/TN', LEGACY_SCHEDULED_TASK_NAME, '/F'])
  await stopNativeWatch(host, scriptPath)
  await register(host, NATIVE_TOOLS, nativeLaunch(scriptPath))
}

export async function uninstallNativeAutostart(deps: Deps, host: ServiceHost): Promise<void> {
  const scriptPath = join(deps.configDir, NATIVE_SCRIPT_NAME)
  await host.exec(NATIVE_TOOLS.reg, unregisterArgs())
  await host.exec('schtasks', ['/Delete', '/TN', LEGACY_SCHEDULED_TASK_NAME, '/F'])
  await stopNativeWatch(host, scriptPath)
  if (existsSync(scriptPath)) rmSync(scriptPath)
}

export function stopNativeWatchArgs(scriptPath: string, executablePath: string): string[] {
  const script = [
    'Get-CimInstance Win32_Process |',
    `Where-Object { $_.CommandLine -and ($_.CommandLine.Contains(${quoteForPowerShell(scriptPath)}) -or ($_.CommandLine.Contains(${quoteForPowerShell(executablePath)}) -and $_.CommandLine -match '\\swatch\\s*$')) } |`,
    "Invoke-CimMethod -MethodName Terminate | Out-Null",
  ].join(' ')
  return ['-NoProfile', '-NonInteractive', '-Command', script]
}

async function stopNativeWatch(host: ServiceHost, scriptPath: string): Promise<void> {
  await host.exec(NATIVE_TOOLS.powershell, stopNativeWatchArgs(scriptPath, host.executablePath))
}

export async function installWslAutostart(deps: Deps, host: ServiceHost, environment: ServiceEnvironment): Promise<void> {
  const scriptPath = join(deps.configDir, WSL_SCRIPT_NAME)
  writeFileSync(scriptPath, wslWatchScript(host.executablePath, environment))
  chmodSync(scriptPath, 0o700)
  await stopWslWatch(host, scriptPath)
  await register(host, WSL_TOOLS, wslLaunch(deps.env, scriptPath))
}

export async function uninstallWslAutostart(deps: Deps, host: ServiceHost): Promise<void> {
  const scriptPath = join(deps.configDir, WSL_SCRIPT_NAME)
  await host.exec(WSL_TOOLS.reg, unregisterArgs())
  await stopWslWatch(host, scriptPath)
  if (existsSync(scriptPath)) rmSync(scriptPath)
}

async function stopWslWatch(host: ServiceHost, scriptPath: string): Promise<void> {
  await host.exec('pkill', ['-f', scriptPath])
  await host.exec('pkill', ['-f', `${host.executablePath} watch`])
}
