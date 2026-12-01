import { DurableObject } from 'cloudflare:workers'
import type { PublicIdentity } from '@agentlink/protocol'

interface IdentityRow extends Record<string, SqlStorageValue> {
  handle: string
  sign_public: string
  box_public: string
}

export class Mailbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.createSchema()
  }

  register(identity: PublicIdentity): 'created' | 'taken' {
    if (this.getIdentity()) return 'taken'
    this.ctx.storage.sql.exec(
      'INSERT INTO identity (id, handle, sign_public, box_public) VALUES (1, ?, ?, ?)',
      identity.handle,
      identity.signPublic,
      identity.boxPublic,
    )
    return 'created'
  }

  getIdentity(): PublicIdentity | null {
    const row = this.ctx.storage.sql.exec<IdentityRow>('SELECT handle, sign_public, box_public FROM identity WHERE id = 1').toArray()[0]
    if (!row) return null
    return { handle: row.handle, signPublic: row.sign_public, boxPublic: row.box_public }
  }

  pendingCount(): number {
    return 0
  }

  async destroy(): Promise<boolean> {
    const existed = this.getIdentity() !== null
    await this.ctx.storage.deleteAll()
    this.createSchema()
    return existed
  }

  private createSchema(): void {
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK (id = 1), handle TEXT NOT NULL, sign_public TEXT NOT NULL, box_public TEXT NOT NULL)',
    )
  }
}
