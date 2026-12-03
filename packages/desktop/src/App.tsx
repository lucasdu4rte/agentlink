import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { errorText, locateCli, runCli, type CliLocation, type Status } from './cli'
import { Home } from './Home'
import { Onboarding } from './Onboarding'
import { ToastProvider } from './ui'

export type CliState = 'missing' | 'outdated' | 'ready'

interface Boot {
  location: CliLocation
  cli: CliState
  status: Status | null
  error: string | null
}

function looksOutdated(stderr: string): boolean {
  return /unknown option|unexpected argument|--json/i.test(stderr)
}

async function boot(): Promise<Boot> {
  const location = await locateCli()
  if (location.installed === null) return { location, cli: 'missing', status: null, error: null }
  const result = await runCli(['status', '--json'])
  if (result.code !== 0 && looksOutdated(result.stderr)) return { location, cli: 'outdated', status: null, error: null }
  if (result.code !== 0) return { location, cli: 'ready', status: null, error: result.stderr.trim() }
  return { location, cli: 'ready', status: JSON.parse(result.stdout) as Status, error: null }
}

export function App() {
  const [state, setState] = useState<Boot | null>(null)
  const [fatal, setFatal] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      setState(await boot())
    } catch (error) {
      setFatal(errorText(error))
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  return <ToastProvider>{renderScreen(state, fatal, reload)}</ToastProvider>
}

function renderScreen(state: Boot | null, fatal: string | null, reload: () => Promise<void>) {
  if (fatal !== null) return <Centered>{fatal}</Centered>
  if (state === null) {
    return (
      <Centered>
        <Loader2 className="animate-spin text-accent" />
      </Centered>
    )
  }
  const ready = state.cli === 'ready' && state.status?.initialized === true
  if (ready && state.status?.initialized) return <Home initial={state.status} />
  return <Onboarding location={state.location} cli={state.cli} error={state.error} onDone={reload} />
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div data-tauri-drag-region className="flex h-full items-center justify-center p-8 text-center text-sub">
      {children}
    </div>
  )
}
