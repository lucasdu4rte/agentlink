import {
  base64urlDecode,
  HANDLE_PATTERN,
  isEnvelope,
  verifyRequest,
  type Envelope,
  type PublicIdentity,
} from '@agentlink/protocol'
import type { RelaySocket } from '../src/relay-connection'

export const INVITE_SECRET = 'invite-secret'
export const ADMIN_SECRET = 'admin-secret'

const START_TIME = Date.UTC(2026, 10, 30, 12)
const KEY_BYTES = 32
const PAIRING_TTL_MS = 600_000
const PAIRING_ATTEMPTS = 5
const MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PENDING = 500
const MAX_ENVELOPE_BYTES = 16_384
const REPLACED_CLOSE_CODE = 4000
const ABNORMAL_CLOSE_CODE = 1006
const PAIRING_CODE = /^\d{6}$/
const MAILBOX_ROUTE = /^\/v1\/mailboxes\/([^/]+)(?:\/(.+))?$/

interface Pairing {
  code: string
  expiresAt: number
  attemptsLeft: number
}

interface Queued {
  envelope: Envelope
  sender: string
  receivedAt: number
}

interface Mailbox {
  identity: PublicIdentity
  peers: Map<string, PublicIdentity>
  messages: Queued[]
  pairing: Pairing | null
}

export interface FakeRelay {
  fetch: typeof fetch
  openSocket(url: string, headers: Record<string, string>): RelaySocket
  now(): Date
  advance(ms: number): void
  dropPongs(drop?: boolean): void
  dropSockets(handle: string): void
  openSocketCount(handle: string): number
  queued(handle: string): Envelope[]
}

type Listener = (event: never) => void

class FakeSocket implements RelaySocket {
  private readonly listeners = new Map<string, Listener[]>()
  private closed = false

  constructor(private readonly onClientSend: (socket: FakeSocket, data: string) => void) {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  send(data: string): void {
    if (this.closed) return
    this.onClientSend(this, data)
  }

  close(code = 1000, reason = ''): void {
    this.shutDown(code, reason)
  }

  pushFromServer(data: string): void {
    this.emit('message', { data })
  }

  announceOpen(): void {
    this.emit('open', {})
  }

  shutDown(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    this.emit('close', { code, reason })
  }

  isOpen(): boolean {
    return !this.closed
  }

  private emit(type: string, event: unknown): void {
    queueMicrotask(() => {
      for (const listener of this.listeners.get(type) ?? []) (listener as (event: unknown) => void)(event)
    })
  }
}

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

function failure(error: string, status: number): Response {
  return reply({ error }, status)
}

function empty(status: number): Response {
  return new Response(null, { status })
}

function hasKeyOfLength(value: unknown): boolean {
  return typeof value === 'string' && base64urlDecode(value)?.length === KEY_BYTES
}

type ParsedIdentity = { identity: PublicIdentity } | { error: 'invalid-handle' | 'invalid-body' }

function parseIdentity(text: string): ParsedIdentity {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(text) as Record<string, unknown>
  } catch {
    return { error: 'invalid-body' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'invalid-body' }
  const { handle, signPublic, boxPublic } = value
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) return { error: 'invalid-handle' }
  if (!hasKeyOfLength(signPublic) || !hasKeyOfLength(boxPublic)) return { error: 'invalid-body' }
  return { identity: { handle, signPublic: signPublic as string, boxPublic: boxPublic as string } }
}

function randomPairingCode(): string {
  return String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, '0')
}

function parseCode(text: string): string | null {
  try {
    const code = (JSON.parse(text) as { code?: unknown } | null)?.code
    return typeof code === 'string' && PAIRING_CODE.test(code) ? code : null
  } catch {
    return null
  }
}

