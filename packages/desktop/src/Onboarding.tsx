import { Bot, Check, Download, KeyRound, Link2, Power, RefreshCw, Terminal, UserRound } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useState, type ReactNode } from 'react'
import type { CliState } from './App'
import { CliFailure, errorText, installCli, runChecked, runCli, type CliLocation, type Status } from './cli'
import { Button, Card, Field, useToast } from './ui'

const DEFAULT_RELAY = 'https://agentlink-relay.lucasdu4rte.workers.dev'
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/

type Step = 'cli' | 'identity' | 'agent'

const STEPS: { id: Step; label: string; icon: ReactNode }[] = [
  { id: 'cli', label: 'CLI', icon: <Terminal size={15} /> },
  { id: 'identity', label: 'Identidade', icon: <UserRound size={15} /> },
  { id: 'agent', label: 'Agente', icon: <Bot size={15} /> },
]

interface Props {
  location: CliLocation
  cli: CliState
  error: string | null
  onDone(): Promise<void>
}

export function Onboarding({ location, cli, error, onDone }: Props) {
  const [step, setStep] = useState<Step>(cli === 'ready' ? 'identity' : 'cli')
  const stepIndex = STEPS.findIndex((item) => item.id === step)

  return (
    <div className="flex h-full flex-col">
      <div data-tauri-drag-region className="h-12 shrink-0" />
      <div className="flex flex-1 items-start justify-center overflow-y-auto px-6 pb-10">
        <div className="flex w-full max-w-lg flex-col gap-6">
          <div className="flex items-center gap-3">
            <span className="flex size-11 items-center justify-center rounded-2xl bg-accent text-white">
              <Link2 size={22} />
            </span>
            <div>
              <h1 className="text-xl font-bold">agentlink</h1>
              <p className="text-sub">Seus agentes trocando revisões de PR com os do time.</p>
            </div>
          </div>

          <ol className="flex items-center gap-2">
            {STEPS.map((item, index) => (
              <li key={item.id} className="flex flex-1 items-center gap-2">
                <span
                  className={`flex size-8 shrink-0 items-center justify-center rounded-full border transition ${index < stepIndex ? 'border-ok bg-okbg text-ok' : index === stepIndex ? 'border-accent bg-accent text-white' : 'border-line text-sub'}`}
                >
                  {index < stepIndex ? <Check size={15} /> : item.icon}
                </span>
                <span className={`text-[13px] font-semibold ${index === stepIndex ? 'text-fg' : 'text-sub'}`}>{item.label}</span>
                {index < STEPS.length - 1 ? <span className="h-px flex-1 bg-line" /> : null}
              </li>
            ))}
          </ol>

          {error === null ? null : <Card className="bg-badbg p-4 text-[13px] text-bad">{error}</Card>}

          <AnimatePresence mode="wait">
            <motion.div key={step} initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -16 }} transition={{ duration: 0.2 }}>
              {step === 'cli' ? <CliStep location={location} cli={cli} onNext={async (initialized) => (initialized ? onDone() : setStep('identity'))} /> : null}
              {step === 'identity' ? <IdentityStep onNext={() => setStep('agent')} /> : null}
              {step === 'agent' ? <AgentStep onDone={onDone} /> : null}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}

