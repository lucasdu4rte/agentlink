import { DurableObject } from 'cloudflare:workers'
import type { Envelope, PublicIdentity } from '@agentlink/protocol'

interface IdentityRow extends Record<string, SqlStorageValue> {
  handle: string
  sign_public: string
  box_public: string
}

export const PAIRING_CODE_TTL_MS = 600_000
export const PAIRING_ATTEMPTS = 5
export const MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_PENDING = 500
const REPLACED_CLOSE_CODE = 4000
const REPLACED_CLOSE_REASON = 'replaced'
const NORMAL_CLOSE_CODE = 1000
const APPLICATION_CLOSE_CODES = { min: 3000, max: 4999 }
const PAIRING_CODE_DIGITS = 6
const PAIRING_CODE_SPACE = 10 ** PAIRING_CODE_DIGITS
const UINT32_RANGE = 2 ** 32
const UNBIASED_LIMIT = UINT32_RANGE - (UINT32_RANGE % PAIRING_CODE_SPACE)

export type EnqueueResult = 'queued' | 'not-paired' | 'full' | 'id-conflict'

export type RedeemResult = { ok: true; identity: PublicIdentity } | { ok: false; reason: 'wrong-code' | 'code-expired' }

interface PairingRow extends Record<string, SqlStorageValue> {
  code: string
  expires_at: number
  attempts_left: number
}

interface MessageRow extends Record<string, SqlStorageValue> {
  envelope: string
}

interface QueuedSenderRow extends Record<string, SqlStorageValue> {
  sender: string
}

interface PeerRow extends Record<string, SqlStorageValue> {
  handle: string
  sign_public: string
  box_public: string
}

function randomPairingCode(): string {
  const sample = new Uint32Array(1)
  do {
    crypto.getRandomValues(sample)
  } while (sample[0]! >= UNBIASED_LIMIT)
  return String(sample[0]! % PAIRING_CODE_SPACE).padStart(PAIRING_CODE_DIGITS, '0')
}

function codesMatch(provided: string, expected: string): boolean {
  const encoder = new TextEncoder()
  const [providedBytes, expectedBytes] = [encoder.encode(provided), encoder.encode(expected)]
  return providedBytes.length === expectedBytes.length && crypto.subtle.timingSafeEqual(providedBytes, expectedBytes)
}

function sendMessageFrame(socket: WebSocket, envelope: Envelope): void {
  socket.send(JSON.stringify({ type: 'message', envelope }))
}

function closeCodeToEcho(code: number): number {
  const isApplicationCode = code >= APPLICATION_CLOSE_CODES.min && code <= APPLICATION_CLOSE_CODES.max
  return code === NORMAL_CLOSE_CODE || isApplicationCode ? code : NORMAL_CLOSE_CODE
}

// The queue is the source of truth: a socket that is already closing is redelivered to on the next connect.
function skippingDeadSocket(action: () => void): void {
  try {
    action()
  } catch {}
}

function ackedId(frame: string): string | null {
  try {
    const parsed = JSON.parse(frame) as { type?: unknown; id?: unknown } | null
    return parsed?.type === 'ack' && typeof parsed.id === 'string' ? parsed.id : null
  } catch {
    return null
  }
}

export class Mailbox extends DurableObject<Env> {
  private messagesTableReady = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  override async fetch(_request: Request): Promise<Response> {
    for (const previous of this.ctx.getWebSockets()) skippingDeadSocket(() => previous.close(REPLACED_CLOSE_CODE, REPLACED_CLOSE_REASON))
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    for (const envelope of this.listMessages()) sendMessageFrame(server, envelope)
    return new Response(null, { status: 101, webSocket: client })
  }

