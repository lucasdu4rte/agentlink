export const MAX_REVIEW_BODY_LENGTH = 60_000

export interface Verdict {
  event: 'APPROVE' | 'COMMENT'
  body: string
}

const EVENTS: Record<string, Verdict['event']> = { approve: 'APPROVE', comment: 'COMMENT' }
const FENCED = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/

function unfenced(output: string): string {
  const trimmed = output.trim()
  return FENCED.exec(trimmed)?.[1]?.trim() ?? trimmed
}

function parseObject(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{')) return null
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function isReviewBody(body: unknown): body is string {
  return typeof body === 'string' && body.trim() !== '' && body.length <= MAX_REVIEW_BODY_LENGTH
}

export function parseVerdict(output: string): Verdict | null {
  const object = parseObject(unfenced(output))
  if (object === null || Object.keys(object).length !== 2) return null
  const { verdict, body } = object
  if (typeof verdict !== 'string' || !Object.hasOwn(EVENTS, verdict) || !isReviewBody(body)) return null
  return { event: EVENTS[verdict]!, body }
}
