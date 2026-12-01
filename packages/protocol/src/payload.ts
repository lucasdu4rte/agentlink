import { parsePrUrl } from './pr-url'

const REVIEW_STATUSES = ['approved', 'commented', 'failed'] as const

export type ReviewStatus = (typeof REVIEW_STATUSES)[number]

export type Payload =
  | { v: 1; type: 'review-request'; body: { prUrl: string } }
  | { v: 1; type: 'review-result'; body: { prUrl: string; status: ReviewStatus; summary: string } }

export type ParsedPayload =
  | { ok: true; payload: Payload }
  | { ok: false; reason: 'unsupported' | 'invalid-payload' }

export const SUMMARY_MAX_LENGTH = 500

const unsupported: ParsedPayload = { ok: false, reason: 'unsupported' }
const invalid: ParsedPayload = { ok: false, reason: 'invalid-payload' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(record: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(record)
  return actual.length === keys.length && keys.every((key) => key in record)
}

function isReviewStatus(value: unknown): value is ReviewStatus {
  return REVIEW_STATUSES.some((status) => status === value)
}

function isPrUrl(value: unknown): value is string {
  return typeof value === 'string' && parsePrUrl(value) !== null
}

function parseReviewRequest(body: unknown): ParsedPayload {
  if (!isRecord(body) || !hasExactKeys(body, ['prUrl'])) return invalid
  if (!isPrUrl(body.prUrl)) return invalid
  return { ok: true, payload: { v: 1, type: 'review-request', body: { prUrl: body.prUrl } } }
}

function parseReviewResult(body: unknown): ParsedPayload {
  if (!isRecord(body) || !hasExactKeys(body, ['prUrl', 'status', 'summary'])) return invalid
  const { prUrl, status, summary } = body
  if (!isPrUrl(prUrl)) return invalid
  if (!isReviewStatus(status)) return invalid
  if (typeof summary !== 'string' || summary.length > SUMMARY_MAX_LENGTH) return invalid
  return {
    ok: true,
    payload: { v: 1, type: 'review-result', body: { prUrl, status, summary } },
  }
}

export function parsePayload(value: unknown): ParsedPayload {
  if (!isRecord(value)) return invalid
  if (typeof value.v !== 'number') return invalid
  if (value.v !== 1) return unsupported
  if (value.type === 'review-request') return parseReviewRequest(value.body)
  if (value.type === 'review-result') return parseReviewResult(value.body)
  return unsupported
}
