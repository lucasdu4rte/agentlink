import { SUMMARY_MAX_LENGTH, type ReviewStatus } from '@agentlink/protocol'
import { CliError } from './errors'
import { GitHubError, type GitHub, type GitHubErrorCode, type PullRequestInfo } from './github'
import { askForRelease, isKnownPeer, sendResult, type Messaging } from './inbound'
import { describeReason, evaluateRequest, type PolicyDecision, type RejectReason } from './policy'
import type { StoredMessage } from './store'

export const AGENT_REVIEW_PREFIX = '[review por agente]'
export const DECLINED_ERROR = 'recusado'
export const DECLINED_SUMMARY = 'recusado pelo revisor'
const REPLY_NOT_DELIVERED = 'reply not delivered'

export type RefusalReason = RejectReason | 'not-processing' | 'not-released' | 'empty-body'

export type SubmitOutcome =
  | { kind: 'submitted'; status: Extract<ReviewStatus, 'approved' | 'commented'> }
  | { kind: 'stale' }
  | { kind: 'refused'; reason: RefusalReason }

export type StartRefusal = RejectReason | 'unknown-request' | 'not-pending' | 'not-released' | 'github-unavailable'

export class StartRefusedError extends CliError {
  constructor(
    readonly reason: StartRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'StartRefusedError'
  }
}

const LOCAL_REFUSAL_TEXTS = {
  'not-processing': 'a revisão não está em andamento',
  'not-released': 'a revisão exige liberação do dono (`agentlink run <id>`)',
  'empty-body': 'o corpo da revisão está vazio',
}

const isLocalRefusal = (reason: RefusalReason): reason is keyof typeof LOCAL_REFUSAL_TEXTS => Object.hasOwn(LOCAL_REFUSAL_TEXTS, reason)

type LocalStartRefusal = Exclude<StartRefusal, RejectReason>

const START_REFUSAL_TEXTS: Record<LocalStartRefusal, string> = {
  'unknown-request': 'pedido não encontrado',
  'not-pending': 'o pedido não está pendente',
  'not-released': 'aguardando liberação',
  'github-unavailable': 'GitHub indisponível',
}

const isLocalStartRefusal = (reason: StartRefusal): reason is LocalStartRefusal => Object.hasOwn(START_REFUSAL_TEXTS, reason)

export function describeStartRefusal(reason: StartRefusal): string {
  return isLocalStartRefusal(reason) ? START_REFUSAL_TEXTS[reason] : describeReason(reason)
}

export function describeRefusal(reason: RefusalReason): string {
  return isLocalRefusal(reason) ? LOCAL_REFUSAL_TEXTS[reason] : describeReason(reason)
}

export function incomingRequest(message: StoredMessage | null): (StoredMessage & { payload: { type: 'review-request' } }) | null {
  if (message === null || message.direction !== 'in' || message.payload?.type !== 'review-request') return null
  return message as StoredMessage & { payload: { type: 'review-request' } }
}

export async function fetchPullRequest(github: GitHub, prUrl: string): Promise<PullRequestInfo> {
  try {
    return await github.viewPr(prUrl)
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error
    throw new CliError(`Não foi possível consultar o PR: ${error.message}`)
  }
}

const TRANSIENT_GITHUB_CODES: readonly GitHubErrorCode[] = ['gh-missing', 'gh-unauthenticated', 'failed']

async function fetchPullRequestForStart(github: GitHub, prUrl: string): Promise<PullRequestInfo> {
  try {
    return await github.viewPr(prUrl)
  } catch (error) {
    if (error instanceof GitHubError && TRANSIENT_GITHUB_CODES.includes(error.code)) {
      throw new StartRefusedError('github-unavailable', `Não foi possível consultar o PR: ${error.message}`)
    }
    if (error instanceof GitHubError) throw new CliError(`Não foi possível consultar o PR: ${error.message}`)
    throw error
  }
}

export async function failReview(messaging: Messaging, id: string, error: string, summary: string): Promise<void> {
  const request = incomingRequest(messaging.store.get(id))
  const peerGone = request !== null && !isKnownPeer(messaging, request.peer)
  if (!peerGone) await sendResult(messaging, id, 'failed', summary)
  messaging.store.update(id, { state: 'failed', error: peerGone ? `${error} (${REPLY_NOT_DELIVERED})` : error })
}

export async function rejectReview(messaging: Messaging, id: string, reason: RejectReason): Promise<void> {
  const text = describeReason(reason)
  await failReview(messaging, id, text, text)
}

