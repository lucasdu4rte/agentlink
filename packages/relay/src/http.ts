import { base64urlDecode, HANDLE_PATTERN, verifyRequest, type PublicIdentity } from '@agentlink/protocol'
import type { Mailbox } from './mailbox'

export const INVITE_HEADER = 'x-agentlink-invite'
export const ADMIN_HEADER = 'x-agentlink-admin'

const KEY_BYTES = 32

export type ErrorCode =
  | 'invalid-invite'
  | 'invalid-admin'
  | 'invalid-handle'
  | 'invalid-body'
  | 'handle-taken'
  | 'unknown-mailbox'
  | 'bad-signature'
  | 'clock-skew'
  | 'forbidden'
  | 'invalid-request'
  | 'not-paired'
  | 'invalid-envelope'
  | 'too-large'
  | 'mailbox-full'
  | 'id-conflict'
  | 'upgrade-required'
  | 'wrong-code'
  | 'code-expired'
  | 'not-found'
  | 'method-not-allowed'
  | 'internal'

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

export function failure(error: ErrorCode, status: number): Response {
  return json({ error }, status)
}

export function accepted(): Response {
  return new Response(null, { status: 202 })
}

export function noContent(): Response {
  return new Response(null, { status: 204 })
}

export function mailboxFor(env: Env, handle: string): DurableObjectStub<Mailbox> {
  return env.MAILBOX.get(env.MAILBOX.idFromName(handle))
}

async function digest(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
}

export async function secretMatches(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (provided === null || !expected) return false
  const [providedDigest, expectedDigest] = await Promise.all([digest(provided), digest(expected)])
  return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest)
}

function hasKeyOfLength(value: unknown): boolean {
  return typeof value === 'string' && base64urlDecode(value)?.length === KEY_BYTES
}

export type ParsedIdentity = { ok: true; identity: PublicIdentity } | { ok: false; error: 'invalid-handle' | 'invalid-body' }

export function parseIdentity(text: string): ParsedIdentity {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, error: 'invalid-body' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, error: 'invalid-body' }
  const { handle, signPublic, boxPublic } = value as Record<string, unknown>
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) return { ok: false, error: 'invalid-handle' }
  if (!hasKeyOfLength(signPublic) || !hasKeyOfLength(boxPublic)) return { ok: false, error: 'invalid-body' }
  return { ok: true, identity: { handle, signPublic: signPublic as string, boxPublic: boxPublic as string } }
}

export type Authentication = { ok: true; signer: string } | { ok: false; response: Response }

export async function authenticate(request: Request, env: Env, body: string): Promise<Authentication> {
  const handle = request.headers.get('x-agentlink-handle')
  const timestamp = request.headers.get('x-agentlink-timestamp')
  const signature = request.headers.get('x-agentlink-signature')
  const rejected = { ok: false, response: failure('bad-signature', 401) } as const
  if (!handle || !timestamp || !signature || !HANDLE_PATTERN.test(handle)) return rejected

  const identity = await mailboxFor(env, handle).getIdentity()
  if (!identity) return rejected

  const verdict = verifyRequest({
    method: request.method,
    path: new URL(request.url).pathname,
    body,
    timestamp,
    signature,
    signPublic: identity.signPublic,
  })
  if (verdict.ok) return { ok: true, signer: handle }
  return { ok: false, response: failure(verdict.reason, 401) }
}

export async function rejectUnlessOwner(request: Request, env: Env, handle: string): Promise<Response | null> {
  const auth = await authenticate(request, env, await request.text())
  if (!auth.ok) return auth.response
  return auth.signer === handle ? null : failure('forbidden', 403)
}
