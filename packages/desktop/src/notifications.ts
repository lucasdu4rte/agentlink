import { isPermissionGranted, requestPermission, sendNotification } from '@tauri-apps/plugin-notification'
import type { MessageView } from './cli'

const RESULT_LABELS: Record<string, string> = { approved: 'aprovou', commented: 'comentou', failed: 'não conseguiu revisar' }

let permission: Promise<boolean> | null = null

function allowed(): Promise<boolean> {
  permission ??= isPermissionGranted().then(async (granted) => granted || (await requestPermission()) === 'granted')
  return permission
}

function shortPr(url: string | null): string {
  const match = url === null ? null : /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(url)
  return match === null ? (url ?? '') : `${match[1]}#${match[2]}`
}

function describe(message: MessageView): { title: string; body: string } | null {
  if (message.direction !== 'in') return null
  if (message.type === 'review-request') return { title: `${message.peer} pediu revisão`, body: shortPr(message.prUrl) }
  if (message.type !== 'review-result') return null
  const verb = RESULT_LABELS[message.status ?? ''] ?? 'respondeu'
  return { title: `${message.peer} ${verb} ${shortPr(message.prUrl)}`, body: message.summary ?? '' }
}

export async function notifyNew(previous: MessageView[] | null, current: MessageView[]): Promise<void> {
  if (previous === null) return
  const known = new Set(previous.map((message) => message.id))
  const fresh = current.filter((message) => !known.has(message.id)).map(describe).filter((item) => item !== null)
  if (fresh.length === 0 || !(await allowed())) return
  for (const notification of fresh) sendNotification(notification)
}
