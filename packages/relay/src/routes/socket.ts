import { failure, mailboxFor, rejectUnlessOwner } from '../http'

export async function openSocket(request: Request, env: Env, handle: string): Promise<Response> {
  const rejection = await rejectUnlessOwner(request, env, handle)
  if (rejection) return rejection
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return failure('upgrade-required', 426)
  return mailboxFor(env, handle).fetch(request)
}
