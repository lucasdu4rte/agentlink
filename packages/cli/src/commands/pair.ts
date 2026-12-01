import { HANDLE_PATTERN, type PublicIdentity } from '@agentlink/protocol'
import type { Deps } from '../deps'
import { CliError, UsageError } from '../errors'
import { RelayError } from '../relay-client'
import { parseCommand, requirePositionals } from './args'
import { openSession, rememberPeer, type Session } from './session'

const CREATE_USAGE = 'Uso: agentlink pair create'
const JOIN_USAGE = 'Uso: agentlink pair join <apelido> <código>'
const PAIR_USAGE = `${CREATE_USAGE}\n${JOIN_USAGE}`
const PAIRING_CODE = /^\d{6}$/

export const PAIR_WAIT_MS = 600_000
export const PAIR_POLL_MS = 2_000

function formatLocalTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
}

function sameIdentity(a: PublicIdentity, b: PublicIdentity): boolean {
  return a.handle === b.handle && a.signPublic === b.signPublic && a.boxPublic === b.boxPublic
}

async function findJoinedPeer(session: Session, knownPeers: PublicIdentity[]): Promise<PublicIdentity | undefined> {
  try {
    const peers = await session.client.listPeers()
    return peers.find((peer) => !knownPeers.some((known) => sameIdentity(known, peer)))
  } catch (error) {
    if (error instanceof RelayError && error.code === 'unreachable') return undefined
    throw error
  }
}

async function waitForNewPeer(deps: Deps, session: Session, knownPeers: PublicIdentity[]): Promise<PublicIdentity> {
  const deadline = deps.now().getTime() + PAIR_WAIT_MS
  while (deps.now().getTime() < deadline) {
    const joined = await findJoinedPeer(session, knownPeers)
    if (joined) return joined
    await deps.sleep(PAIR_POLL_MS)
  }
  throw new CliError('Tempo esgotado: ninguém usou o código. Rode `agentlink pair create` para gerar outro.')
}

async function pairCreate(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, CREATE_USAGE)
  requirePositionals(positionals, 0, CREATE_USAGE)
  const session = await openSession(deps)
  const relayPeers = await session.client.listPeers()
  const knownPeers = relayPeers.filter((peer) => Object.hasOwn(session.config.peers, peer.handle))
  const { code, expiresAt } = await session.client.createPairing()
  deps.stdout(`Código de pareamento: ${code}`)
  deps.stdout(`Válido até ${formatLocalTime(expiresAt)}. Peça para a outra pessoa rodar:`)
  deps.stdout(`  agentlink pair join ${session.config.handle} ${code}`)
  deps.stdout('Aguardando a outra pessoa...')
  const peer = await waitForNewPeer(deps, session, knownPeers)
  await rememberPeer(deps, session, peer)
}

async function pairJoin(args: string[], deps: Deps): Promise<void> {
  const { positionals } = parseCommand(args, {}, JOIN_USAGE)
  const [ownerHandle, code] = requirePositionals(positionals, 2, JOIN_USAGE) as [string, string]
  if (!HANDLE_PATTERN.test(ownerHandle)) throw new UsageError(`Apelido inválido: ${ownerHandle}\n${JOIN_USAGE}`)
  if (!PAIRING_CODE.test(code)) throw new UsageError(`O código de pareamento tem 6 dígitos.\n${JOIN_USAGE}`)
  const session = await openSession(deps)
  const owner = await session.client.redeemPairing(ownerHandle, code)
  await session.client.putPeer(owner.handle)
  await rememberPeer(deps, session, owner)
}

export async function pair(args: string[], deps: Deps): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'create') return pairCreate(rest, deps)
  if (subcommand === 'join') return pairJoin(rest, deps)
  throw new UsageError(PAIR_USAGE)
}
