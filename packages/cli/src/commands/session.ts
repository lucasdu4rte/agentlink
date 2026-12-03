import { fingerprint, toPublicIdentity, type DeviceKeys, type PublicIdentity } from '@agentlink/protocol'
import type { Config } from '../config'
import type { Deps } from '../deps'
import { CliError } from '../errors'
import type { RelayClient } from '../relay-client'

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GITHUB_LOGIN_ATTEMPTS = 3

export interface Session {
  config: Config
  keys: DeviceKeys
  self: PublicIdentity
  client: RelayClient
}

export async function openSession(deps: Deps): Promise<Session> {
  const config = deps.config.load()
  const keys = await deps.keys.load()
  if (keys === null) throw new CliError('Este dispositivo ainda não tem chaves. Rode `agentlink init <apelido> --relay <url>` primeiro.')
  return {
    config,
    keys,
    self: toPublicIdentity(config.handle, keys),
    client: deps.relay(config.relayUrl, config.handle, keys),
  }
}

async function askGithubLogin(deps: Deps, peerHandle: string): Promise<string> {
  for (let attempt = 0; attempt < GITHUB_LOGIN_ATTEMPTS; attempt += 1) {
    const answer = (await deps.prompt(`Login do GitHub de ${peerHandle}: `)).trim()
    if (GITHUB_LOGIN.test(answer)) return answer
    deps.stderr('Login do GitHub inválido. Use só letras, números e hífens.')
  }
  throw new CliError(`Login do GitHub de ${peerHandle} não informado. O pareamento já existe no relay, mas não foi gravado aqui. Rode \`agentlink unpair ${peerHandle}\` e refaça o pareamento.`)
}

export interface PairOutput {
  githubLogin?: string
  json: boolean
}

export function validGithubLogin(value: string): boolean {
  return GITHUB_LOGIN.test(value)
}

export async function rememberPeer(deps: Deps, session: Session, peer: PublicIdentity, output: PairOutput = { json: false }): Promise<void> {
  const githubLogin = output.githubLogin ?? (await askGithubLogin(deps, peer.handle))
  const peers = { ...session.config.peers, [peer.handle]: { githubLogin, signPublic: peer.signPublic, boxPublic: peer.boxPublic } }
  deps.config.save({ ...session.config, peers })
  const sharedFingerprint = fingerprint(session.self, peer)
  if (output.json) {
    deps.stdout(JSON.stringify({ event: 'paired', peer: peer.handle, githubLogin, fingerprint: sharedFingerprint }))
    return
  }
  deps.stdout(`Pareado com ${peer.handle} (GitHub: ${githubLogin}).`)
  deps.stdout(`Fingerprint: ${sharedFingerprint}`)
  deps.stdout('Compare os seis grupos com o que aparece para a outra pessoa, por outro canal (voz ou chat).')
  deps.stdout(`Se qualquer grupo for diferente, rode \`agentlink unpair ${peer.handle}\`.`)
}
