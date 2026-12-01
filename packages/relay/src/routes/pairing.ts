import { HANDLE_PATTERN } from '@agentlink/protocol'
import { authenticate, failure, json, mailboxFor, noContent, rejectUnlessOwner } from '../http'

const PAIRING_CODE = /^\d{6}$/

function parseCode(text: string): string | null {
  try {
    const code = (JSON.parse(text) as { code?: unknown } | null)?.code
    return typeof code === 'string' && PAIRING_CODE.test(code) ? code : null
  } catch {
    return null
  }
}

const REDEEM_FAILURES = {
  'wrong-code': 403,
  'code-expired': 410,
} as const

export async function createPairingCode(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  return json(await mailboxFor(env, handle).createPairingCode(), 201)
}

export async function redeemPairingCode(request: Request, env: Env, handle: string): Promise<Response> {
  const body = await request.text()
  const auth = await authenticate(request, env, body)
  if (!auth.ok) return auth.response
  if (auth.signer === handle) return failure('invalid-request', 400)

  const code = parseCode(body)
  if (code === null) return failure('invalid-body', 400)
  if (!HANDLE_PATTERN.test(handle)) return failure('unknown-mailbox', 404)

  const joiner = await mailboxFor(env, auth.signer).getIdentity()
  const owner = mailboxFor(env, handle)
  if (!joiner || !(await owner.getIdentity())) return failure('unknown-mailbox', 404)

  const outcome = await owner.redeemPairingCode(code, joiner)
  if (!outcome.ok) return failure(outcome.reason, REDEEM_FAILURES[outcome.reason])
  return json({ identity: outcome.identity })
}

export async function listPeers(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  return json({ peers: await mailboxFor(env, handle).listPeers() })
}

export async function addPeer(request: Request, env: Env, handle: string, peerHandle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  if (peerHandle === handle) return failure('invalid-request', 400)
  if (!HANDLE_PATTERN.test(peerHandle)) return failure('unknown-mailbox', 404)

  const peer = await mailboxFor(env, peerHandle).getIdentity()
  if (!peer) return failure('unknown-mailbox', 404)
  await mailboxFor(env, handle).addPeer(peer)
  return noContent()
}

export async function removePeer(request: Request, env: Env, handle: string, peerHandle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  await mailboxFor(env, handle).removePeer(peerHandle)
  return noContent()
}
