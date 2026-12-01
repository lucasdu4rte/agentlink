import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Payload } from '@agentlink/protocol'
import { MessageStore } from './store'

const prUrl = 'https://github.com/labflix/api/pull/42'
const request: Payload = { v: 1, type: 'review-request', body: { prUrl } }
const storageKey = new Uint8Array(32).fill(7)

let dir: string
let dbPath: string
let store: MessageStore
let clock: number

function tick(): Date {
  clock += 1000
  return new Date(clock)
}

function incoming(id: string, peer = 'luis') {
  return { id, direction: 'in' as const, peer, payload: request, state: 'pending' as const }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentlink-store-'))
  dbPath = join(dir, 'messages.db')
  clock = Date.UTC(2026, 0, 1)
  store = new MessageStore(dbPath, storageKey, tick)
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('inserting the same id twice returns duplicate and keeps the first row', () => {
  expect(store.insert(incoming('01A', 'luis'))).toBe('inserted')
  expect(store.insert(incoming('01A', 'maria'))).toBe('duplicate')
  expect(store.get('01A')?.peer).toBe('luis')
  expect(store.list()).toHaveLength(1)
})

test('a stored message reads back with its defaults', () => {
  store.insert(incoming('01A'))
  expect(store.get('01A')).toEqual({
    id: '01A',
    direction: 'in',
    peer: 'luis',
    payload: request,
    state: 'pending',
    attempts: 0,
    released: false,
    releasedSha: null,
    releaseAsked: false,
    headSha: null,
    error: null,
    createdAt: '2026-01-01T00:00:01.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
  })
  expect(store.get('missing')).toBeNull()
})

test('an unsupported message is stored without payload', () => {
  store.insert({ id: '01U', direction: 'in', peer: 'luis', payload: null, state: 'unsupported' })
  expect(store.get('01U')).toMatchObject({ payload: null, state: 'unsupported' })
})

test('the database file does not contain the PR url in clear text', () => {
  store.insert(incoming('01A'))
  store.close()
  expect(readFileSync(dbPath).includes('labflix')).toBe(false)
  store = new MessageStore(dbPath, storageKey, tick)
  expect(store.get('01A')?.payload).toEqual(request)
})

test('opening with a different storage key fails with a clear error', () => {
  store.insert(incoming('01A'))
  store.close()
  expect(() => new MessageStore(dbPath, new Uint8Array(32).fill(9))).toThrow(/storage key/)
  store = new MessageStore(dbPath, storageKey, tick)
})

test('update changes only the given fields and bumps updatedAt', () => {
  store.insert(incoming('01A'))
  store.update('01A', { state: 'done', released: true, headSha: 'abc', error: null })
  expect(store.get('01A')).toMatchObject({
    state: 'done',
    released: true,
    headSha: 'abc',
    peer: 'luis',
    updatedAt: '2026-01-01T00:00:02.000Z',
  })
  expect(() => store.update('missing', { state: 'done' })).toThrow(/missing/)
})

test('update records the released commit', () => {
  store.insert(incoming('01A'))
  store.update('01A', { released: true, releasedSha: 'abc' })
  expect(store.get('01A')).toMatchObject({ released: true, releasedSha: 'abc' })
  store.update('01A', { released: false, releasedSha: null })
  expect(store.get('01A')).toMatchObject({ released: false, releasedSha: null })
})

test('clearRelease only clears a release made for the given commit', () => {
  store.insert(incoming('01A'))
  store.update('01A', { released: true, releasedSha: 'new' })

  expect(store.clearRelease('01A', 'old')).toBe(false)
  expect(store.get('01A')).toMatchObject({ released: true, releasedSha: 'new' })
  expect(store.clearRelease('01A', 'new')).toBe(true)
  expect(store.get('01A')).toMatchObject({ released: false, releasedSha: null })
})

test('recoverInterrupted keeps the release and the released commit', () => {
  store.insert(incoming('01A'))
  store.update('01A', { released: true, releasedSha: 'abc' })
  store.beginProcessing('01A', 'abc')
  expect(store.recoverInterrupted()).toEqual({ requeued: ['01A'], failed: [] })
  expect(store.get('01A')).toMatchObject({ state: 'pending', released: true, releasedSha: 'abc' })
})

test('markReleaseAsked succeeds once until the flag is reset', () => {
  store.insert(incoming('01A'))

  expect(store.markReleaseAsked('01A')).toBe(true)
  expect(store.markReleaseAsked('01A')).toBe(false)
  expect(store.get('01A')?.releaseAsked).toBe(true)
  store.update('01A', { releaseAsked: false })
  expect(store.markReleaseAsked('01A')).toBe(true)
  expect(store.markReleaseAsked('missing')).toBe(false)
})

test('a database created before released_sha and release_asked existed gains both columns and keeps its rows', () => {
  store.insert(incoming('01A'))
  store.update('01A', { released: true })
  store.close()
  const legacy = new Database(dbPath)
  legacy.run('ALTER TABLE messages DROP COLUMN released_sha')
  legacy.run('ALTER TABLE messages DROP COLUMN release_asked')
  legacy.close()

  store = new MessageStore(dbPath, storageKey, tick)

  expect(store.get('01A')).toMatchObject({ payload: request, released: true, releasedSha: null, releaseAsked: false })
  store.update('01A', { releasedSha: 'abc' })
  expect(store.get('01A')?.releasedSha).toBe('abc')
})

test('beginProcessing marks the row processing and counts the attempt', () => {
  store.insert(incoming('01A'))
  store.beginProcessing('01A', 'sha1')
  expect(store.get('01A')).toMatchObject({ state: 'processing', attempts: 1, headSha: 'sha1' })
  store.update('01A', { state: 'pending' })
  store.beginProcessing('01A', 'sha2')
  expect(store.get('01A')).toMatchObject({ attempts: 2, headSha: 'sha2' })
})

test('beginProcessing only moves a pending row', () => {
  store.insert(incoming('01A'))
  expect(store.beginProcessing('01A', 'sha1')).toBe(true)
  expect(store.beginProcessing('01A', 'sha2')).toBe(false)
  expect(store.get('01A')).toMatchObject({ state: 'processing', attempts: 1, headSha: 'sha1' })
})

test('transition moves a row only from the expected state', () => {
  store.insert(incoming('01A'))
  expect(store.transition('01A', 'processing', 'submitting')).toBe(false)
  store.update('01A', { state: 'processing' })
  expect(store.transition('01A', 'processing', 'submitting')).toBe(true)
  expect(store.transition('01A', 'processing', 'submitting')).toBe(false)
  expect(store.get('01A')?.state).toBe('submitting')
})

test('recoverInterrupted fails a row interrupted while submitting instead of republishing it', () => {
  store.insert(incoming('01A'))
  store.update('01A', { state: 'submitting' })
  expect(store.recoverInterrupted()).toEqual({ requeued: [], failed: ['01A'] })
  expect(store.get('01A')).toMatchObject({ state: 'failed', error: 'interrupted while submitting' })
})

test('recoverInterrupted requeues a first-attempt processing row', () => {
  store.insert(incoming('01A'))
  store.beginProcessing('01A', 'sha1')
  expect(store.recoverInterrupted()).toEqual({ requeued: ['01A'], failed: [] })
  expect(store.get('01A')).toMatchObject({ state: 'pending', attempts: 1 })
})

test('recoverInterrupted fails a second-attempt processing row', () => {
  store.insert(incoming('01A'))
  store.beginProcessing('01A', 'sha1')
  store.update('01A', { state: 'pending' })
  store.beginProcessing('01A', 'sha1')
  expect(store.recoverInterrupted()).toEqual({ requeued: [], failed: ['01A'] })
  expect(store.get('01A')).toMatchObject({ state: 'failed', error: 'interrupted twice' })
})

test('recoverInterrupted leaves rows in other states alone', () => {
  store.insert(incoming('01A'))
  store.update('01A', { state: 'done' })
  expect(store.recoverInterrupted()).toEqual({ requeued: [], failed: [] })
  expect(store.get('01A')?.state).toBe('done')
})

test('list filters by peer, since, state and direction, newest first', () => {
  store.insert(incoming('01A', 'luis'))
  store.insert(incoming('01B', 'maria'))
  store.insert({ ...incoming('01C', 'luis'), direction: 'out' })
  store.insert(incoming('01D', 'luis'))
  store.update('01D', { state: 'done' })

  expect(store.list().map((m) => m.id)).toEqual(['01D', '01C', '01B', '01A'])
  expect(store.list({ peer: 'luis' }).map((m) => m.id)).toEqual(['01D', '01C', '01A'])
  expect(store.list({ direction: 'out' }).map((m) => m.id)).toEqual(['01C'])
  expect(store.list({ state: 'done' }).map((m) => m.id)).toEqual(['01D'])
  expect(store.list({ since: new Date(Date.UTC(2026, 0, 1, 0, 0, 3)) }).map((m) => m.id)).toEqual(['01D', '01C'])
  expect(store.list({ peer: 'luis', direction: 'in', state: 'pending' }).map((m) => m.id)).toEqual(['01A'])
})

test('a constraint violation other than a duplicate id throws', () => {
  expect(() => store.insert({ ...incoming('01A'), peer: null as unknown as string })).toThrow()
  expect(store.get('01A')).toBeNull()
})

test('opening a database whose key check row already exists keeps it and verifies the key', () => {
  const second = new MessageStore(dbPath, storageKey, tick)
  second.close()
  expect(() => new MessageStore(dbPath, new Uint8Array(32).fill(9), tick)).toThrow('storage key does not match')
})

describe.skipIf(process.platform === 'win32')('file permissions', () => {
  test('the data dir is private and messages.db is readable only by the owner', () => {
    const nested = join(dir, 'fresh', 'data')
    const created = new MessageStore(join(nested, 'messages.db'), storageKey, tick)
    created.close()
    expect(statSync(nested).mode & 0o777).toBe(0o700)
    expect(statSync(join(nested, 'messages.db')).mode & 0o777).toBe(0o600)
  })
})
