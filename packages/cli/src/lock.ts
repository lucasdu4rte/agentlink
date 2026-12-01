import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'

const LOCK_FILE = 'watch.lock'

export interface Lock {
  release(): void
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function holderPid(path: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8'), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function tryCreate(path: string): boolean {
  try {
    const descriptor = openSync(path, 'wx', 0o600)
    writeSync(descriptor, String(process.pid))
    closeSync(descriptor)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

export function acquireLock(dir: string): Lock | null {
  const path = join(dir, LOCK_FILE)
  const release = () => {
    if (holderPid(path) === process.pid) rmSync(path, { force: true })
  }
  if (tryCreate(path)) return { release }

  const holder = holderPid(path)
  if (holder !== null && isProcessAlive(holder)) return null
  rmSync(path, { force: true })
  return tryCreate(path) ? { release } : null
}
