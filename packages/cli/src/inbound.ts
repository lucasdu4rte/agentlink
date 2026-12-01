import {
  isMessageId,
  openEnvelope,
  parsePrUrl,
  sealEnvelope,
  SUMMARY_MAX_LENGTH,
  type Envelope,
  type Payload,
  type ReviewStatus,
} from '@agentlink/protocol'
import type { PeerConfig } from './config'
import type { Deps } from './deps'
import { CliError } from './errors'
import { GitHubError, type GitHubErrorCode } from './github'
import { describeReason, evaluateRequest, type RejectReason } from './policy'
import type { MessageStore } from './store'
import { openSession, type Session } from './commands/session'

export type InboundOutcome =
  | { kind: 'queued'; id: string }
  | { kind: 'held'; id: string }
  | { kind: 'rejected'; id: string; reason: RejectReason }
  | { kind: 'failed'; id: string; error: string }
  | { kind: 'result'; id: string }
  | { kind: 'unsupported'; id: string }
  | { kind: 'duplicate'; id: string }
  | { kind: 'dropped'; reason: 'invalid-id' | 'unknown-sender' | 'bad-signature' | 'decrypt-failed' }

export interface Messaging {
  deps: Deps
  session: Session
  store: MessageStore
}

type ReviewRequest = Extract<Payload, { type: 'review-request' }>
type ReviewResult = Extract<Payload, { type: 'review-result' }>
type DropReason = Extract<InboundOutcome, { kind: 'dropped' }>['reason']

const DROP_TEXTS: Record<DropReason, string> = {
  'invalid-id': 'id inválido',
  'unknown-sender': 'remetente não pareado',
  'bad-signature': 'assinatura inválida',
  'decrypt-failed': 'falha ao decifrar',
}

const GITHUB_FAILURE_TEXTS: Record<GitHubErrorCode, string> = {
  'gh-missing': 'gh não está instalado na máquina do revisor',
  'gh-unauthenticated': 'gh não está autenticado na máquina do revisor',
  'not-found': 'PR não encontrado',
  failed: 'não foi possível consultar o PR',
}

const STATUS_LABELS: Record<ReviewStatus, string> = {
  approved: 'aprovado',
  commented: 'comentado',
  failed: 'falhou',
}

const LINE_BREAKS = /[\t\n\r\u2028\u2029]+/g
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu
const LOGGED_FIELD_MAX_LENGTH = 64

export function sanitizeText(text: string): string {
  return text.replace(LINE_BREAKS, ' ').replace(UNSAFE_CHARACTERS, '').trim().slice(0, SUMMARY_MAX_LENGTH)
}

export async function openMessaging(deps: Deps): Promise<Messaging> {
  const session = await openSession(deps)
  return { deps, session, store: await deps.store() }
}

export function withCurrentConfig(messaging: Messaging): Messaging {
  return { ...messaging, session: { ...messaging.session, config: messaging.deps.config.load() } }
}

const UNVERIFIED_DROPS: readonly DropReason[] = ['unknown-sender', 'bad-signature']

export function isUnverifiedDrop(outcome: InboundOutcome): boolean {
  return outcome.kind === 'dropped' && UNVERIFIED_DROPS.includes(outcome.reason)
}

export function isKnownPeer(messaging: Messaging, handle: string): boolean {
  return knownPeer(messaging, handle) !== undefined
}

function knownPeer(messaging: Messaging, handle: string): PeerConfig | undefined {
  const { peers } = messaging.session.config
  return Object.hasOwn(peers, handle) ? peers[handle] : undefined
}

function canonicalPrUrl(prUrl: string): string {
  const parsed = parsePrUrl(prUrl)
  if (parsed === null) throw new Error('invalid pull request URL in a validated payload')
  return parsed.canonicalUrl
}

export function askForRelease(messaging: Messaging, request: { id: string; peer: string; prUrl: string }): void {
  if (!messaging.store.markReleaseAsked(request.id)) return
  notifyInBackground(messaging.deps, 'agentlink: revisão aguardando você', `${request.peer} pediu revisão de ${request.prUrl}`)
}

function notifyInBackground(deps: Deps, title: string, body: string): void {
  const report = (error: unknown) =>
    deps.stderr(`Não foi possível enviar a notificação: ${error instanceof Error ? error.message : String(error)}`)
  try {
    deps.notifier.notify(title, body).catch(report)
  } catch (error) {
    report(error)
  }
}

function drop(deps: Deps, envelope: Envelope, reason: DropReason): InboundOutcome {
  const logged = (text: string) => sanitizeText(text).slice(0, LOGGED_FIELD_MAX_LENGTH)
  deps.stderr(`Mensagem ${logged(envelope.id)} de ${logged(envelope.from)} descartada: ${DROP_TEXTS[reason]}`)
  return { kind: 'dropped', reason }
}

export async function sendPayload(messaging: Messaging, peer: string, payload: Payload): Promise<string> {
  const { deps, session, store } = messaging
  const config = knownPeer(messaging, peer)
  if (config === undefined) throw new CliError(`${peer} não está na lista de pares.`)
  const envelope = sealEnvelope({
    payload,
    senderHandle: session.config.handle,
    senderKeys: session.keys,
    recipient: { handle: peer, signPublic: config.signPublic, boxPublic: config.boxPublic },
    now: deps.now(),
  })
  await session.client.send(envelope)
  store.insert({ id: envelope.id, direction: 'out', peer, payload, state: payload.type === 'review-request' ? 'pending' : 'done' })
  return envelope.id
}

