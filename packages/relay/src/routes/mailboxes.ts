import { HANDLE_PATTERN } from '@agentlink/protocol'
import { ADMIN_HEADER, failure, INVITE_HEADER, json, mailboxFor, noContent, parseIdentity, rejectUnlessOwner, secretMatches } from '../http'

export async function registerMailbox(request: Request, env: Env): Promise<Response> {
  if (!(await secretMatches(request.headers.get(INVITE_HEADER), env.INVITE_SECRET))) return failure('invalid-invite', 401)

  const parsed = parseIdentity(await request.text())
  if (!parsed.ok) return failure(parsed.error, 400)

  const outcome = await mailboxFor(env, parsed.identity.handle).register(parsed.identity)
  if (outcome === 'taken') return failure('handle-taken', 409)
  return json({ handle: parsed.identity.handle }, 201)
}

export async function deleteMailbox(request: Request, env: Env, handle: string): Promise<Response> {
  if (!(await secretMatches(request.headers.get(ADMIN_HEADER), env.ADMIN_SECRET))) return failure('invalid-admin', 401)
  if (!HANDLE_PATTERN.test(handle)) return failure('unknown-mailbox', 404)

  const existed = await mailboxFor(env, handle).destroy()
  return existed ? noContent() : failure('unknown-mailbox', 404)
}

export async function readMailbox(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection

  const mailbox = mailboxFor(env, handle)
  const identity = await mailbox.getIdentity()
  if (!identity) return failure('unknown-mailbox', 404)
  return json({ identity, pending: await mailbox.pendingCount() })
}
