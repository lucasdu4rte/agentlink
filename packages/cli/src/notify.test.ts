import { expect, test } from 'bun:test'
import type { ExecOptions } from './github'
import { createNotifier } from './notify'

interface Call {
  command: string
  args: string[]
  options: ExecOptions | undefined
}

const APP_PROBES = ['pgrep', 'tasklist', 'tasklist.exe']

function recordingExec(calls: Call[], appRunning = false) {
  return async (command: string, args: string[], options?: ExecOptions) => {
    if (APP_PROBES.includes(command)) {
      if (command === 'pgrep') return { code: appRunning ? 0 : 1, stdout: '', stderr: '' }
      return { code: 0, stdout: appRunning ? 'agentlink-desktop.exe  4242 Console  1  90.000 K' : 'INFO: No tasks are running', stderr: '' }
    }
    calls.push({ command, args, options })
    return { code: 0, stdout: '', stderr: '' }
  }
}

const HOSTILE_TITLE = `"; do shell script "rm -rf ~" --`
const HOSTILE_BODY = `$(whoami) '; Remove-Item -Recurse C:\\ #`

test('macOS passes title and body as separate argv entries after a fixed script', async () => {
  const calls: Call[] = []

  await createNotifier('darwin', recordingExec(calls)).notify(HOSTILE_TITLE, HOSTILE_BODY)

  expect(calls).toEqual([
    {
      command: 'osascript',
      args: [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 2 of argv) with title (item 1 of argv)',
        '-e',
        'end run',
        HOSTILE_TITLE,
        HOSTILE_BODY,
      ],
      options: { timeoutMs: 10_000 },
    },
  ])
})

test('Windows runs a fixed PowerShell script and hands title and body over through the environment', async () => {
  const calls: Call[] = []

  await createNotifier('win32', recordingExec(calls)).notify(HOSTILE_TITLE, HOSTILE_BODY)

  const [call] = calls
  expect(call?.command).toBe('powershell')
  expect(call?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
  expect(call?.args).toHaveLength(4)
  expect(call?.args.join(' ')).not.toContain('rm -rf')
  expect(call?.args.join(' ')).not.toContain('Remove-Item')
  expect(call?.args[3]).toContain('$args[0]')
  expect(call?.options).toEqual({ env: { AGENTLINK_NOTIFY_TITLE: HOSTILE_TITLE, AGENTLINK_NOTIFY_BODY: HOSTILE_BODY }, timeoutMs: 10_000 })
})

test('WSL shows the balloon through the Windows host and shares title and body with it', async () => {
  const calls: Call[] = []

  await createNotifier('linux', recordingExec(calls), { WSL_DISTRO_NAME: 'Ubuntu' }).notify(HOSTILE_TITLE, HOSTILE_BODY)

  const [call] = calls
  expect(call?.command).toBe('powershell.exe')
  expect(call?.args).toHaveLength(4)
  expect(call?.args.join(' ')).not.toContain('Remove-Item')
  expect(call?.options).toEqual({
    env: { AGENTLINK_NOTIFY_TITLE: HOSTILE_TITLE, AGENTLINK_NOTIFY_BODY: HOSTILE_BODY, WSLENV: 'AGENTLINK_NOTIFY_TITLE:AGENTLINK_NOTIFY_BODY' },
    timeoutMs: 10_000,
  })
})

test('Linux outside WSL uses notify-send with title and body as separate arguments', async () => {
  const calls: Call[] = []

  await createNotifier('linux', recordingExec(calls), {}).notify(HOSTILE_TITLE, HOSTILE_BODY)

  expect(calls).toEqual([{ command: 'notify-send', args: ['--', HOSTILE_TITLE, HOSTILE_BODY], options: { timeoutMs: 10_000 } }])
})

test('other platforms do nothing', async () => {
  const calls: Call[] = []

  await createNotifier('freebsd', recordingExec(calls), {}).notify('title', 'body')

  expect(calls).toEqual([])
})

test('a failing command never throws', async () => {
  const notifier = createNotifier('darwin', async () => {
    throw new Error('osascript not found')
  })

  await expect(notifier.notify('title', 'body')).resolves.toBeUndefined()
})

test('macOS leaves the notification to the desktop app when it is running', async () => {
  const calls: Call[] = []
  await createNotifier('darwin', recordingExec(calls, true)).notify('title', 'body')
  expect(calls).toEqual([])
})

test('Windows leaves the notification to the desktop app when it is running', async () => {
  const calls: Call[] = []
  await createNotifier('win32', recordingExec(calls, true)).notify('title', 'body')
  expect(calls).toEqual([])
})

test('WSL asks the Windows host whether the desktop app is running', async () => {
  const calls: Call[] = []
  await createNotifier('linux', recordingExec(calls, true), { WSL_DISTRO_NAME: 'Ubuntu' }).notify('title', 'body')
  expect(calls).toEqual([])
})

test('a failing app probe still shows the notification', async () => {
  const calls: Call[] = []
  const exec = async (command: string, args: string[], options?: ExecOptions) => {
    if (command === 'pgrep') throw new Error('spawn failed')
    calls.push({ command, args, options })
    return { code: 0, stdout: '', stderr: '' }
  }
  await createNotifier('darwin', exec).notify('title', 'body')
  expect(calls.map((call) => call.command)).toEqual(['osascript'])
})
