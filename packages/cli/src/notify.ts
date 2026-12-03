import { defaultExec, type Exec } from './github'

export interface Notifier {
  notify(title: string, body: string): Promise<void>
}

const MACOS_SCRIPT = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run']

export const NOTIFY_TIMEOUT_MS = 10_000

const TITLE_VARIABLE = 'AGENTLINK_NOTIFY_TITLE'
const BODY_VARIABLE = 'AGENTLINK_NOTIFY_BODY'

const WINDOWS_SCRIPT = [
  '& {',
  'Add-Type -AssemblyName System.Windows.Forms, System.Drawing;',
  '$icon = New-Object System.Windows.Forms.NotifyIcon;',
  '$icon.Icon = [System.Drawing.SystemIcons]::Information;',
  '$icon.Visible = $true;',
  "$icon.ShowBalloonTip(5000, $args[0], $args[1], [System.Windows.Forms.ToolTipIcon]::Info);",
  'Start-Sleep -Seconds 6;',
  '$icon.Dispose()',
  `} $env:${TITLE_VARIABLE} $env:${BODY_VARIABLE}`,
].join(' ')

const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT]
const WSL_SHARED_VARIABLES = `${TITLE_VARIABLE}:${BODY_VARIABLE}`

type Dispatch = (exec: Exec, title: string, body: string) => Promise<unknown>

const notifyThroughWindowsHost: Dispatch = (exec, title, body) =>
  exec('powershell.exe', POWERSHELL_ARGS, {
    env: { [TITLE_VARIABLE]: title, [BODY_VARIABLE]: body, WSLENV: WSL_SHARED_VARIABLES },
    timeoutMs: NOTIFY_TIMEOUT_MS,
  })

const notifyThroughDesktop: Dispatch = (exec, title, body) => exec('notify-send', ['--', title, body], { timeoutMs: NOTIFY_TIMEOUT_MS })

const DISPATCHERS: Partial<Record<NodeJS.Platform, Dispatch>> = {
  darwin: (exec, title, body) => exec('osascript', [...MACOS_SCRIPT.flatMap((line) => ['-e', line]), title, body], { timeoutMs: NOTIFY_TIMEOUT_MS }),
  win32: (exec, title, body) => exec('powershell', POWERSHELL_ARGS, { env: { [TITLE_VARIABLE]: title, [BODY_VARIABLE]: body }, timeoutMs: NOTIFY_TIMEOUT_MS }),
}

export function isWsl(env: NodeJS.ProcessEnv): boolean {
  return (env.WSL_DISTRO_NAME ?? '') !== ''
}

function dispatcherFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Dispatch | undefined {
  if (platform !== 'linux') return DISPATCHERS[platform]
  return isWsl(env) ? notifyThroughWindowsHost : notifyThroughDesktop
}

export const DESKTOP_APP_PROCESS = 'agentlink-desktop'

async function windowsProcessRunning(exec: Exec, tasklist: string): Promise<boolean> {
  const image = `${DESKTOP_APP_PROCESS}.exe`
  const { stdout } = await exec(tasklist, ['/FI', `IMAGENAME eq ${image}`, '/NH'], { timeoutMs: NOTIFY_TIMEOUT_MS })
  return stdout.toLowerCase().includes(image)
}

async function desktopAppRunning(exec: Exec, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    if (platform === 'darwin') return (await exec('pgrep', ['-x', DESKTOP_APP_PROCESS], { timeoutMs: NOTIFY_TIMEOUT_MS })).code === 0
    if (platform === 'win32') return await windowsProcessRunning(exec, 'tasklist')
    if (platform === 'linux' && isWsl(env)) return await windowsProcessRunning(exec, 'tasklist.exe')
    return false
  } catch {
    return false
  }
}

export function createNotifier(platform: NodeJS.Platform = process.platform, exec: Exec = defaultExec, env: NodeJS.ProcessEnv = process.env): Notifier {
  const dispatch = dispatcherFor(platform, env)
  return {
    notify: async (title, body) => {
      if (dispatch === undefined) return
      if (await desktopAppRunning(exec, platform, env)) return
      try {
        await dispatch(exec, title, body)
      } catch {}
    },
  }
}
