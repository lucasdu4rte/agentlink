import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireLock } from './lock'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentlink-lock-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, '-e', ''])
  await child.exited
  return child.pid
}

test('a second acquire in the same dir returns null', () => {
  const first = acquireLock(dir)

  expect(first).not.toBeNull()
  expect(acquireLock(dir)).toBeNull()
})

test('a lock left by a dead pid is taken over', async () => {
  writeFileSync(join(dir, 'watch.lock'), String(await deadPid()))

  const lock = acquireLock(dir)

  expect(lock).not.toBeNull()
  expect(acquireLock(dir)).toBeNull()
})

test('a lock file with garbage is taken over', () => {
  writeFileSync(join(dir, 'watch.lock'), 'not a pid')

  expect(acquireLock(dir)).not.toBeNull()
})

test('release allows a new acquire', () => {
  acquireLock(dir)?.release()

  expect(existsSync(join(dir, 'watch.lock'))).toBe(false)
  expect(acquireLock(dir)).not.toBeNull()
})

test('release does not remove a lock that now belongs to another process', async () => {
  const lock = acquireLock(dir)!
  writeFileSync(join(dir, 'watch.lock'), String(process.ppid))

  lock.release()

  expect(existsSync(join(dir, 'watch.lock'))).toBe(true)
})
