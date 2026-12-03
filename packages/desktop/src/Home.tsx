import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  Clock,
  GitPullRequest,
  Inbox,
  Link2,
  Loader2,
  MessageSquareText,
  Play,
  Plus,
  Power,
  RefreshCw,
  Send,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { errorText, openExternal, runChecked, runJson, watchRunning, type MessageView, type Status } from './cli'
import { notifyNew } from './notifications'
import { PairDialog } from './PairDialog'
import { Avatar, Button, Card, Chip, Fingerprint, IconButton, Segmented, useToast } from './ui'

type Ready = Extract<Status, { initialized: true }>
type Filter = 'all' | 'in' | 'out' | 'waiting'

const HISTORY_EVERY_MS = 4000
const STATUS_EVERY_MS = 15000
const INBOX_EVERY_MS = 15000
const IS_MAC = navigator.userAgent.includes('Mac')
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/

function usePolling(task: () => Promise<void>, everyMs: number) {
  const running = useRef(false)
  useEffect(() => {
    const tick = async () => {
      if (running.current) return
      running.current = true
      try {
        await task()
      } finally {
        running.current = false
      }
    }
    void tick()
    const timer = setInterval(tick, everyMs)
    return () => clearInterval(timer)
  }, [task, everyMs])
}

export function Home({ initial }: { initial: Ready }) {
  const toast = useToast()
  const [status, setStatus] = useState<Ready>(initial)
  const [messages, setMessages] = useState<MessageView[]>([])
  const [watching, setWatching] = useState<boolean | null>(null)
  const [pairing, setPairing] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [focusPeer, setFocusPeer] = useState<string | null>(null)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())

  const seen = useRef<MessageView[] | null>(null)

  const refreshHistory = useCallback(async () => {
    try {
      const current = await runJson<MessageView[]>(['history', '--json'])
      void notifyNew(seen.current, current)
      seen.current = current
      setMessages(current)
    } catch {
      return
    }
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      const next = await runJson<Status>(['status', '--json'])
      if (next.initialized) setStatus(next)
      setWatching(await watchRunning())
    } catch {
      return
    }
  }, [])

  const receive = useCallback(async () => {
    if (watching !== false) return
    try {
      await runChecked(['inbox', '--json'])
    } catch {
      return
    }
    await Promise.all([refreshHistory(), refreshStatus()])
  }, [watching, refreshHistory, refreshStatus])

  usePolling(refreshHistory, HISTORY_EVERY_MS)
  usePolling(refreshStatus, STATUS_EVERY_MS)
  usePolling(receive, INBOX_EVERY_MS)

  const refreshAll = async () => {
    await Promise.all([receive(), refreshHistory(), refreshStatus()])
  }

  const act = async (id: string, args: string[], success: string) => {
    setBusyIds((current) => new Set(current).add(id))
    try {
      const output = await runChecked(args)
      toast(output.trim() || success)
    } catch (error) {
      toast(errorText(error), 'bad')
    } finally {
      setBusyIds((current) => {
        const next = new Set(current)
        next.delete(id)
        return next
      })
      await refreshHistory()
    }
  }

  const startService = async () => {
    try {
      await runChecked(['service', 'install'])
      toast('O watch agora inicia sozinho a cada login.')
      setWatching(await watchRunning())
    } catch (error) {
      toast(errorText(error), 'bad')
    }
  }

  const visible = useMemo(
    () =>
      messages
        .filter((message) => focusPeer === null || message.peer === focusPeer)
        .filter((message) => {
          if (filter === 'in' || filter === 'out') return message.direction === filter
          if (filter === 'waiting') return message.state === 'pending' || message.state === 'processing'
          return true
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [messages, filter, focusPeer],
  )

  return (
    <div className="flex h-full flex-col">
      <Header status={status} watching={watching} onRefresh={refreshAll} onStartService={startService} />
      <div className="flex min-h-0 flex-1 gap-4 p-4">
        <aside className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto">
          <div className="flex items-center justify-between px-1">
            <span className="flex items-center gap-2 text-xs font-semibold tracking-wide text-sub uppercase">
              <Users size={14} /> Pares
            </span>
            <IconButton label="Parear com alguém" onClick={() => setPairing(true)}>
              <Plus size={16} />
            </IconButton>
          </div>
          <SelfCard handle={status.handle} />
          {status.peers.length === 0 ? (
            <Card className="flex flex-col items-center gap-3 border-dashed p-5 text-center">
              <Users size={22} className="text-sub" />
              <p className="text-[13px] text-sub">Nenhum par ainda. Gere um código e mande para quem vai trocar revisões com você.</p>
              <Button onClick={() => setPairing(true)} icon={<Plus size={15} />}>
                Parear
              </Button>
            </Card>
          ) : null}
          {status.peers.map((peer) => {
            const focused = focusPeer === peer.handle
            const count = messages.filter((message) => message.peer === peer.handle).length
            return (
              <button
                key={peer.handle}
                onClick={() => setFocusPeer(focused ? null : peer.handle)}
                aria-pressed={focused}
                className={`flex flex-col gap-2.5 rounded-2xl border bg-panel p-3 text-left transition hover:bg-muted ${focused ? 'border-accent' : 'border-line'}`}
              >
                <span className="flex items-center gap-2.5">
                  <Avatar name={peer.handle} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-mono text-[13px] font-semibold">{peer.handle}</span>
                    <span className="flex items-center gap-1 text-xs text-sub">
                      <GitPullRequest size={12} /> {peer.githubLogin}
                    </span>
                  </span>
                  <Chip icon={<MessageSquareText size={12} />}>
                    <span className="num">{count}</span>
                  </Chip>
                </span>
                <Fingerprint value={peer.fingerprint} />
              </button>
            )
          })}
        </aside>

        <main className="flex min-w-0 flex-1 flex-col gap-3">
          <Composer peers={status.peers.map((peer) => peer.handle)} onSent={refreshHistory} />
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<Filter>
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: 'Tudo', icon: <Inbox size={13} /> },
                { value: 'in', label: 'Recebidas', icon: <ArrowDownLeft size={13} /> },
                { value: 'out', label: 'Enviadas', icon: <ArrowUpRight size={13} /> },
                { value: 'waiting', label: 'Em aberto', icon: <Clock size={13} /> },
              ]}
            />
            {focusPeer === null ? null : (
              <button onClick={() => setFocusPeer(null)} className="inline-flex h-7 items-center gap-1.5 rounded-full bg-accent/15 px-2.5 text-xs font-semibold text-accent">
                {focusPeer} <X size={12} />
              </button>
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pb-2">
            {visible.length === 0 ? <EmptyFeed /> : null}
            <AnimatePresence initial={false}>
              {visible.map((message) => (
                <MessageRow
                  key={message.id}
                  message={message}
                  busy={busyIds.has(message.id)}
                  onRelease={() => act(message.id, ['run', message.id], 'Pedido liberado.')}
                  onDecline={() => act(message.id, ['decline', message.id], 'Pedido recusado.')}
                />
              ))}
            </AnimatePresence>
          </div>
        </main>
      </div>
      <PairDialog open={pairing} handle={status.handle} onClose={() => setPairing(false)} onPaired={() => void refreshStatus()} />
    </div>
  )
}

