import { DurableObject } from 'cloudflare:workers'
import type { PublicIdentity } from '@agentlink/protocol'

interface IdentityRow extends Record<string, SqlStorageValue> {
  handle: string
  sign_public: string
  box_public: string
}

export const PAIRING_CODE_TTL_MS = 600_000
export const PAIRING_ATTEMPTS = 5
const PAIRING_CODE_DIGITS = 6
const PAIRING_CODE_SPACE = 10 ** PAIRING_CODE_DIGITS
const UINT32_RANGE = 2 ** 32
const UNBIASED_LIMIT = UINT32_RANGE - (UINT32_RANGE % PAIRING_CODE_SPACE)

export type RedeemResult = { ok: true; identity: PublicIdentity } | { ok: false; reason: 'wrong-code' | 'code-expired' }

interface PairingRow extends Record<string, SqlStorageValue> {
  code: string
  expires_at: number
  attempts_left: number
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

export class Mailbox extends DurableObject<Env> {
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

  pendingCount(): number {
    return 0
  }

  async destroy(): Promise<boolean> {
    const existed = this.getIdentity() !== null
    await this.ctx.storage.deleteAll()
    return existed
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
  }
}
