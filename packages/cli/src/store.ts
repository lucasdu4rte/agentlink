import { Database } from 'bun:sqlite'
import { dirname } from 'node:path'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { utf8Decode, utf8Encode, type Payload } from '@agentlink/protocol'
import { ensurePrivateDir, ensurePrivateFile } from './private-files'

export type MessageState = 'pending' | 'processing' | 'submitting' | 'done' | 'failed' | 'unsupported'

export interface StoredMessage {
  id: string
  direction: 'in' | 'out'
  peer: string
  payload: Payload | null
  state: MessageState
  attempts: number
  released: boolean
  releasedSha: string | null
  releaseAsked: boolean
  headSha: string | null
  error: string | null
  createdAt: string
  updatedAt: string
}

type NewMessage = Pick<StoredMessage, 'id' | 'direction' | 'peer' | 'payload' | 'state'>
type MessageChanges = Partial<Pick<StoredMessage, 'state' | 'released' | 'releasedSha' | 'releaseAsked' | 'headSha' | 'error'>>
interface ListFilter {
  peer?: string
  since?: Date
  state?: MessageState
  direction?: 'in' | 'out'
}

interface Row {
  id: string
  direction: 'in' | 'out'
  peer: string
  payload: Uint8Array | null
  state: MessageState
  attempts: number
  released: number
  released_sha: string | null
  release_asked: number
  head_sha: string | null
  error: string | null
  created_at: string
  updated_at: string
}

const NONCE_BYTES = 24
const KEY_CHECK_PLAINTEXT = 'agentlink-storage-key-check'
const KEY_CHECK_ID = 'meta:key-check'
const MAX_ATTEMPTS = 2

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    peer TEXT NOT NULL,
    payload BLOB,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    released INTEGER NOT NULL DEFAULT 0,
    released_sha TEXT,
    release_asked INTEGER NOT NULL DEFAULT 0,
    head_sha TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS messages_created_at ON messages (created_at);