async function sendResultTo(messaging: Messaging, peer: string, prUrl: string, status: ReviewStatus, summary: string): Promise<void> {
  const body = { prUrl: canonicalPrUrl(prUrl), status, summary: sanitizeText(summary) }
  await sendPayload(messaging, peer, { v: 1, type: 'review-result', body })
}

export async function sendResult(messaging: Messaging, requestId: string, status: ReviewStatus, summary: string): Promise<void> {
  const request = messaging.store.get(requestId)
  if (request === null || request.direction !== 'in' || request.payload?.type !== 'review-request') {
    throw new CliError(`Pedido de revisão ${requestId} não encontrado.`)
  }
  await sendResultTo(messaging, request.peer, request.payload.body.prUrl, status, summary)
}

export interface HandleOptions {
  lastAttempt?: boolean
}

export async function handleEnvelope(messaging: Messaging, envelope: Envelope, options: HandleOptions = {}): Promise<InboundOutcome> {
  const { deps, session, store } = messaging
  const reject = (reason: DropReason): InboundOutcome =>
    options.lastAttempt === false && UNVERIFIED_DROPS.includes(reason) ? { kind: 'dropped', reason } : drop(deps, envelope, reason)
  if (!isMessageId(envelope.id)) return reject('invalid-id')
  const peer = knownPeer(messaging, envelope.from)
  if (peer === undefined) return reject('unknown-sender')

  const opened = openEnvelope({
    envelope,
    recipientKeys: session.keys,
    sender: { handle: envelope.from, signPublic: peer.signPublic, boxPublic: peer.boxPublic },
  })
  if (!opened.ok && (opened.reason === 'bad-signature' || opened.reason === 'decrypt-failed')) {
    return reject(opened.reason)
  }
  if (store.get(envelope.id) !== null) return { kind: 'duplicate', id: envelope.id }
  if (!opened.ok) return storeUnsupported(messaging, envelope)
  if (opened.payload.type === 'review-request') return handleRequest(messaging, envelope, opened.payload)
  return handleResult(messaging, envelope, opened.payload)
}

function storeUnsupported(messaging: Messaging, envelope: Envelope): InboundOutcome {
  const inserted = messaging.store.insert({ id: envelope.id, direction: 'in', peer: envelope.from, payload: null, state: 'unsupported' })
  return { kind: inserted === 'duplicate' ? 'duplicate' : 'unsupported', id: envelope.id }
}

async function handleRequest(messaging: Messaging, envelope: Envelope, request: ReviewRequest): Promise<InboundOutcome> {
  const { deps, session, store } = messaging
  const prUrl = canonicalPrUrl(request.body.prUrl)
  const payload: ReviewRequest = { v: 1, type: 'review-request', body: { prUrl } }

  let pr
  try {
    pr = await deps.github.viewPr(prUrl)
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error
    return failRequest(messaging, envelope, payload, { kind: 'github-unavailable', error: GITHUB_FAILURE_TEXTS[error.code] })
  }

  const decision = evaluateRequest({ config: session.config, peer: envelope.from, pr })
  if (decision.decision === 'reject') {
    return failRequest(messaging, envelope, payload, { kind: 'policy-rejected', reason: decision.reason })
  }

  const inserted = store.insert({ id: envelope.id, direction: 'in', peer: envelope.from, payload, state: 'pending' })
  if (inserted === 'duplicate') return { kind: 'duplicate', id: envelope.id }
  if (decision.decision === 'auto') return { kind: 'queued', id: envelope.id }
  askForRelease(messaging, { id: envelope.id, peer: envelope.from, prUrl })
  return { kind: 'held', id: envelope.id }
}

type RequestFailure = { kind: 'github-unavailable'; error: string } | { kind: 'policy-rejected'; reason: RejectReason }

async function failRequest(messaging: Messaging, envelope: Envelope, payload: ReviewRequest, failure: RequestFailure): Promise<InboundOutcome> {
  const { store } = messaging
  const reason = failure.kind === 'policy-rejected' ? describeReason(failure.reason) : failure.error
  const outcome: InboundOutcome =
    failure.kind === 'policy-rejected'
      ? { kind: 'rejected', id: envelope.id, reason: failure.reason }
      : { kind: 'failed', id: envelope.id, error: failure.error }
  await sendResultTo(messaging, envelope.from, payload.body.prUrl, 'failed', reason)
  const inserted = store.insert({ id: envelope.id, direction: 'in', peer: envelope.from, payload, state: 'failed' })
  if (inserted === 'duplicate') return { kind: 'duplicate', id: envelope.id }
  store.update(envelope.id, { error: reason })
  return outcome
}

async function handleResult(messaging: Messaging, envelope: Envelope, result: ReviewResult): Promise<InboundOutcome> {
  const { deps, store } = messaging
  const prUrl = canonicalPrUrl(result.body.prUrl)
  const { status } = result.body
  const summary = sanitizeText(result.body.summary)
  const payload: ReviewResult = { v: 1, type: 'review-result', body: { prUrl, status, summary } }

  const inserted = store.insert({ id: envelope.id, direction: 'in', peer: envelope.from, payload, state: 'done' })
  if (inserted === 'duplicate') return { kind: 'duplicate', id: envelope.id }

  const request = store
    .list({ peer: envelope.from, direction: 'out' })
    .find((message) => message.state === 'pending' && message.payload?.type === 'review-request' && message.payload.body.prUrl === prUrl)
  if (request !== undefined) store.update(request.id, { state: 'done' })

  const verdict = `${prUrl}: ${STATUS_LABELS[status]}`
  notifyInBackground(deps, `agentlink: ${envelope.from} respondeu`, summary === '' ? verdict : `${verdict}. ${summary}`)
  return { kind: 'result', id: envelope.id }
}