  override webSocketMessage(_socket: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== 'string') return
    const id = ackedId(message)
    if (id !== null) this.ackMessage(id)
  }

  override webSocketClose(socket: WebSocket, code: number): void {
    socket.close(closeCodeToEcho(code))
  }

  register(identity: PublicIdentity): 'created' | 'taken' {
    if (this.getIdentity()) return 'taken'
    this.createSchema()
    this.ctx.storage.sql.exec(
      'INSERT INTO identity (id, handle, sign_public, box_public) VALUES (1, ?, ?, ?)',
      identity.handle,
      identity.signPublic,
      identity.boxPublic,
    )
    return 'created'
  }

  getIdentity(): PublicIdentity | null {
    if (!this.hasSchema()) return null
    const row = this.ctx.storage.sql.exec<IdentityRow>('SELECT handle, sign_public, box_public FROM identity WHERE id = 1').toArray()[0]
    if (!row) return null
    return { handle: row.handle, signPublic: row.sign_public, boxPublic: row.box_public }
  }

  createPairingCode(): { code: string; expiresAt: number } {
    const code = randomPairingCode()
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO pairing (id, code, expires_at, attempts_left) VALUES (1, ?, ?, ?)',
      code,
      expiresAt,
      PAIRING_ATTEMPTS,
    )
    return { code, expiresAt }
  }

  redeemPairingCode(code: string, joiner: PublicIdentity): RedeemResult {
    const identity = this.getIdentity()
    const pairing = this.ctx.storage.sql.exec<PairingRow>('SELECT code, expires_at, attempts_left FROM pairing WHERE id = 1').toArray()[0]
    if (!identity || !pairing) return { ok: false, reason: 'code-expired' }
    if (Date.now() > pairing.expires_at) {
      this.clearPairingCode()
      return { ok: false, reason: 'code-expired' }
    }
    if (!codesMatch(code, pairing.code)) {
      this.recordFailedAttempt(pairing.attempts_left)
      return { ok: false, reason: 'wrong-code' }
    }
    this.clearPairingCode()
    this.addPeer(joiner)
    return { ok: true, identity }
  }

  listPeers(): PublicIdentity[] {
    const rows = this.ctx.storage.sql.exec<PeerRow>('SELECT handle, sign_public, box_public FROM peers ORDER BY handle').toArray()
    return rows.map((row) => ({ handle: row.handle, signPublic: row.sign_public, boxPublic: row.box_public }))
  }

  addPeer(peer: PublicIdentity): void {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO peers (handle, sign_public, box_public) VALUES (?, ?, ?)',
      peer.handle,
      peer.signPublic,
      peer.boxPublic,
    )
  }

  removePeer(handle: string): void {
    this.ctx.storage.sql.exec('DELETE FROM peers WHERE handle = ?', handle)
  }

  async enqueue(envelope: Envelope, sender: string): Promise<EnqueueResult> {
    if (!this.getIdentity() || !this.isPeer(sender)) return 'not-paired'
    this.ensureMessagesTable()
    const { sql } = this.ctx.storage
    const existing = sql.exec<QueuedSenderRow>('SELECT sender FROM messages WHERE id = ?', envelope.id).toArray()[0]
    if (existing) return existing.sender === sender ? 'queued' : 'id-conflict'
    if (this.pendingCount() >= MAX_PENDING) return 'full'
    sql.exec('INSERT INTO messages (id, sender, envelope, received_at) VALUES (?, ?, ?, ?)', envelope.id, sender, JSON.stringify(envelope), Date.now())
    await this.scheduleExpiry()
    for (const socket of this.ctx.getWebSockets()) skippingDeadSocket(() => sendMessageFrame(socket, envelope))
    return 'queued'
  }

  listMessages(): Envelope[] {
    if (!this.getIdentity()) return []
    this.ensureMessagesTable()
    const rows = this.ctx.storage.sql.exec<MessageRow>('SELECT envelope FROM messages WHERE received_at > ? ORDER BY rowid', Date.now() - MESSAGE_TTL_MS).toArray()
    return rows.map((row) => JSON.parse(row.envelope) as Envelope)
  }

  ackMessage(id: string): void {
    if (!this.getIdentity()) return
    this.ensureMessagesTable()
    this.ctx.storage.sql.exec('DELETE FROM messages WHERE id = ?', id)
  }

  pendingCount(): number {
    if (!this.getIdentity()) return 0
    this.ensureMessagesTable()
    const [row] = this.ctx.storage.sql.exec<{ total: number }>('SELECT COUNT(*) AS total FROM messages WHERE received_at > ?', Date.now() - MESSAGE_TTL_MS).toArray()
    return row?.total ?? 0
  }

  override async alarm(): Promise<void> {
    if (!this.getIdentity()) return
    this.ensureMessagesTable()
    this.ctx.storage.sql.exec('DELETE FROM messages WHERE received_at <= ?', Date.now() - MESSAGE_TTL_MS)
    await this.scheduleExpiry()
  }

  async destroy(): Promise<boolean> {
    const existed = this.getIdentity() !== null
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.messagesTableReady = false
    return existed
  }

  private isPeer(handle: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM peers WHERE handle = ?', handle).toArray().length > 0
  }

  private async scheduleExpiry(): Promise<void> {
    const [row] = this.ctx.storage.sql.exec<{ oldest: number | null }>('SELECT MIN(received_at) AS oldest FROM messages').toArray()
    const oldest = row?.oldest ?? null
    if (oldest === null) return this.ctx.storage.deleteAlarm()
    await this.ctx.storage.setAlarm(oldest + MESSAGE_TTL_MS)
  }

  private recordFailedAttempt(attemptsLeft: number): void {
    if (attemptsLeft <= 1) return this.clearPairingCode()
    this.ctx.storage.sql.exec('UPDATE pairing SET attempts_left = ? WHERE id = 1', attemptsLeft - 1)
  }

  private clearPairingCode(): void {
    this.ctx.storage.sql.exec('DELETE FROM pairing WHERE id = 1')
  }

  private hasSchema(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'identity'").toArray().length > 0
  }

  private createSchema(): void {
    const { sql } = this.ctx.storage
    sql.exec(
      'CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK (id = 1), handle TEXT NOT NULL, sign_public TEXT NOT NULL, box_public TEXT NOT NULL)',
    )
    sql.exec(
      'CREATE TABLE IF NOT EXISTS pairing (id INTEGER PRIMARY KEY CHECK (id = 1), code TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts_left INTEGER NOT NULL)',
    )
    sql.exec('CREATE TABLE IF NOT EXISTS peers (handle TEXT PRIMARY KEY, sign_public TEXT NOT NULL, box_public TEXT NOT NULL)')
    this.ensureMessagesTable()
  }

  private ensureMessagesTable(): void {
    if (this.messagesTableReady) return
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL)',
    )
    this.messagesTableReady = true
  }
}