`

const ADDED_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: 'released_sha', definition: 'TEXT' },
  { name: 'release_asked', definition: 'INTEGER NOT NULL DEFAULT 0' },
]

export class MessageStore {
  private readonly db: Database

  constructor(
    path: string,
    private readonly storageKey: Uint8Array,
    private readonly now: () => Date = () => new Date(),
  ) {
    ensurePrivateDir(dirname(path))
    ensurePrivateFile(path)
    this.db = new Database(path)
    try {
      this.db.run('PRAGMA busy_timeout = 5000')
      this.db.run('PRAGMA journal_mode = WAL')
      this.db.run(SCHEMA)
      this.addMissingColumns()
      this.verifyStorageKey()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  insert(message: NewMessage): 'inserted' | 'duplicate' {
    const timestamp = this.timestamp()
    const result = this.db
      .query(
        `INSERT INTO messages (id, direction, peer, payload, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        message.id,
        message.direction,
        message.peer,
        message.payload === null ? null : this.encrypt(message.id, JSON.stringify(message.payload)),
        message.state,
        timestamp,
        timestamp,
      )
    return result.changes === 0 ? 'duplicate' : 'inserted'
  }

  get(id: string): StoredMessage | null {
    const row = this.db.query('SELECT * FROM messages WHERE id = ?').get(id) as Row | null
    return row === null ? null : this.toMessage(row)
  }

  list(filter: ListFilter = {}): StoredMessage[] {
    const conditions: string[] = []
    const values: string[] = []
    if (filter.peer !== undefined) {
      conditions.push('peer = ?')
      values.push(filter.peer)
    }
    if (filter.since !== undefined) {
      conditions.push('created_at >= ?')
      values.push(filter.since.toISOString())
    }
    if (filter.state !== undefined) {
      conditions.push('state = ?')
      values.push(filter.state)
    }
    if (filter.direction !== undefined) {
      conditions.push('direction = ?')
      values.push(filter.direction)
    }
    const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`
    const rows = this.db
      .query(`SELECT * FROM messages ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...values) as Row[]
    return rows.map((row) => this.toMessage(row))
  }

  update(id: string, changes: MessageChanges): void {
    const assignments: string[] = []
    const values: (string | number | null)[] = []
    if (changes.state !== undefined) {
      assignments.push('state = ?')
      values.push(changes.state)
    }
    if (changes.released !== undefined) {
      assignments.push('released = ?')
      values.push(changes.released ? 1 : 0)
    }
    if (changes.releasedSha !== undefined) {
      assignments.push('released_sha = ?')
      values.push(changes.releasedSha)
    }
    if (changes.releaseAsked !== undefined) {
      assignments.push('release_asked = ?')
      values.push(changes.releaseAsked ? 1 : 0)
    }
    if (changes.headSha !== undefined) {
      assignments.push('head_sha = ?')
      values.push(changes.headSha)
    }
    if (changes.error !== undefined) {
      assignments.push('error = ?')
      values.push(changes.error)
    }
    this.apply(id, assignments, values)
  }

  beginProcessing(id: string, headSha: string): boolean {
    const result = this.db
      .query("UPDATE messages SET state = 'processing', attempts = attempts + 1, head_sha = ?, updated_at = ? WHERE id = ? AND state = 'pending'")
      .run(headSha, this.timestamp(), id)
    return result.changes > 0
  }

  clearRelease(id: string, releasedSha: string | null): boolean {
    const result = this.db
      .query('UPDATE messages SET released = 0, released_sha = NULL, updated_at = ? WHERE id = ? AND released = 1 AND released_sha IS ?')
      .run(this.timestamp(), id, releasedSha)
    return result.changes > 0
  }

  markReleaseAsked(id: string): boolean {
    const result = this.db.query('UPDATE messages SET release_asked = 1, updated_at = ? WHERE id = ? AND release_asked = 0').run(this.timestamp(), id)
    return result.changes > 0
  }

  transition(id: string, from: MessageState, to: MessageState): boolean {
    const result = this.db
      .query('UPDATE messages SET state = ?, updated_at = ? WHERE id = ? AND state = ?')
      .run(to, this.timestamp(), id, from)
    return result.changes > 0
  }

  recoverInterrupted(): { requeued: string[]; failed: string[] } {
    const requeued: string[] = []
    const failed: string[] = []
    const recover = this.db.transaction(() => {
      const rows = this.db.query("SELECT id, attempts FROM messages WHERE state = 'processing'").all() as {
        id: string
        attempts: number
      }[]
      const submitting = this.db.query("SELECT id FROM messages WHERE state = 'submitting'").all() as { id: string }[]
      for (const { id } of submitting) {
        this.update(id, { state: 'failed', error: 'interrupted while submitting' })
        failed.push(id)
      }
      for (const { id, attempts } of rows) {
        if (attempts >= MAX_ATTEMPTS) {
          this.update(id, { state: 'failed', error: 'interrupted twice' })
          failed.push(id)
          continue
        }
        this.update(id, { state: 'pending' })
        requeued.push(id)
      }
    })
    recover()
    return { requeued, failed }
  }

  close(): void {
    this.db.close()
  }

  private apply(id: string, assignments: string[], values: (string | number | null)[]): void {
    const result = this.db
      .query(`UPDATE messages SET ${[...assignments, 'updated_at = ?'].join(', ')} WHERE id = ?`)
      .run(...values, this.timestamp(), id)
    if (result.changes === 0) throw new Error(`message ${id} not found`)
  }

  private addMissingColumns(): void {
    const add = this.db.transaction(() => {
      const existing = new Set((this.db.query('PRAGMA table_info(messages)').all() as { name: string }[]).map((column) => column.name))
      for (const column of ADDED_COLUMNS) {
        if (!existing.has(column.name)) this.db.run(`ALTER TABLE messages ADD COLUMN ${column.name} ${column.definition}`)
      }
    })
    add.immediate()
  }

  private timestamp(): string {
    return this.now().toISOString()
  }

  private verifyStorageKey(): void {
    this.db
      .query('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
      .run('key_check', this.encrypt(KEY_CHECK_ID, KEY_CHECK_PLAINTEXT))
    const stored = this.db.query('SELECT value FROM meta WHERE key = ?').get('key_check') as { value: Uint8Array }
    try {
      if (this.decrypt(KEY_CHECK_ID, stored.value) === KEY_CHECK_PLAINTEXT) return
    } catch {}
    throw new Error('The storage key does not match this message database. Restore the original key or remove the database.')
  }

  private encrypt(id: string, plaintext: string): Uint8Array {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
    const sealed = xchacha20poly1305(this.storageKey, nonce, utf8Encode(id)).encrypt(utf8Encode(plaintext))
    const output = new Uint8Array(nonce.length + sealed.length)
    output.set(nonce)
    output.set(sealed, nonce.length)
    return output
  }

  private decrypt(id: string, sealed: Uint8Array): string {
    const nonce = sealed.slice(0, NONCE_BYTES)
    const ciphertext = sealed.slice(NONCE_BYTES)
    return utf8Decode(xchacha20poly1305(this.storageKey, nonce, utf8Encode(id)).decrypt(ciphertext))
  }

  private toMessage(row: Row): StoredMessage {
    return {
      id: row.id,
      direction: row.direction,
      peer: row.peer,
      payload: row.payload === null ? null : (JSON.parse(this.decrypt(row.id, row.payload)) as Payload),
      state: row.state,
      attempts: row.attempts,
      released: row.released === 1,
      releasedSha: row.released_sha,
      releaseAsked: row.release_asked === 1,
      headSha: row.head_sha,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }
}
