import { isEnvelope, type Envelope } from '@agentlink/protocol'

export const PING_INTERVAL_MS = 30_000
export const PONG_TIMEOUT_MS = 10_000
export const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000]

const REPLACED_CLOSE_CODE = 4000
const NORMAL_CLOSE_CODE = 1000

export type ConnectionState = 'connected' | 'reconnecting' | 'replaced'

export interface RelaySocket {
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type Delivery = 'keep' | void

export interface ConnectionHandlers {
  onEnvelope(envelope: Envelope): Promise<Delivery>
  onStateChange?(state: ConnectionState): void
  onError?(error: unknown): void
}

export interface RelayConnection {
  close(): void
}

function envelopeFromFrame(text: string): Envelope | null {
  try {
    const frame = JSON.parse(text) as { type?: unknown; envelope?: unknown } | null
    return frame?.type === 'message' && isEnvelope(frame.envelope) ? frame.envelope : null
  } catch {
    return null
  }
}

export function startConnection(options: {
  openSocket: () => RelaySocket
  timers: Timers
  handlers: ConnectionHandlers
}): RelayConnection {
  return new ReconnectingConnection(options)
}

class ReconnectingConnection implements RelayConnection {
  private socket: RelaySocket | null = null
  private state: ConnectionState | null = null
  private failedAttempts = 0
  private reconnectTimer: unknown = null
  private pingTimer: unknown = null
  private pongTimer: unknown = null
  private deliveries: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      openSocket: () => RelaySocket
      timers: Timers
      handlers: ConnectionHandlers
    },
  ) {
    this.open()
  }

  close(): void {
    this.clearTimers()
    const socket = this.socket
    this.socket = null
    socket?.close(NORMAL_CLOSE_CODE)
  }

  private open(): void {
    const socket = this.options.openSocket()
    this.socket = socket
    const isCurrent = () => this.socket === socket
    socket.addEventListener('open', () => {
      if (!isCurrent()) return
      this.failedAttempts = 0
      this.setState('connected')
      this.schedulePing()
    })
    socket.addEventListener('message', (event) => {
      if (!isCurrent()) return
      this.receive(socket, String(event.data))
    })
    socket.addEventListener('close', (event) => {
      if (!isCurrent()) return
      this.socket = null
      this.lost(event.code)
    })
  }

  private lost(closeCode?: number): void {
    this.clearTimers()
    if (closeCode === REPLACED_CLOSE_CODE) {
      this.setState('replaced')
      return
    }
    this.setState('reconnecting')
    const delays = RECONNECT_DELAYS_MS
    const delay = delays[Math.min(this.failedAttempts, delays.length - 1)]!
    this.failedAttempts += 1
    this.reconnectTimer = this.options.timers.setTimeout(() => this.open(), delay)
  }

  private abandonUnresponsiveSocket(): void {
    const socket = this.socket
    this.socket = null
    socket?.close()
    this.lost()
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return
    this.state = state
    this.options.handlers.onStateChange?.(state)
  }

  private schedulePing(): void {
    this.pingTimer = this.options.timers.setTimeout(() => this.ping(), PING_INTERVAL_MS)
  }

  private ping(): void {
    this.pingTimer = null
    this.socket?.send('ping')
    this.pongTimer = this.options.timers.setTimeout(() => this.abandonUnresponsiveSocket(), PONG_TIMEOUT_MS)
  }

  private receive(socket: RelaySocket, text: string): void {
    if (text === 'pong') return this.ponged()
    const envelope = envelopeFromFrame(text)
    if (envelope === null) return
    this.deliveries = this.deliveries.then(() => this.deliver(socket, envelope))
  }

  private ponged(): void {
    if (this.pongTimer === null) return
    this.options.timers.clearTimeout(this.pongTimer)
    this.pongTimer = null
    this.schedulePing()
  }

  private async deliver(socket: RelaySocket, envelope: Envelope): Promise<void> {
    let delivery: Delivery
    try {
      delivery = await this.options.handlers.onEnvelope(envelope)
    } catch (error) {
      this.options.handlers.onError?.(error)
      return
    }
    if (delivery === 'keep' || this.socket !== socket) return
    socket.send(JSON.stringify({ type: 'ack', id: envelope.id }))
  }

  private clearTimers(): void {
    for (const timer of [this.reconnectTimer, this.pingTimer, this.pongTimer]) {
      if (timer !== null) this.options.timers.clearTimeout(timer)
    }
    this.reconnectTimer = null
    this.pingTimer = null
    this.pongTimer = null
  }
}
