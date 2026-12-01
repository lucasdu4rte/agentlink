import { modeFor, type Config } from './config'
import type { PullRequestInfo } from './github'

export type RejectReason =
  | 'invalid-url'
  | 'unknown-peer'
  | 'org-not-allowed'
  | 'author-mismatch'
  | 'pr-not-open'
  | 'mode-ignore'
  | 'checks-not-passing'

export type PolicyDecision = { decision: 'auto' } | { decision: 'manual' } | { decision: 'reject'; reason: RejectReason }

const REASON_TEXTS: Record<RejectReason, string> = {
  'invalid-url': 'URL de PR inválida',
  'unknown-peer': 'remetente não é um par configurado',
  'org-not-allowed': 'repositório fora das organizações permitidas',
  'author-mismatch': 'autor do PR não é o par que enviou',
  'pr-not-open': 'o PR não está aberto',
  'mode-ignore': 'revisões para esta branch estão desativadas',
  'checks-not-passing': 'os checks do PR não estão passando',
}

const reject = (reason: RejectReason): PolicyDecision => ({ decision: 'reject', reason })

export function evaluateRequest(input: { config: Config; peer: string; pr: PullRequestInfo }): PolicyDecision {
  const { config, peer, pr } = input
  const peerConfig = Object.hasOwn(config.peers, peer) ? config.peers[peer] : undefined
  if (peerConfig === undefined) return reject('unknown-peer')

  const allowedOrgs = config.github.allowedOrgs.map((org) => org.toLowerCase())
  if (!allowedOrgs.includes(pr.owner.toLowerCase())) return reject('org-not-allowed')
  if (peerConfig.githubLogin.toLowerCase() !== pr.author.toLowerCase()) return reject('author-mismatch')
  if (pr.state !== 'OPEN') return reject('pr-not-open')

  const mode = modeFor(config, pr.baseRefName)
  if (mode === 'ignore') return reject('mode-ignore')
  if (config.github.requireChecks && pr.checks !== 'passing' && pr.checks !== 'none') return reject('checks-not-passing')
  return { decision: mode }
}

export function describeReason(reason: RejectReason): string {
  return REASON_TEXTS[reason]
}