function CliStep({ location, cli, onNext }: { location: CliLocation; cli: CliState; onNext(initialized: boolean): Promise<void> | void }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const outdated = cli === 'outdated'
  const inWsl = location.backend === 'wsl'
  const canInstall = inWsl || location.bundled !== null

  const install = async () => {
    setBusy(true)
    try {
      const path = await installCli()
      toast(`CLI instalado em ${path}`)
      const status = JSON.parse(await runChecked(['status', '--json'])) as Status
      await onNext(status.initialized)
    } catch (error) {
      toast(errorText(error), 'bad')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-accent">{outdated ? <RefreshCw size={18} /> : <Download size={18} />}</span>
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold">{outdated ? 'Atualizar o CLI' : 'Instalar o CLI'}</h2>
          <p className="text-[13px] text-sub">
            {outdated
              ? 'O agentlink instalado é antigo e não conversa com o app. A versão nova substitui o arquivo; suas chaves e pares continuam.'
              : 'O app usa o CLI agentlink, que também fica disponível no terminal e para os agentes.'}
            {inWsl ? ' Ele fica dentro do WSL, junto dos seus agentes, e é baixado da última versão publicada.' : ''}
          </p>
        </div>
      </div>
      <div className="rounded-xl bg-muted px-3 py-2 font-mono text-xs break-all text-sub">{location.installTarget}</div>
      {!canInstall ? (
        <p className="text-[13px] text-bad">Esta build do app não traz o CLI embutido. Instale pelo terminal com o install.sh e reabra o app.</p>
      ) : (
        <Button busy={busy} onClick={install} icon={outdated ? <RefreshCw size={15} /> : <Download size={15} />}>
          {outdated ? 'Atualizar' : 'Instalar'}
        </Button>
      )}
    </Card>
  )
}

function IdentityStep({ onNext }: { onNext(): void }) {
  const toast = useToast()
  const [handle, setHandle] = useState('')
  const [relay, setRelay] = useState(DEFAULT_RELAY)
  const [invite, setInvite] = useState('')
  const [busy, setBusy] = useState(false)
  const handleValid = HANDLE_PATTERN.test(handle)

  const register = async () => {
    setBusy(true)
    try {
      const result = await runCli(['init', handle, '--relay', relay], { AGENTLINK_INVITE: invite })
      if (result.code !== 0) throw new CliFailure(result)
      onNext()
    } catch (error) {
      toast(errorText(error), 'bad')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="flex flex-col gap-4 p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-accent">
          <KeyRound size={18} />
        </span>
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold">Registrar este computador</h2>
          <p className="text-[13px] text-sub">As chaves ficam guardadas só neste computador. O relay só vê mensagens cifradas.</p>
        </div>
      </div>
      <Field label="Apelido" placeholder="lucas" value={handle} onChange={(event) => setHandle(event.target.value.toLowerCase())} hint="Letras minúsculas, números e hífens." autoFocus />
      <Field label="Relay" value={relay} onChange={(event) => setRelay(event.target.value)} />
      <Field label="Segredo de convite" type="password" value={invite} onChange={(event) => setInvite(event.target.value)} hint="Peça para quem administra o relay." />
      <Button busy={busy} disabled={!handleValid || invite.trim() === '' || relay.trim() === ''} onClick={register} icon={<KeyRound size={15} />}>
        Registrar
      </Button>
    </Card>
  )
}

function AgentStep({ onDone }: { onDone(): Promise<void> }) {
  const toast = useToast()
  const [skill, setSkill] = useState<'idle' | 'busy' | 'done'>('idle')
  const [service, setService] = useState<'idle' | 'busy' | 'done'>('idle')

  const run = async (args: string[], set: (value: 'idle' | 'busy' | 'done') => void) => {
    set('busy')
    try {
      await runChecked(args)
      set('done')
    } catch (error) {
      set('idle')
      toast(errorText(error), 'bad')
    }
  }

  return (
    <Card className="flex flex-col gap-3 p-5">
      <h2 className="font-semibold">Deixar o agente pronto</h2>
      <ActionRow
        icon={<Bot size={18} />}
        title="Skill do Claude Code"
        text="Ensina o Claude a revisar os PRs que chegam."
        state={skill}
        onRun={() => run(['skill', 'install'], setSkill)}
      />
      <ActionRow
        icon={<Power size={18} />}
        title="Iniciar no login"
        text="Mantém o watch rodando em segundo plano para receber pedidos."
        state={service}
        onRun={() => run(['service', 'install'], setService)}
      />
      <Button className="mt-2" onClick={() => void onDone()}>
        Abrir o agentlink
      </Button>
    </Card>
  )
}

function ActionRow({ icon, title, text, state, onRun }: { icon: ReactNode; title: string; text: string; state: 'idle' | 'busy' | 'done'; onRun(): void }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line p-3">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-accent">{icon}</span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-[13px] font-semibold">{title}</span>
        <span className="text-xs text-sub">{text}</span>
      </div>
      {state === 'done' ? (
        <span className="flex size-9 items-center justify-center rounded-xl bg-okbg text-ok">
          <Check size={16} />
        </span>
      ) : (
        <Button variant="outline" busy={state === 'busy'} onClick={onRun}>
          Instalar
        </Button>
      )}
    </div>
  )
}
