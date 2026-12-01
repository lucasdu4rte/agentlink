import type { StoredMessage } from '../store'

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

export function toView(message: StoredMessage): MessageView {
  return {
    id: message.id,
    direction: message.direction,
    peer: message.peer,
    type: message.payload?.type ?? 'unsupported',
    prUrl: message.payload?.body.prUrl ?? null,
    state: message.state,
    createdAt: message.createdAt,
    ...(message.payload?.type === 'review-result' ? { status: message.payload.body.status, summary: message.payload.body.summary } : {}),
    ...(message.error === null ? {} : { error: message.error }),
  }
}

export function formatView(view: MessageView): string {
  const arrow = view.direction === 'in' ? '<-' : '->'
  const detail = view.status === undefined ? view.error : `${view.status}: ${view.summary}`
  return [view.createdAt, view.id, `${arrow} ${view.peer}`, view.type, view.state, view.prUrl ?? '', detail ?? ''].join('  ').trimEnd()
}