function Header({ status, watching, onRefresh, onStartService }: { status: Ready; watching: boolean | null; onRefresh(): Promise<void>; onStartService(): void }) {
  const [spinning, setSpinning] = useState(false)
  const refresh = async () => {
    setSpinning(true)
    await onRefresh()
    setSpinning(false)
  }
  const { connection } = status
  return (
    <header data-tauri-drag-region className={`flex h-13 shrink-0 items-center gap-2.5 border-b border-line bg-panel pr-3 ${IS_MAC ? 'pl-22' : 'pl-4'}`}>
      <Link2 size={18} className="pointer-events-none text-accent" />
      <span className="pointer-events-none font-bold">agentlink</span>
      <span className="pointer-events-none font-mono text-[13px] text-sub">@{status.handle}</span>
      <div data-tauri-drag-region className="flex-1 self-stretch" />
      {connection.ok ? (
        <Chip tone="ok" icon={<Wifi size={13} />} title="Conectado ao relay">
          {connection.pending > 0 ? <span className="num">{connection.pending} no relay</span> : 'online'}
        </Chip>
      ) : (
        <Chip tone="bad" icon={<WifiOff size={13} />} title={connection.error}>
          offline
        </Chip>
      )}
      <WatchChip watching={watching} onStart={onStartService} />
      <IconButton label="Atualizar" onClick={refresh}>
        <RefreshCw size={15} className={spinning ? 'animate-spin' : ''} />
      </IconButton>
    </header>
  )
}

