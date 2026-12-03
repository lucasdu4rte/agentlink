import { Channel, invoke } from '@tauri-apps/api/core'

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

export interface CliLocation {
  backend: 'local' | 'wsl'
  installed: string | null
  bundled: string | null
  installTarget: string
}

export interface Peer {
  handle: string
  githubLogin: string
  fingerprint: string
}

export type Connection = { ok: true; pending: number } | { ok: false; error: string }

export type Status =
  | { initialized: false }
  | {
      initialized: true
      handle: string
      relayUrl: string
      connection: Connection
      peers: Peer[]
      messages: Record<'pending' | 'processing' | 'done' | 'failed' | 'unsupported', number>
    }

export interface MessageView {
  id: string
  direction: 'in' | 'out'
  peer: string
  type: string
  prUrl: string | null
  state: string
  createdAt: string
  status?: string
  summary?: string
  error?: string
}

export type PairEvent = { event: 'code'; code: string; expiresAt: string; handle: string } | { event: 'paired'; peer: string; githubLogin: string; fingerprint: string }

export class CliFailure extends Error {
  constructor(readonly result: CliResult) {
    super(result.stderr.trim() || result.stdout.trim() || `O agentlink terminou com código ${result.code}.`)
  }
}

export function runCli(args: string[], env?: Record<string, string>): Promise<CliResult> {
  return invoke<CliResult>('cli', { args, env })
}

export async function runChecked(args: string[], env?: Record<string, string>): Promise<string> {
  const result = await runCli(args, env)
  if (result.code !== 0) throw new CliFailure(result)
  return result.stdout
}

export async function runJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await runChecked(args)) as T
}

export interface Stream {
  done: Promise<CliResult>
  cancel(): void
}

export function streamCli(args: string[], onStdout: (line: string) => void): Stream {
  const id = crypto.randomUUID()
  const channel = new Channel<{ kind: 'stdout' | 'stderr'; line: string }>()
  channel.onmessage = (message) => {
    if (message.kind === 'stdout') onStdout(message.line)
  }
  return {
    done: invoke<CliResult>('cli_stream', { id, args, onLine: channel }),
    cancel: () => void invoke('cli_cancel', { id }),
  }
}

export const locateCli = () => invoke<CliLocation>('locate_cli')
export const installCli = () => invoke<string>('install_cli')
export const watchRunning = () => invoke<boolean>('watch_running')
export const openExternal = (url: string) => invoke<void>('open_external', { url })

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
