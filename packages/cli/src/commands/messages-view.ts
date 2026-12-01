import type { StoredMessage } from '../store'

export interface MessageView {
  id: string
  direction: 'in' | 'out'
  peer: string
  type: string
  prUrl: string | null
  state: string
  createdAt: string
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
  }
}

export function formatView(view: MessageView): string {
  const arrow = view.direction === 'in' ? '<-' : '->'
  return [view.createdAt, view.id, `${arrow} ${view.peer}`, view.type, view.state, view.prUrl ?? ''].join('  ').trimEnd()
}
