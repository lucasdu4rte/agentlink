import type { Deps } from '../deps'
import { CliError } from '../errors'
import { handleEnvelope, isUnverifiedDrop, openMessaging, withCurrentConfig, type Messaging } from '../inbound'
import type { Envelope } from '@agentlink/protocol'
import { parseCommand, requirePositionals } from './args'
import { formatView, toView } from './messages-view'

const USAGE = 'Uso: agentlink inbox [--json]'

async function handleWithRetry(messaging: Messaging, envelope: Envelope): Promise<void> {
  const first = await handleEnvelope(withCurrentConfig(messaging), envelope, { lastAttempt: false })
  if (isUnverifiedDrop(first)) await handleEnvelope(withCurrentConfig(messaging), envelope)
}

async function receive(messaging: Messaging, envelope: Envelope): Promise<boolean> {
  try {
    await handleWithRetry(messaging, envelope)
    await messaging.session.client.ack(envelope.id)
    return true
  } catch (error) {
    messaging.deps.stderr(`Falha ao processar a mensagem: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

export async function inbox(args: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseCommand(args, { json: { type: 'boolean' } }, USAGE)
  requirePositionals(positionals, 0, USAGE)
  const messaging = await openMessaging(deps)

  let failures = 0
  for (const envelope of await messaging.session.client.fetchPending()) {
    if (!(await receive(messaging, envelope))) failures += 1
  }

  const views = messaging.store.list({ direction: 'in', state: 'pending' }).map(toView)
  if (values.json) deps.stdout(JSON.stringify(views, null, 2))
  else if (views.length === 0) deps.stdout('Nenhuma mensagem pendente.')
  else for (const view of views) deps.stdout(formatView(view))

  if (failures > 0) throw new CliError(`${failures} mensagem(ns) não puderam ser processadas e voltam na próxima conexão.`)
}
