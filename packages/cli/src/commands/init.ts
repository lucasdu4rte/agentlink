import { defaultConfig } from '../config'
import { generateDeviceKeys, HANDLE_PATTERN } from '@agentlink/protocol'
import type { Deps } from '../deps'
import { CliError, UsageError } from '../errors'
import { RelayError } from '../relay-client'
import { loadOrCreateStorageKey } from '../secrets'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink init <apelido> --relay <url>'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function normalizeRelayUrl(value: string | undefined): string {
  if (value === undefined) throw new UsageError(`Falta a opção --relay.\n${USAGE}`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new UsageError(`URL do relay inválida: ${value}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UsageError(`URL do relay inválida: ${value}`)
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new UsageError(`O relay deve usar https (http só é aceito em localhost): ${value}`)
  }
  return url.origin
}

async function readInviteSecret(deps: Deps): Promise<string> {
  const secret = (deps.env.AGENTLINK_INVITE ?? (await deps.prompt('Segredo de convite: ', { secret: true }))).trim()
  if (secret === '') throw new CliError('O segredo de convite não pode ser vazio.')
  return secret
}

export async function init(args: string[], deps: Deps): Promise<void> {
  const { values, positionals } = parseCommand(args, { relay: { type: 'string' } }, USAGE)
  const [handle] = requirePositionals(positionals, 1, USAGE) as [string]
  if (!HANDLE_PATTERN.test(handle)) {
    throw new UsageError('O apelido deve ter de 2 a 32 caracteres: letras minúsculas, números e hífens.')
  }
  const relayUrl = normalizeRelayUrl(values.relay)
  if ((await deps.keys.load()) !== null) {
    throw new CliError('Este dispositivo já tem chaves do agentlink. O init não sobrescreve chaves existentes.')
  }

  const inviteSecret = await readInviteSecret(deps)
  const keys = generateDeviceKeys()
  try {
    await deps.relay(relayUrl, handle, keys).register(inviteSecret)
  } catch (error) {
    if (error instanceof RelayError && error.code === 'handle-taken') {
      throw new CliError(
        `O apelido ${handle} já está em uso no relay. Se ele é seu de uma instalação anterior, peça a um administrador para apagar a caixa de entrada (mailbox) dele e rode o init de novo.`,
      )
    }
    throw error
  }
  await deps.keys.save(keys)
  await loadOrCreateStorageKey(deps.secrets)
  deps.config.save(defaultConfig(handle, relayUrl))
  deps.stdout(`Registrado como ${handle} em ${relayUrl}.`)
  deps.stdout('Próximo passo: `agentlink pair create` ou `agentlink pair join <apelido> <código>`.')
}