async function rejectClaimed(messaging: Messaging, id: string, reason: RejectReason): Promise<void> {
  try {
    await rejectReview(messaging, id, reason)
  } catch (error) {
    messaging.store.update(id, { error: `${describeReason(reason)} (${REPLY_NOT_DELIVERED})` })
    messaging.deps.stderr(`Não foi possível avisar o autor sobre o pedido ${id}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function isReleasedFor(request: StoredMessage, pr: PullRequestInfo): boolean {
  return request.released && request.releasedSha === pr.headRefOid
}

function isMissingRelease(decision: PolicyDecision, request: StoredMessage, pr: PullRequestInfo): boolean {
  return decision.decision === 'manual' && !isReleasedFor(request, pr)
}

type IncomingRequest = StoredMessage & { payload: { type: 'review-request' } }

const RELEASE_CLEARED = { released: false, releasedSha: null } as const

function requeue(messaging: Messaging, id: string, changes: { released?: false; releasedSha?: null } = {}): boolean {
  if (!messaging.store.transition(id, 'processing', 'pending')) return false
  messaging.store.update(id, { headSha: null, ...changes })
  return true
}

function askOwner(messaging: Messaging, request: IncomingRequest): void {
  askForRelease(messaging, { id: request.id, peer: request.peer, prUrl: request.payload.body.prUrl })
}

function requeueAwaitingRelease(messaging: Messaging, request: IncomingRequest): boolean {
  if (!requeue(messaging, request.id, RELEASE_CLEARED)) return false
  askOwner(messaging, request)
  return true
}

function holdForRelease(messaging: Messaging, request: IncomingRequest): void {
  if (request.released && !messaging.store.clearRelease(request.id, request.releasedSha)) return
  askOwner(messaging, request)
}

export async function startReview(messaging: Messaging, id: string): Promise<{ prUrl: string; headSha: string }> {
  const { store, session, deps } = messaging
  const request = incomingRequest(store.get(id))
  if (request === null) throw new StartRefusedError('unknown-request', `Pedido de revisão ${id} não encontrado.`)
  if (request.state !== 'pending') throw new StartRefusedError('not-pending', `O pedido ${id} não está pendente (estado: ${request.state}).`)

  const { prUrl } = request.payload.body
  const pr = await fetchPullRequestForStart(deps.github, prUrl)
  const decision = evaluateRequest({ config: session.config, peer: request.peer, pr })
  if (decision.decision === 'reject') {
    await rejectReview(messaging, id, decision.reason)
    throw new StartRefusedError(decision.reason, `Revisão recusada: ${describeReason(decision.reason)}.`)
  }
  if (isMissingRelease(decision, request, pr)) {
    holdForRelease(messaging, request)
    throw new StartRefusedError('not-released', `O pedido ${id} exige liberação. Rode \`agentlink run ${id}\`.`)
  }

  if (!store.beginProcessing(id, pr.headRefOid)) {
    throw new StartRefusedError('not-pending', `O pedido ${id} não está mais pendente.`)
  }
  return { prUrl, headSha: pr.headRefOid }
}

function withAgentPrefix(body: string): string {
  return body.startsWith(AGENT_REVIEW_PREFIX) ? body : `${AGENT_REVIEW_PREFIX} ${body}`
}

async function publishClaimed(messaging: Messaging, input: { id: string; pr: PullRequestInfo; event: 'APPROVE' | 'COMMENT'; body: string }): Promise<void> {
  try {
    await messaging.deps.github.submitReview({ pr: input.pr, event: input.event, body: input.body })
  } catch (error) {
    messaging.store.update(input.id, { state: 'processing' })
    if (!(error instanceof GitHubError)) throw error
    throw new CliError(`Não foi possível publicar a revisão no GitHub: ${error.message}`)
  }
}

async function replyDelivered(messaging: Messaging, id: string, status: 'approved' | 'commented', body: string): Promise<boolean> {
  try {
    await sendResult(messaging, id, status, body.slice(0, SUMMARY_MAX_LENGTH))
    return true
  } catch (error) {
    messaging.deps.stderr(`A revisão foi publicada, mas a resposta ao autor não foi entregue: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

export async function submitReview(
  messaging: Messaging,
  input: { id: string; event: 'APPROVE' | 'COMMENT'; body: string },
): Promise<SubmitOutcome> {
  const { store, session, deps } = messaging
  const request = incomingRequest(store.get(input.id))
  if (request === null || request.state !== 'processing') return { kind: 'refused', reason: 'not-processing' }
  if (input.body.trim() === '') return { kind: 'refused', reason: 'empty-body' }

  const pr = await fetchPullRequest(deps.github, request.payload.body.prUrl)
  const decision = evaluateRequest({ config: session.config, peer: request.peer, pr })
  if (decision.decision === 'reject') {
    if (!store.transition(input.id, 'processing', 'failed')) return { kind: 'refused', reason: 'not-processing' }
    await rejectClaimed(messaging, input.id, decision.reason)
    return { kind: 'refused', reason: decision.reason }
  }
  if (pr.headRefOid !== request.headSha) {
    const requeued = decision.decision === 'manual' ? requeueAwaitingRelease(messaging, request) : requeue(messaging, input.id)
    return requeued ? { kind: 'stale' } : { kind: 'refused', reason: 'not-processing' }
  }
  if (isMissingRelease(decision, request, pr)) {
    if (!requeueAwaitingRelease(messaging, request)) return { kind: 'refused', reason: 'not-processing' }
    return { kind: 'refused', reason: 'not-released' }
  }
  if (!store.transition(input.id, 'processing', 'submitting')) return { kind: 'refused', reason: 'not-processing' }

  const body = input.event === 'APPROVE' ? withAgentPrefix(input.body) : input.body
  await publishClaimed(messaging, { id: input.id, pr, event: input.event, body })

  const status = input.event === 'APPROVE' ? 'approved' : 'commented'
  const delivered = await replyDelivered(messaging, input.id, status, body)
  store.update(input.id, delivered ? { state: 'done' } : { state: 'done', error: REPLY_NOT_DELIVERED })
  return { kind: 'submitted', status }
}
