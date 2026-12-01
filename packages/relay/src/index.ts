import { HANDLE_PATTERN } from '@agentlink/protocol'
import { ADMIN_HEADER, authenticate, failure, INVITE_HEADER, json, mailboxFor, noContent, parseIdentity, secretMatches } from './http'

export { Mailbox } from './mailbox'

const MAILBOX_COLLECTION = '/v1/mailboxes'
const MAILBOX_ROUTE = /^\/v1\/mailboxes\/([^/]+)(?:\/(.+))?$/
const PAIRING_CODE = /^\d{6}$/
const PEER_ITEM = /^peers\/([^/]+)$/

async function registerMailbox(request: Request, env: Env): Promise<Response> {
  if (!(await secretMatches(request.headers.get(INVITE_HEADER), env.INVITE_SECRET))) return failure('invalid-invite', 401)

  const parsed = parseIdentity(await request.text())
  if (!parsed.ok) return failure(parsed.error, 400)

  const outcome = await mailboxFor(env, parsed.identity.handle).register(parsed.identity)
  if (outcome === 'taken') return failure('handle-taken', 409)
  return json({ handle: parsed.identity.handle }, 201)
}

async function deleteMailbox(request: Request, env: Env, handle: string): Promise<Response> {
  if (!(await secretMatches(request.headers.get(ADMIN_HEADER), env.ADMIN_SECRET))) return failure('invalid-admin', 401)
  if (!HANDLE_PATTERN.test(handle)) return failure('unknown-mailbox', 404)

  const existed = await mailboxFor(env, handle).destroy()
  return existed ? noContent() : failure('unknown-mailbox', 404)
}

async function readMailbox(request: Request, env: Env, handle: string): Promise<Response> {
  const auth = await authenticate(request, env, await request.text())
  if (!auth.ok) return auth.response
  if (auth.signer !== handle) return failure('forbidden', 403)

  const mailbox = mailboxFor(env, handle)
  const identity = await mailbox.getIdentity()
  if (!identity) return failure('unknown-mailbox', 404)
  return json({ identity, pending: await mailbox.pendingCount() })
}

async function rejectUnlessOwner(request: Request, env: Env, handle: string): Promise<Response | null> {
  const auth = await authenticate(request, env, await request.text())
  if (!auth.ok) return auth.response
  return auth.signer === handle ? null : failure('forbidden', 403)
}

async function createPairingCode(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  return json(await mailboxFor(env, handle).createPairingCode(), 201)
}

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

async function redeemPairingCode(request: Request, env: Env, handle: string): Promise<Response> {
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

async function listPeers(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  return json({ peers: await mailboxFor(env, handle).listPeers() })
}

async function addPeer(request: Request, env: Env, handle: string, peerHandle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  if (!HANDLE_PATTERN.test(peerHandle)) return failure('unknown-mailbox', 404)

  const peer = await mailboxFor(env, peerHandle).getIdentity()
  if (!peer) return failure('unknown-mailbox', 404)
  await mailboxFor(env, handle).addPeer(peer)
  return noContent()
}

async function removePeer(request: Request, env: Env, handle: string, peerHandle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  await mailboxFor(env, handle).removePeer(peerHandle)
  return noContent()
}

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url)

  if (pathname === MAILBOX_COLLECTION) {
    return request.method === 'POST' ? registerMailbox(request, env) : failure('method-not-allowed', 405)
  }

  const match = MAILBOX_ROUTE.exec(pathname)
  if (!match) return failure('not-found', 404)
  const handle = match[1]!
  const subpath = match[2]
  const { method } = request

  if (subpath === undefined) {
    if (method === 'DELETE') return deleteMailbox(request, env, handle)
    if (method === 'GET') return readMailbox(request, env, handle)
    return failure('method-not-allowed', 405)
  }
  if (subpath === 'pairing') return method === 'POST' ? createPairingCode(request, env, handle) : failure('method-not-allowed', 405)
  if (subpath === 'pairing/redeem') return method === 'POST' ? redeemPairingCode(request, env, handle) : failure('method-not-allowed', 405)
  if (subpath === 'peers') return method === 'GET' ? listPeers(request, env, handle) : failure('method-not-allowed', 405)

  const peerHandle = PEER_ITEM.exec(subpath)?.[1]
  if (!peerHandle) return failure('not-found', 404)
  if (method === 'PUT') return addPeer(request, env, handle, peerHandle)
  if (method === 'DELETE') return removePeer(request, env, handle, peerHandle)
  return failure('method-not-allowed', 405)
}

async function fetch(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env)
  } catch (error) {
    console.error(JSON.stringify({ event: 'relay.unhandled-error', message: error instanceof Error ? error.message : String(error) }))
    return failure('internal', 500)
  }
}

export default {
  fetch,
} satisfies ExportedHandler<Env>
