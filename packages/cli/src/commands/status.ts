import { fingerprint } from '@agentlink/protocol'
import type { Deps } from '../deps'
import { describeRelayError } from '../errors'
import { RelayError } from '../relay-client'
import type { MessageState, StoredMessage } from '../store'
import { parseCommand, requirePositionals } from './args'
import { openSession, type Session } from './session'

const USAGE = 'Uso: agentlink status [--json]'
const STATE_LABELS: Record<Exclude<MessageState, 'submitting'>, string> = {
  pending: 'pendentes',
  processing: 'em processamento',
  done: 'concluídas',
  failed: 'com falha',
  unsupported: 'não suportadas',
}

type Connection = { ok: true; pending: number } | { ok: false; error: string }

async function checkConnection(session: Session): Promise<Connection> {
  try {
    const { pending } = await session.client.mailboxStatus()
    return { ok: true, pending }
  } catch (error) {
    if (!(error instanceof RelayError)) throw error
    return { ok: false, error: describeRelayError(error) }
  }
}

function describeConnection(connection: Connection): string {
  if (connection.ok) return `conectado (${connection.pending} mensagem(ns) aguardando no relay)`
  return `com problema: ${connection.error}`
}

function countByState(messages: StoredMessage[]): Record<keyof typeof STATE_LABELS, number> {
  const counts = { pending: 0, processing: 0, done: 0, failed: 0, unsupported: 0 }
  for (const message of messages) counts[message.state === 'submitting' ? 'processing' : message.state] += 1
  return counts
}

export async function status(args: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseCommand(args, { json: { type: 'boolean' } }, USAGE)
  requirePositionals(positionals, 0, USAGE)
  if (values.json && (await deps.keys.load()) === null) {
    deps.stdout(JSON.stringify({ initialized: false }))
    return
  }
  const session = await openSession(deps)
  const store = await deps.store()
  const counts = countByState(store.list())
  const connection = await checkConnection(session)
  const peers = Object.entries(session.config.peers).map(([handle, peer]) => ({
    handle,
    githubLogin: peer.githubLogin,
    fingerprint: fingerprint(session.self, { handle, signPublic: peer.signPublic, boxPublic: peer.boxPublic }),
  }))

  if (values.json) {
    deps.stdout(JSON.stringify({ initialized: true, handle: session.config.handle, relayUrl: session.config.relayUrl, connection, peers, messages: counts }, null, 2))
    return
  }
  deps.stdout(`Apelido: ${session.config.handle}`)
  deps.stdout(`Relay: ${session.config.relayUrl}`)
  deps.stdout(`Conexão: ${describeConnection(connection)}`)
  deps.stdout(peers.length === 0 ? 'Pares: nenhum' : 'Pares:')
  for (const peer of peers) deps.stdout(`  ${peer.handle} (GitHub: ${peer.githubLogin}) fingerprint ${peer.fingerprint}`)
  deps.stdout('Mensagens locais:')
  for (const [state, label] of Object.entries(STATE_LABELS)) deps.stdout(`  ${label}: ${counts[state as keyof typeof STATE_LABELS]}`)
}
