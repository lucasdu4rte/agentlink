import { fingerprint } from '@agentlink/protocol'
import type { Deps } from '../deps'
import { describeRelayError } from '../errors'
import { RelayError } from '../relay-client'
import type { MessageState } from '../store'
import { parseCommand, requirePositionals } from './args'
import { openSession, type Session } from './session'

const USAGE = 'Uso: agentlink status'
const STATE_LABELS: Record<Exclude<MessageState, 'submitting'>, string> = {
  pending: 'pendentes',
  processing: 'em processamento',
  done: 'concluídas',
  failed: 'com falha',
  unsupported: 'não suportadas',
}

async function describeConnection(session: Session): Promise<string> {
  try {
    const { pending } = await session.client.mailboxStatus()
    return `conectado (${pending} mensagem(ns) aguardando no relay)`
  } catch (error) {
    if (!(error instanceof RelayError)) throw error
    return `com problema: ${describeRelayError(error)}`
  }
}

export async function status(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, USAGE)
  requirePositionals(positionals, 0, USAGE)
  const session = await openSession(deps)
  const store = await deps.store()
  const messages = store.list()

  deps.stdout(`Apelido: ${session.config.handle}`)
  deps.stdout(`Relay: ${session.config.relayUrl}`)
  deps.stdout(`Conexão: ${await describeConnection(session)}`)
  const peers = Object.entries(session.config.peers)
  deps.stdout(peers.length === 0 ? 'Pares: nenhum' : 'Pares:')
  for (const [handle, peer] of peers) {
    const shared = fingerprint(session.self, { handle, signPublic: peer.signPublic, boxPublic: peer.boxPublic })
    deps.stdout(`  ${handle} (GitHub: ${peer.githubLogin}) fingerprint ${shared}`)
  }
  deps.stdout('Mensagens locais:')
  for (const [state, label] of Object.entries(STATE_LABELS)) {
    deps.stdout(`  ${label}: ${messages.filter((message) => (message.state === 'submitting' ? 'processing' : message.state) === state).length}`)
  }
}
