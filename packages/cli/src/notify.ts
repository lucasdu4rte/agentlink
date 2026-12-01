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

type Dispatch = (exec: Exec, title: string, body: string) => Promise<unknown>

const DISPATCHERS: Partial<Record<NodeJS.Platform, Dispatch>> = {
  darwin: (exec, title, body) => exec('osascript', [...MACOS_SCRIPT.flatMap((line) => ['-e', line]), title, body], { timeoutMs: NOTIFY_TIMEOUT_MS }),
  win32: (exec, title, body) =>
    exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], { env: { [TITLE_VARIABLE]: title, [BODY_VARIABLE]: body }, timeoutMs: NOTIFY_TIMEOUT_MS }),
}

export function createNotifier(platform: NodeJS.Platform = process.platform, exec: Exec = defaultExec): Notifier {
  const dispatch = DISPATCHERS[platform]
  return {
    notify: async (title, body) => {
      if (dispatch === undefined) return
      try {
        await dispatch(exec, title, body)
      } catch {}
    },
  }
}
