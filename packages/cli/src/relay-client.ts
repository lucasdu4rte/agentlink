import { isEnvelope, signRequest, toPublicIdentity, type DeviceKeys, type Envelope, type PublicIdentity } from '@agentlink/protocol'
import {
  startConnection,
  type ConnectionHandlers,
  type RelayConnection,
  type RelaySocket,
  type Timers,
} from './relay-connection'

export {
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  RECONNECT_DELAYS_MS,
  type ConnectionHandlers,
  type ConnectionState,
  type Delivery,
  type RelayConnection,
  type RelaySocket,
  type Timers,
} from './relay-connection'

export const INVITE_HEADER = 'x-agentlink-invite'
export const REQUEST_TIMEOUT_MS = 10_000

export type SocketFactory = (url: string, headers: Record<string, string>) => RelaySocket

export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`relay responded ${status} ${code}`)
    this.name = 'RelayError'
  }
}

export interface RelayClientOptions {
  relayUrl: string
  handle: string
  keys: DeviceKeys
  fetch?: typeof fetch
  now?: () => Date
  createSocket?: SocketFactory
  timers?: Timers
  requestTimeoutMs?: number
}

export interface MailboxStatus {
  identity: PublicIdentity
  pending: number
}

interface RequestOptions {
  body?: string
  headers?: Record<string, string>
  signed?: boolean
}

const openWebSocket: SocketFactory = (url, headers) => new WebSocket(url, { headers }) as unknown as RelaySocket

const systemTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

function isPublicIdentity(value: unknown): value is PublicIdentity {
  if (typeof value !== 'object' || value === null) return false
  const { handle, signPublic, boxPublic } = value as Record<string, unknown>
  return typeof handle === 'string' && typeof signPublic === 'string' && typeof boxPublic === 'string'
}

function invalidResponse(): RelayError {
  return new RelayError(200, 'invalid-response')
}

export class RelayClient {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly createSocket: SocketFactory
  private readonly timers: Timers
  private readonly requestTimeoutMs: number

  constructor(private readonly options: RelayClientOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.createSocket = options.createSocket ?? openWebSocket
    this.timers = options.timers ?? systemTimers
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  }

  async register(inviteSecret: string): Promise<void> {
    const identity = toPublicIdentity(this.options.handle, this.options.keys)
    await this.request('POST', '/v1/mailboxes', {
      body: JSON.stringify(identity),
      headers: { [INVITE_HEADER]: inviteSecret },
      signed: false,
    })
  }

  async mailboxStatus(): Promise<MailboxStatus> {
    const body = (await this.json('GET', this.ownPath(''))) as { identity?: unknown; pending?: unknown }
    if (!isPublicIdentity(body.identity) || typeof body.pending !== 'number') throw invalidResponse()
    return { identity: body.identity, pending: body.pending }
  }

  async createPairing(): Promise<{ code: string; expiresAt: string }> {
    const body = (await this.json('POST', this.ownPath('/pairing'))) as { code?: unknown; expiresAt?: unknown }
    if (typeof body.code !== 'string' || typeof body.expiresAt !== 'number') throw invalidResponse()
    return { code: body.code, expiresAt: new Date(body.expiresAt).toISOString() }
  }

  async redeemPairing(ownerHandle: string, code: string): Promise<PublicIdentity> {
    const path = `${mailboxPath(ownerHandle)}/pairing/redeem`
    const body = (await this.json('POST', path, JSON.stringify({ code }))) as { identity?: unknown }
    if (!isPublicIdentity(body.identity)) throw invalidResponse()
    return body.identity
  }

  async putPeer(peerHandle: string): Promise<void> {
    await this.request('PUT', this.ownPath(`/peers/${encodeURIComponent(peerHandle)}`))
  }

  async listPeers(): Promise<PublicIdentity[]> {
    const body = (await this.json('GET', this.ownPath('/peers'))) as { peers?: unknown }
    if (!Array.isArray(body.peers) || !body.peers.every(isPublicIdentity)) throw invalidResponse()
    return body.peers
  }

  async deletePeer(peerHandle: string): Promise<void> {
    await this.request('DELETE', this.ownPath(`/peers/${encodeURIComponent(peerHandle)}`))
  }

  async send(envelope: Envelope): Promise<void> {
    await this.request('POST', `${mailboxPath(envelope.to)}/messages`, { body: JSON.stringify(envelope) })
  }

  async fetchPending(): Promise<Envelope[]> {
    const body = (await this.json('GET', this.ownPath('/messages'))) as { messages?: unknown }
    if (!Array.isArray(body.messages) || !body.messages.every(isEnvelope)) throw invalidResponse()
    return body.messages
  }

  async ack(id: string): Promise<void> {
    await this.request('POST', this.ownPath(`/messages/${encodeURIComponent(id)}/ack`))
  }

  connect(handlers: ConnectionHandlers): RelayConnection {
    return startConnection({ openSocket: () => this.openSocket(), timers: this.timers, handlers })
  }

  private openSocket(): RelaySocket {
    const url = new URL(this.ownPath('/ws'), this.options.relayUrl)
    const headers = this.signedHeaders('GET', url.pathname, '')
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return this.createSocket(url.toString(), headers)
  }

  private ownPath(suffix: string): string {
    return `${mailboxPath(this.options.handle)}${suffix}`
  }

  private signedHeaders(method: string, path: string, body: string): Record<string, string> {
    return { ...signRequest({ method, path, body, handle: this.options.handle, keys: this.options.keys, now: this.now() }) }
  }

  private async json(method: string, path: string, body = ''): Promise<unknown> {
    const response = await this.request(method, path, { body })
    try {
      return await response.json()
    } catch {
      throw invalidResponse()
    }
  }

  private async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const { body = '', headers = {}, signed = true } = options
    const url = new URL(path, this.options.relayUrl)
    const authHeaders: Record<string, string> = signed ? this.signedHeaders(method, url.pathname, body) : {}
    const contentHeaders: Record<string, string> = body === '' ? {} : { 'content-type': 'application/json' }
    let response: Response
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers: { ...contentHeaders, ...headers, ...authHeaders },
        ...(body === '' ? {} : { body }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      })
    } catch {
      throw new RelayError(0, 'unreachable')
    }
    if (response.ok) return response
    throw new RelayError(response.status, await errorCode(response))
  }
}

function mailboxPath(handle: string): string {
  return `/v1/mailboxes/${encodeURIComponent(handle)}`
}

async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown } | null
    return typeof body?.error === 'string' ? body.error : 'unexpected'
  } catch {
    return 'unexpected'
  }
}