function WatchChip({ watching, onStart }: { watching: boolean | null; onStart(): void }) {
  if (watching === null) return <Chip icon={<Loader2 size={13} className="animate-spin" />}>watch</Chip>
  if (watching) {
    return (
      <Chip tone="accent" title="O watch está recebendo e revisando pedidos" icon={<span className="size-2 animate-pulse rounded-full bg-accent" />}>
        recebendo
      </Chip>
    )
  }
  return (
    <button onClick={onStart} title="O watch não está rodando. O app busca mensagens a cada 15 s enquanto estiver aberto. Clique para iniciar no login." className="inline-flex h-6 items-center gap-1.5 rounded-full bg-warnbg px-2.5 text-xs font-semibold text-warn transition hover:brightness-95">
      <Power size={13} /> ligar watch
    </button>
  )
}

function SelfCard({ handle }: { handle: string }) {
  return (
    <div className="flex items-center gap-2.5 rounded-2xl bg-muted p-3">
      <Avatar name={handle} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-mono text-[13px] font-semibold">{handle}</span>
        <span className="text-xs text-sub">este computador</span>
      </span>
      <span className="rounded-full bg-panel px-1.5 py-0.5 text-[10px] font-bold text-sub">VOCÊ</span>
    </div>
  )
}

function Composer({ peers, onSent }: { peers: string[]; onSent(): Promise<void> }) {
  const toast = useToast()
  const [peer, setPeer] = useState<string>('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const target = peers.includes(peer) ? peer : (peers[0] ?? '')
  const urls = text.split(/\s+/).filter((item) => item !== '')
  const invalid = urls.filter((url) => !PR_URL.test(url))
  const canSend = target !== '' && urls.length > 0 && invalid.length === 0

  const send = async () => {
    setBusy(true)
    try {
      await runChecked(['send', target, 'review-request', ...urls.flatMap((url) => ['--pr', url])])
      toast(urls.length === 1 ? `PR enviado para ${target}.` : `${urls.length} PRs enviados para ${target}.`)
      setText('')
      await onSent()
    } catch (error) {
      toast(errorText(error), 'bad')
    } finally {
      setBusy(false)
    }
  }

  if (peers.length === 0) return null
  return (
    <Card className="flex flex-col gap-2.5 p-3">
      <div className="flex items-center gap-2">
        <GitPullRequest size={16} className="text-accent" />
        <span className="text-[13px] font-semibold">Pedir revisão para</span>
        <div className="flex flex-wrap gap-1.5">
          {peers.map((handle) => (
            <button
              key={handle}
              onClick={() => setPeer(handle)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full border pr-2.5 pl-1 text-xs font-semibold transition ${handle === target ? 'border-accent bg-accent/10 text-fg' : 'border-line text-sub hover:bg-muted'}`}
            >
              <Avatar name={handle} size={20} />
              {handle}
            </button>
          ))}
        </div>
      </div>
      <div className="flex items-end gap-2">
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canSend) void send()
          }}
          rows={urls.length > 1 ? 3 : 1}
          placeholder="Cole o link do PR (um por linha)"
          className="min-h-10 flex-1 resize-none rounded-xl border border-line bg-bg px-3 py-2.5 font-mono text-xs text-fg outline-none transition placeholder:font-sans placeholder:text-sub/60 focus:border-accent"
        />
        <Button busy={busy} disabled={!canSend} onClick={send} icon={<Send size={15} />}>
          Enviar
        </Button>
      </div>
      {invalid.length > 0 ? <span className="text-xs text-bad">Não parece link de PR do GitHub: {invalid[0]}</span> : null}
    </Card>
  )
}

const STATE_META: Record<string, { label: string; tone: 'neutral' | 'ok' | 'warn' | 'bad' | 'accent'; icon: ReactNode }> = {
  pending: { label: 'aguardando', tone: 'warn', icon: <Clock size={12} /> },
  processing: { label: 'revisando', tone: 'accent', icon: <Loader2 size={12} className="animate-spin" /> },
  submitting: { label: 'publicando', tone: 'accent', icon: <Loader2 size={12} className="animate-spin" /> },
  done: { label: 'concluído', tone: 'ok', icon: <CheckCircle2 size={12} /> },
  failed: { label: 'falhou', tone: 'bad', icon: <CircleAlert size={12} /> },
  unsupported: { label: 'não suportado', tone: 'neutral', icon: <CircleDashed size={12} /> },
}

const RESULT_META: Record<string, { label: string; tone: 'ok' | 'accent' | 'bad' }> = {
  approved: { label: 'aprovado', tone: 'ok' },
  commented: { label: 'comentado', tone: 'accent' },
  failed: { label: 'falhou', tone: 'bad' },
}

function shortPr(url: string): string {
  const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url)
  return match === null ? url : `${match[2]}#${match[3]}`
}

function relativeTime(iso: string): string {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000)
  if (seconds < 60) return 'agora'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h`
  return new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' })
}

function MessageRow({ message, busy, onRelease, onDecline }: { message: MessageView; busy: boolean; onRelease(): void; onDecline(): void }) {
  const incoming = message.direction === 'in'
  const isRequest = message.type === 'review-request'
  const state = STATE_META[message.state] ?? STATE_META.unsupported!
  const result = message.status === undefined ? undefined : RESULT_META[message.status]
  const canAct = incoming && isRequest && message.state === 'pending'

  return (
    <motion.div layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.98 }} transition={{ type: 'spring', stiffness: 380, damping: 32 }}>
      <Card className="flex items-start gap-3 p-3">
        <span className={`flex size-9 shrink-0 items-center justify-center rounded-xl ${incoming ? 'bg-accent/15 text-accent' : 'bg-muted text-sub'}`}>
          {incoming ? <ArrowDownLeft size={17} /> : <ArrowUpRight size={17} />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[13px] font-semibold">{message.peer}</span>
            <span className="text-xs text-sub">{isRequest ? (incoming ? 'pediu revisão' : 'você pediu revisão') : incoming ? 'respondeu' : 'você respondeu'}</span>
            {message.prUrl === null ? null : (
              <button onClick={() => void openExternal(message.prUrl!)} title={message.prUrl} className="inline-flex items-center gap-1 rounded-md px-1 font-mono text-xs font-semibold text-accent hover:underline">
                <GitPullRequest size={12} /> {shortPr(message.prUrl)}
              </button>
            )}
          </div>
          {message.summary === undefined ? null : <p className="selectable text-[13px] text-fg/90">{message.summary}</p>}
          {message.error === undefined ? null : <p className="selectable text-xs text-bad">{message.error}</p>}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <div className="flex items-center gap-1.5">
            {result === undefined ? (
              <Chip tone={state.tone} icon={state.icon}>
                {state.label}
              </Chip>
            ) : (
              <Chip tone={result.tone} icon={<CheckCircle2 size={12} />}>
                {result.label}
              </Chip>
            )}
            <span className="num w-12 text-right text-xs text-sub" title={new Date(message.createdAt).toLocaleString('pt-BR')}>
              {relativeTime(message.createdAt)}
            </span>
          </div>
          {canAct ? (
            <div className="flex gap-1.5">
              <Button variant="danger" className="h-8 px-2.5" disabled={busy} onClick={onDecline} icon={<X size={14} />}>
                Recusar
              </Button>
              <Button className="h-8 px-2.5" busy={busy} onClick={onRelease} icon={<Play size={14} />}>
                Liberar
              </Button>
            </div>
          ) : null}
        </div>
      </Card>
    </motion.div>
  )
}

function EmptyFeed() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-16 text-center text-sub">
      <Inbox size={28} />
      <span className="text-[13px]">Nenhuma mensagem por aqui.</span>
    </div>
  )
}
