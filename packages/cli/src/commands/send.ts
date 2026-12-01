import { parsePrUrl, SUMMARY_MAX_LENGTH, type Payload, type ReviewStatus } from '@agentlink/protocol'
import type { Deps } from '../deps'
import { UsageError } from '../errors'
import { openMessaging, sanitizeText, sendPayload } from '../inbound'
import { parseCommand, requirePositionals } from './args'

const USAGE = `Uso: agentlink send <par> review-request --pr <url> [--pr <url>...]
     agentlink send <par> review-result --pr <url> --status <approved|commented|failed> --summary <texto>`
const STATUSES: readonly string[] = ['approved', 'commented', 'failed']

function canonicalUrls(urls: string[]): string[] {
  if (urls.length === 0) throw new UsageError(`Informe ao menos um --pr.\n${USAGE}`)
  return urls.map((url) => {
    const parsed = parsePrUrl(url)
    if (parsed === null) throw new UsageError(`URL de PR inválida: ${url}\n${USAGE}`)
    return parsed.canonicalUrl
  })
}

function buildPayloads(type: string, values: { pr: string[]; status?: string; summary?: string }): Payload[] {
  const urls = canonicalUrls(values.pr)
  if (type === 'review-request') {
    if (values.status !== undefined || values.summary !== undefined) throw new UsageError(`review-request não aceita --status nem --summary.\n${USAGE}`)
    return urls.map((prUrl) => ({ v: 1, type: 'review-request', body: { prUrl } }))
  }
  if (type !== 'review-result') throw new UsageError(`Tipo de mensagem desconhecido: ${type}\n${USAGE}`)
  const [prUrl, ...extra] = urls
  if (prUrl === undefined || extra.length > 0) throw new UsageError(`review-result aceita exatamente um --pr.\n${USAGE}`)
  const { status, summary } = values
  if (status === undefined || !STATUSES.includes(status)) throw new UsageError(`--status deve ser approved, commented ou failed.\n${USAGE}`)
  if (summary === undefined) throw new UsageError(`review-result exige --summary.\n${USAGE}`)
  const body = { prUrl, status: status as ReviewStatus, summary: sanitizeText(summary).slice(0, SUMMARY_MAX_LENGTH) }
  return [{ v: 1, type: 'review-result', body }]
}

export async function send(args: string[], deps: Deps): Promise<void> {
  const { positionals, values } = parseCommand(
    args,
    { pr: { type: 'string', multiple: true }, status: { type: 'string' }, summary: { type: 'string' } },
    USAGE,
  )
  const [peer, type] = requirePositionals(positionals, 2, USAGE) as [string, string]
  const payloads = buildPayloads(type, { pr: values.pr ?? [], status: values.status, summary: values.summary })
  const messaging = await openMessaging(deps)
  for (const payload of payloads) {
    const id = await sendPayload(messaging, peer, payload)
    deps.stdout(`Enviado ${id} para ${peer}: ${payload.body.prUrl}`)
  }
}
