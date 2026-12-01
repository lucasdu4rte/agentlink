import { failure } from './http'
import { deleteMailbox, readMailbox, registerMailbox } from './routes/mailboxes'
import { addPeer, createPairingCode, listPeers, redeemPairingCode, removePeer } from './routes/pairing'

export { Mailbox } from './mailbox'

const MAILBOX_COLLECTION = '/v1/mailboxes'
const MAILBOX_ROUTE = /^\/v1\/mailboxes\/([^/]+)(?:\/(.+))?$/
const PEER_ITEM = /^peers\/([^/]+)$/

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

async function handleRequest(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env)
  } catch (error) {
    console.error(JSON.stringify({ event: 'relay.unhandled-error', message: error instanceof Error ? error.message : String(error) }))
    return failure('internal', 500)
  }
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>
