import { SUMMARY_MAX_LENGTH, type ReviewStatus } from '@agentlink/protocol'
import { CliError } from './errors'
import { GitHubError, type PullRequestInfo } from './github'
import { sendResult, type Messaging } from './inbound'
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

export type StartRefusal = RejectReason | 'unknown-request' | 'not-pending' | 'not-released'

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

export function describeRefusal(reason: RefusalReason): string {
  return isLocalRefusal(reason) ? LOCAL_REFUSAL_TEXTS[reason] : describeReason(reason)
}

export function incomingRequest(message: StoredMessage | null): (StoredMessage & { payload: { type: 'review-request' } }) | null {
  if (message === null || message.direction !== 'in' || message.payload?.type !== 'review-request') return null
  return message as StoredMessage & { payload: { type: 'review-request' } }
}

async function fetchPr(messaging: Messaging, prUrl: string): Promise<PullRequestInfo> {
  try {
    return await messaging.deps.github.viewPr(prUrl)
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error
    throw new CliError(`Não foi possível consultar o PR: ${error.message}`)
  }
}

export async function failReview(messaging: Messaging, id: string, error: string, summary: string): Promise<void> {
  await sendResult(messaging, id, 'failed', summary)
  messaging.store.update(id, { state: 'failed', error })
}

async function rejectReview(messaging: Messaging, id: string, reason: RejectReason): Promise<void> {
  const text = describeReason(reason)
  await failReview(messaging, id, text, text)
}

export async function startReview(messaging: Messaging, id: string): Promise<{ prUrl: string; headSha: string }> {
  const { store, session } = messaging
  const request = incomingRequest(store.get(id))
  if (request === null) throw new StartRefusedError('unknown-request', `Pedido de revisão ${id} não encontrado.`)
  if (request.state !== 'pending') throw new StartRefusedError('not-pending', `O pedido ${id} não está pendente (estado: ${request.state}).`)

  const { prUrl } = request.payload.body
  const pr = await fetchPr(messaging, prUrl)
  const decision = evaluateRequest({ config: session.config, peer: request.peer, pr })
  if (decision.decision === 'reject') {
    await rejectReview(messaging, id, decision.reason)
    throw new StartRefusedError(decision.reason, `Revisão recusada: ${describeReason(decision.reason)}.`)
  }
  if (decision.decision === 'manual' && !request.released) {
    throw new StartRefusedError('not-released', `O pedido ${id} exige liberação. Rode \`agentlink run ${id}\`.`)
  }

  store.beginProcessing(id, pr.headRefOid)
  return { prUrl, headSha: pr.headRefOid }
}

function withAgentPrefix(body: string): string {
  return body.startsWith(AGENT_REVIEW_PREFIX) ? body : `${AGENT_REVIEW_PREFIX} ${body}`
}

function isMissingRelease(decision: PolicyDecision, request: StoredMessage): boolean {
  return decision.decision === 'manual' && !request.released
}

export async function submitReview(
  messaging: Messaging,
  input: { id: string; event: 'APPROVE' | 'COMMENT'; body: string },
): Promise<SubmitOutcome> {
  const { store, session, deps } = messaging
  const request = incomingRequest(store.get(input.id))
  if (request === null || request.state !== 'processing') return { kind: 'refused', reason: 'not-processing' }
  if (input.body.trim() === '') return { kind: 'refused', reason: 'empty-body' }

  const pr = await fetchPr(messaging, request.payload.body.prUrl)
  const decision = evaluateRequest({ config: session.config, peer: request.peer, pr })
  if (decision.decision === 'reject') {
    await rejectReview(messaging, input.id, decision.reason)
    return { kind: 'refused', reason: decision.reason }
  }
  if (isMissingRelease(decision, request)) {
    store.update(input.id, { state: 'pending' })
    return { kind: 'refused', reason: 'not-released' }
  }
  if (pr.headRefOid !== request.headSha) {
    store.update(input.id, { state: 'pending' })
    return { kind: 'stale' }
  }

  const body = input.event === 'APPROVE' ? withAgentPrefix(input.body) : input.body
  try {
    await deps.github.submitReview({ pr, event: input.event, body })
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error
    throw new CliError(`Não foi possível publicar a revisão no GitHub: ${error.message}`)
  }

  const status = input.event === 'APPROVE' ? 'approved' : 'commented'
  try {
    await sendResult(messaging, input.id, status, body.slice(0, SUMMARY_MAX_LENGTH))
    store.update(input.id, { state: 'done' })
  } catch (error) {
    store.update(input.id, { state: 'done', error: REPLY_NOT_DELIVERED })
    deps.stderr(`A revisão foi publicada, mas a resposta ao autor não foi entregue: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { kind: 'submitted', status }
}
