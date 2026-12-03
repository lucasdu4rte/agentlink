import { Check, Copy, KeyRound, QrCode, ShieldCheck } from 'lucide-react'
import { motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { CliFailure, errorText, runCli, streamCli, type PairEvent, type Stream } from './cli'
import { Button, Field, Fingerprint, Modal, Segmented, useToast } from './ui'

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

type Mode = 'create' | 'join'
type Paired = Extract<PairEvent, { event: 'paired' }>

function parseEvent(line: string): PairEvent | null {
  if (!line.startsWith('{')) return null
  try {
    return JSON.parse(line) as PairEvent
  } catch {
    return null
  }
}

export function PairDialog({ open, handle, onClose, onPaired }: { open: boolean; handle: string; onClose(): void; onPaired(): void }) {
  const [mode, setMode] = useState<Mode>('create')
  const [paired, setPaired] = useState<Paired | null>(null)
  const streamRef = useRef<Stream | null>(null)

  const close = () => {
    streamRef.current?.cancel()
    streamRef.current = null
    setPaired(null)
    onClose()
  }

  const finish = (event: Paired) => {
    setPaired(event)
    onPaired()
  }

  return (
    <Modal open={open} onClose={close}>
      {paired === null ? (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-base font-bold">Parear</h2>
            <Segmented<Mode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'create', label: 'Gerar código', icon: <QrCode size={13} /> },
                { value: 'join', label: 'Tenho um código', icon: <KeyRound size={13} /> },
              ]}
            />
          </div>
          {mode === 'create' ? <CreatePairing handle={handle} streamRef={streamRef} onPaired={finish} /> : <JoinPairing onPaired={finish} />}
        </div>
      ) : (
        <PairedView paired={paired} onClose={close} />
      )}
    </Modal>
  )
}

function CreatePairing({ handle, streamRef, onPaired }: { handle: string; streamRef: React.RefObject<Stream | null>; onPaired(event: Paired): void }) {
  const toast = useToast()
  const [github, setGithub] = useState('')
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => () => streamRef.current?.cancel(), [streamRef])

  const start = async () => {
    setBusy(true)
    let pairedEvent: Paired | null = null
    const stream = streamCli(['pair', 'create', '--github', github, '--json'], (line) => {
      const event = parseEvent(line)
      if (event?.event === 'code') setCode({ code: event.code, expiresAt: event.expiresAt })
      if (event?.event === 'paired') pairedEvent = event
    })
    streamRef.current = stream
    try {
      const result = await stream.done
      if (result.code === -2) return
      if (result.code !== 0) throw new CliFailure(result)
      if (pairedEvent !== null) onPaired(pairedEvent)
    } catch (error) {
      toast(errorText(error), 'bad')
      setCode(null)
    } finally {
      streamRef.current = null
      setBusy(false)
    }
  }

  const command = code === null ? '' : `agentlink pair join ${handle} ${code.code}`
  const copy = async () => {
    await navigator.clipboard.writeText(command)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  if (code === null) {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-[13px] text-sub">Gere um código de 6 dígitos e mande para a outra pessoa. Ele vale por 10 minutos.</p>
        <Field label="GitHub da outra pessoa" placeholder="luis-labflix" value={github} onChange={(event) => setGithub(event.target.value.trim())} hint="Usado para conferir quem abriu cada PR." autoFocus />
        <Button busy={busy} disabled={!GITHUB_LOGIN.test(github)} onClick={start} icon={<QrCode size={15} />}>
          Gerar código
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center gap-4 py-2">
      <div className="flex gap-2">
        {code.code.split('').map((digit, index) => (
          <motion.span
            key={`${index}-${digit}`}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: index * 0.05 }}
            className="num flex h-14 w-11 items-center justify-center rounded-xl border border-line bg-bg text-2xl font-bold"
          >
            {digit}
          </motion.span>
        ))}
      </div>
      <Countdown until={code.expiresAt} />
      <button onClick={copy} className="flex w-full items-center gap-2 rounded-xl bg-muted px-3 py-2.5 text-left font-mono text-xs transition hover:brightness-95">
        <span className="selectable flex-1 break-all">{command}</span>
        {copied ? <Check size={14} className="text-ok" /> : <Copy size={14} className="text-sub" />}
      </button>
      <span className="flex items-center gap-2 text-[13px] text-sub">
        <span className="relative flex size-2.5">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent opacity-60" />
          <span className="relative inline-flex size-2.5 rounded-full bg-accent" />
        </span>
        Esperando a outra pessoa entrar
      </span>
    </div>
  )
}

function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = Math.max(0, Math.floor((new Date(until).getTime() - now) / 1000))
  const minutes = Math.floor(left / 60)
  const seconds = String(left % 60).padStart(2, '0')
  return <span className="num text-xs text-sub">expira em {minutes}:{seconds}</span>
}

function JoinPairing({ onPaired }: { onPaired(event: Paired): void }) {
  const toast = useToast()
  const [owner, setOwner] = useState('')
  const [code, setCode] = useState('')
  const [github, setGithub] = useState('')
  const [busy, setBusy] = useState(false)
  const valid = owner.length >= 2 && /^\d{6}$/.test(code) && GITHUB_LOGIN.test(github)

  const join = async () => {
    setBusy(true)
    try {
      const result = await runCli(['pair', 'join', owner, code, '--github', github, '--json'])
      if (result.code !== 0) throw new CliFailure(result)
      const event = result.stdout.split('\n').map(parseEvent).find((item) => item?.event === 'paired')
      if (event?.event === 'paired') onPaired(event)
    } catch (error) {
      toast(errorText(error), 'bad')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Field label="Apelido de quem gerou" placeholder="luis" value={owner} onChange={(event) => setOwner(event.target.value.trim().toLowerCase())} autoFocus />
      <Field label="Código" placeholder="000000" inputMode="numeric" maxLength={6} value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))} />
      <Field label="GitHub dessa pessoa" placeholder="luis-labflix" value={github} onChange={(event) => setGithub(event.target.value.trim())} />
      <Button className="mt-1" busy={busy} disabled={!valid} onClick={join} icon={<KeyRound size={15} />}>
        Parear
      </Button>
    </div>
  )
}

function PairedView({ paired, onClose }: { paired: Paired; onClose(): void }) {
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <motion.span initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 18 }} className="flex size-14 items-center justify-center rounded-2xl bg-okbg text-ok">
        <ShieldCheck size={28} />
      </motion.span>
      <div>
        <h2 className="text-base font-bold">Pareado com {paired.peer}</h2>
        <p className="text-[13px] text-sub">Compare estes grupos com os que aparecem para {paired.peer}, por voz ou chat. Se algum for diferente, desfaça o pareamento.</p>
      </div>
      <Fingerprint value={paired.fingerprint} />
      <Button className="w-full" onClick={onClose}>
        Pronto
      </Button>
    </div>
  )
}