export function createFakeRelay(): FakeRelay {
  const mailboxes = new Map<string, Mailbox>()
  const sockets = new Map<string, FakeSocket[]>()
  let clock = START_TIME
  let pongsDropped = false

  const now = () => new Date(clock)

  type Authentication = { signer: string } | { rejection: Response }

  function authenticate(method: string, path: string, headers: Headers, body: string): Authentication {
    const handle = headers.get('x-agentlink-handle')
    const timestamp = headers.get('x-agentlink-timestamp')
    const signature = headers.get('x-agentlink-signature')
    const rejected = { rejection: failure('bad-signature', 401) }
    if (!handle || !timestamp || !signature || !HANDLE_PATTERN.test(handle)) return rejected
    const mailbox = mailboxes.get(handle)
    if (!mailbox) return rejected
    const verdict = verifyRequest({ method, path, body, timestamp, signature, signPublic: mailbox.identity.signPublic, now: now() })
    return verdict.ok ? { signer: handle } : { rejection: failure(verdict.reason, 401) }
  }

  function authenticateOwner(method: string, path: string, headers: Headers, body: string, handle: string): Response | null {
    const auth = authenticate(method, path, headers, body)
    if ('rejection' in auth) return auth.rejection
    return auth.signer === handle ? null : failure('forbidden', 403)
  }

  function liveMessages(mailbox: Mailbox): Queued[] {
    return mailbox.messages.filter((queued) => queued.receivedAt > clock - MESSAGE_TTL_MS)
  }

  function pushToSockets(handle: string, envelope: Envelope): void {
    for (const socket of sockets.get(handle) ?? []) socket.pushFromServer(JSON.stringify({ type: 'message', envelope }))
  }

  function handleClientFrame(handle: string, socket: FakeSocket, data: string): void {
    if (data === 'ping') {
      if (!pongsDropped) socket.pushFromServer('pong')
      return
    }
    const frame = JSON.parse(data) as { type?: unknown; id?: unknown }
    const mailbox = mailboxes.get(handle)
    if (frame.type !== 'ack' || typeof frame.id !== 'string' || !mailbox) return
    mailbox.messages = mailbox.messages.filter((queued) => queued.envelope.id !== frame.id)
  }

  function register(request: Request, body: string): Response {
    if (request.headers.get('x-agentlink-invite') !== INVITE_SECRET) return failure('invalid-invite', 401)
    const parsed = parseIdentity(body)
    if ('error' in parsed) return failure(parsed.error, 400)
    const { identity } = parsed
    if (mailboxes.has(identity.handle)) return failure('handle-taken', 409)
    mailboxes.set(identity.handle, { identity, peers: new Map(), messages: [], pairing: null })
    return reply({ handle: identity.handle }, 201)
  }

  function deleteMailbox(request: Request, handle: string): Response {
    if (request.headers.get('x-agentlink-admin') !== ADMIN_SECRET) return failure('invalid-admin', 401)
    if (!mailboxes.delete(handle)) return failure('unknown-mailbox', 404)
    return empty(204)
  }

  function createPairing(mailbox: Mailbox): Response {
    const pairing = { code: randomPairingCode(), expiresAt: clock + PAIRING_TTL_MS, attemptsLeft: PAIRING_ATTEMPTS }
    mailbox.pairing = pairing
    return reply({ code: pairing.code, expiresAt: pairing.expiresAt }, 201)
  }

  function redeemPairing(owner: Mailbox, joiner: Mailbox, code: string): Response {
    const { pairing } = owner
    if (!pairing) return failure('code-expired', 410)
    if (clock > pairing.expiresAt) {
      owner.pairing = null
      return failure('code-expired', 410)
    }
    if (code !== pairing.code) {
      pairing.attemptsLeft -= 1
      if (pairing.attemptsLeft <= 0) owner.pairing = null
      return failure('wrong-code', 403)
    }
    owner.pairing = null
    owner.peers.set(joiner.identity.handle, joiner.identity)
    return reply({ identity: owner.identity })
  }

  function enqueue(handle: string, signer: string, bytes: number, body: string): Response {
    if (!HANDLE_PATTERN.test(handle)) return failure('unknown-mailbox', 404)
    if (bytes > MAX_ENVELOPE_BYTES) return failure('too-large', 413)
    let envelope: unknown
    try {
      envelope = JSON.parse(body)
    } catch {
      envelope = null
    }
    if (!isEnvelope(envelope) || envelope.from !== signer || envelope.to !== handle) return failure('invalid-envelope', 400)
    const mailbox = mailboxes.get(handle)
    if (!mailbox || !mailbox.peers.has(signer)) return failure('not-paired', 403)
    const existing = mailbox.messages.find((queued) => queued.envelope.id === envelope.id)
    if (existing) return existing.sender === signer ? empty(202) : failure('id-conflict', 409)
    if (liveMessages(mailbox).length >= MAX_PENDING) return failure('mailbox-full', 429)
    mailbox.messages.push({ envelope, sender: signer, receivedAt: clock })
    pushToSockets(handle, envelope)
    return empty(202)
  }

  function route(request: Request, bytes: number, body: string): Response {
    const { pathname } = new URL(request.url)
    const { method } = request
    if (pathname === '/v1/mailboxes') return method === 'POST' ? register(request, body) : failure('method-not-allowed', 405)
    const match = MAILBOX_ROUTE.exec(pathname)
    if (!match) return failure('not-found', 404)
    const handle = decodeURIComponent(match[1]!)
    const subpath = match[2]
    const ownerOnly = () => authenticateOwner(method, pathname, request.headers, body, handle)
    const mailbox = mailboxes.get(handle)

    if (subpath === undefined && method === 'DELETE') return deleteMailbox(request, handle)
    if (subpath === undefined && method === 'GET') {
      const rejection = ownerOnly()
      if (rejection) return rejection
      return mailbox ? reply({ identity: mailbox.identity, pending: liveMessages(mailbox).length }) : failure('unknown-mailbox', 404)
    }
    if (subpath === 'pairing' && method === 'POST') return ownerOnly() ?? createPairing(mailbox!)
    if (subpath === 'pairing/redeem' && method === 'POST') {
      const auth = authenticate(method, pathname, request.headers, body)
      if ('rejection' in auth) return auth.rejection
      if (auth.signer === handle) return failure('invalid-request', 400)
      const code = parseCode(body)
      if (code === null) return failure('invalid-body', 400)
      const joiner = mailboxes.get(auth.signer)
      if (!mailbox || !joiner) return failure('unknown-mailbox', 404)
      return redeemPairing(mailbox, joiner, code)
    }
    if (subpath === 'peers' && method === 'GET') return ownerOnly() ?? reply({ peers: [...mailbox!.peers.values()] })
    const peer = /^peers\/([^/]+)$/.exec(subpath ?? '')?.[1]
    if (peer !== undefined && (method === 'PUT' || method === 'DELETE')) {
      const rejection = ownerOnly()
      if (rejection) return rejection
      const peerHandle = decodeURIComponent(peer)
      if (method === 'DELETE') {
        mailbox!.peers.delete(peerHandle)
        return empty(204)
      }
      if (peerHandle === handle) return failure('invalid-request', 400)
      const identity = mailboxes.get(peerHandle)?.identity
      if (!identity) return failure('unknown-mailbox', 404)
      mailbox!.peers.set(peerHandle, identity)
      return empty(204)
    }
    if (subpath === 'messages' && method === 'POST') {
      const auth = authenticate(method, pathname, request.headers, body)
      return 'rejection' in auth ? auth.rejection : enqueue(handle, auth.signer, bytes, body)
    }
    if (subpath === 'messages' && method === 'GET') {
      return ownerOnly() ?? reply({ messages: liveMessages(mailbox!).map((queued) => queued.envelope) })
    }
    const acked = /^messages\/([^/]+)\/ack$/.exec(subpath ?? '')?.[1]
    if (acked !== undefined && method === 'POST') {
      const rejection = ownerOnly()
      if (rejection) return rejection
      const id = decodeURIComponent(acked)
      mailbox!.messages = mailbox!.messages.filter((queued) => queued.envelope.id !== id)
      return empty(204)
    }
    if (subpath === 'ws' && method === 'GET') return ownerOnly() ?? failure('upgrade-required', 426)
    return failure('not-found', 404)
  }

  const fakeFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(String(input), init)
    const bytes = await request.arrayBuffer()
    return route(request, bytes.byteLength, new TextDecoder().decode(bytes))
  }

  function openSocket(url: string, headers: Record<string, string>): RelaySocket {
    const { pathname } = new URL(url)
    const handle = MAILBOX_ROUTE.exec(pathname)?.[1] ?? ''
    const socket = new FakeSocket((self, data) => handleClientFrame(handle, self, data))
    const auth = authenticate('GET', pathname, new Headers(headers), '')
    const mailbox = mailboxes.get(handle)
    if (!('signer' in auth) || auth.signer !== handle || !mailbox) {
      queueMicrotask(() => socket.shutDown(ABNORMAL_CLOSE_CODE, ''))
      return socket
    }
    for (const previous of sockets.get(handle) ?? []) previous.shutDown(REPLACED_CLOSE_CODE, 'replaced')
    sockets.set(handle, [socket])
    socket.announceOpen()
    for (const queued of liveMessages(mailbox)) socket.pushFromServer(JSON.stringify({ type: 'message', envelope: queued.envelope }))
    return socket
  }

  return {
    fetch: fakeFetch as typeof fetch,
    openSocket,
    now,
    advance: (ms) => {
      clock += ms
    },
    dropPongs: (drop = true) => {
      pongsDropped = drop
    },
    dropSockets: (handle) => {
      for (const socket of sockets.get(handle) ?? []) socket.shutDown(ABNORMAL_CLOSE_CODE, '')
      sockets.delete(handle)
    },
    openSocketCount: (handle) => (sockets.get(handle) ?? []).filter((socket) => socket.isOpen()).length,
    queued: (handle) => {
      const mailbox = mailboxes.get(handle)
      return mailbox ? liveMessages(mailbox).map((queued) => queued.envelope) : []
    },
  }
}
