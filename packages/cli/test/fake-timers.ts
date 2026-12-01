import type { Timers } from '../src/relay-connection'

interface Scheduled {
  id: number
  due: number
  callback: () => void
}

export class FakeTimers implements Timers {
  private scheduled: Scheduled[] = []
  private nextId = 1
  private clock = 0

  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++
    this.scheduled.push({ id, due: this.clock + ms, callback })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.scheduled = this.scheduled.filter((timer) => timer.id !== handle)
  }

  pending(): number {
    return this.scheduled.length
  }

  async advance(ms: number): Promise<void> {
    const target = this.clock + ms
    await flush()
    for (;;) {
      const next = this.scheduled.filter((timer) => timer.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0]
      if (!next) break
      this.scheduled = this.scheduled.filter((timer) => timer !== next)
      this.clock = next.due
      next.callback()
      await flush()
    }
    this.clock = target
  }
}

export async function flush(): Promise<void> {
  await Bun.sleep(0)
}
