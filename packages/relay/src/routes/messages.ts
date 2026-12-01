import { HANDLE_PATTERN, isEnvelope } from '@agentlink/protocol'
import { accepted, authenticate, failure, json, mailboxFor, noContent, rejectUnlessOwner } from '../http'

export const MAX_ENVELOPE_BYTES = 16_384

const ENQUEUE_REJECTIONS = {
  'not-paired': { error: 'not-paired', status: 403 },
  full: { error: 'mailbox-full', status: 429 },
  'id-conflict': { error: 'id-conflict', status: 409 },
} as const

function parseEnvelope(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function enqueueMessage(request: Request, env: Env, handle: string): Promise<Response> {
  const bytes = await request.arrayBuffer()
  const body = new TextDecoder().decode(bytes)
  const auth = await authenticate(request, env, body)
  if (!auth.ok) return auth.response
  if (!HANDLE_PATTERN.test(handle)) return failure('unknown-mailbox', 404)
  if (bytes.byteLength > MAX_ENVELOPE_BYTES) return failure('too-large', 413)

  const envelope = parseEnvelope(body)
  if (!isEnvelope(envelope) || envelope.from !== auth.signer || envelope.to !== handle) return failure('invalid-envelope', 400)

  const outcome = await mailboxFor(env, handle).enqueue(envelope, auth.signer)
  if (outcome === 'queued') return accepted()
  const { error, status } = ENQUEUE_REJECTIONS[outcome]
  return failure(error, status)
}

export async function listMessages(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  return json({ messages: await mailboxFor(env, handle).listMessages() })
}

export async function ackMessage(request: Request, env: Env, handle: string, id: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  await mailboxFor(env, handle).ackMessage(id)
  return noContent()
}
