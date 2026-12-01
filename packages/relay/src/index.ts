import { HANDLE_PATTERN } from '@agentlink/protocol'
import { ADMIN_HEADER, authenticate, failure, INVITE_HEADER, json, mailboxFor, noContent, parseIdentity, secretMatches } from './http'

export { Mailbox } from './mailbox'

const MAILBOX_COLLECTION = '/v1/mailboxes'
const MAILBOX_ITEM = /^\/v1\/mailboxes\/([^/]+)$/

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

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url)

  if (pathname === MAILBOX_COLLECTION) {
    return request.method === 'POST' ? registerMailbox(request, env) : failure('method-not-allowed', 405)
  }

  const handle = MAILBOX_ITEM.exec(pathname)?.[1]
  if (!handle) return failure('not-found', 404)
  if (request.method === 'DELETE') return deleteMailbox(request, env, handle)
  if (request.method === 'GET') return readMailbox(request, env, handle)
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
