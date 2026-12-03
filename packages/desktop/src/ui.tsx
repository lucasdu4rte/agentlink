import { Loader2 } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { createContext, useCallback, useContext, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react'

type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'danger'

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-white hover:brightness-110',
  ghost: 'text-sub hover:bg-muted hover:text-fg',
  outline: 'border border-line bg-panel hover:bg-muted',
  danger: 'border border-line bg-panel text-bad hover:bg-badbg',
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  busy?: boolean
  icon?: ReactNode
}

export function Button({ variant = 'primary', busy = false, icon, children, className = '', disabled, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled || busy}
      className={`inline-flex h-9 items-center justify-center gap-2 rounded-xl px-3.5 text-[13px] font-semibold transition active:scale-[.97] ${BUTTON_VARIANTS[variant]} ${className}`}
    >
      {busy ? <Loader2 size={15} className="animate-spin" /> : icon}
      {children}
    </button>
  )
}

export function IconButton({ label, children, className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      {...rest}
      aria-label={label}
      title={label}
      className={`inline-flex size-8 items-center justify-center rounded-lg text-sub transition hover:bg-muted hover:text-fg active:scale-95 ${className}`}
    >
      {children}
    </button>
  )
}

type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'accent'

const CHIP_TONES: Record<Tone, string> = {
  neutral: 'bg-muted text-sub',
  ok: 'bg-okbg text-ok',
  warn: 'bg-warnbg text-warn',
  bad: 'bg-badbg text-bad',
  accent: 'bg-accent/15 text-accent',
}

export function Chip({ tone = 'neutral', icon, children, title }: { tone?: Tone; icon?: ReactNode; children?: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold whitespace-nowrap ${CHIP_TONES[tone]}`}>
      {icon}
      {children}
    </span>
  )
}

const AVATAR_COLORS = ['#6366f1', '#0ea5e9', '#f97316', '#10b981', '#e11d48', '#a855f7', '#eab308']

function colorFor(name: string): string {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!
}

export function Avatar({ name, size = 36 }: { name: string; size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full font-bold text-white"
      style={{ width: size, height: size, background: colorFor(name), fontSize: size * 0.4 }}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-2xl border border-line bg-panel ${className}`}>{children}</div>
}

export function Field({ label, hint, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-semibold text-sub">{label}</span>
      <input
        {...rest}
        className="h-10 rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none transition placeholder:text-sub/60 focus:border-accent"
      />
      {hint === undefined ? null : <span className="text-xs text-sub">{hint}</span>}
    </label>
  )
}

export function Fingerprint({ value }: { value: string }) {
  return (
    <span className="selectable flex flex-wrap gap-1.5">
      {value.split(/[\s-]+/).map((group, index) => (
        <span key={`${index}-${group}`} className="num rounded-md bg-muted px-1.5 py-0.5 text-xs">
          {group}
        </span>
      ))}
    </span>
  )
}

interface Toast {
  id: number
  text: string
  tone: 'ok' | 'bad'
}

const ToastContext = createContext<(text: string, tone?: Toast['tone']) => void>(() => {})

export function useToast() {
  return useContext(ToastContext)
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const push = useCallback((text: string, tone: Toast['tone'] = 'ok') => {
    const id = Date.now() + Math.random()
    setToasts((current) => [...current, { id, text, tone }])
    setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), tone === 'bad' ? 7000 : 3500)
  }, [])
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-96 max-w-[calc(100vw-32px)] flex-col gap-2">
        <AnimatePresence>
          {toasts.map((toast) => (
            <motion.div
              key={toast.id}
              layout
              initial={{ opacity: 0, y: 12, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, scale: 0.97 }}
              className={`selectable pointer-events-auto rounded-xl border border-line px-4 py-3 text-[13px] whitespace-pre-line shadow-lg ${toast.tone === 'bad' ? 'bg-badbg text-bad' : 'bg-panel text-fg'}`}
            >
              {toast.text}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </ToastContext.Provider>
  )
}

export function Modal({ open, onClose, children }: { open: boolean; onClose(): void; children: ReactNode }) {
  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose()
          }}
        >
          <motion.div
            className="w-full max-w-md rounded-2xl border border-line bg-panel p-5 shadow-2xl"
            initial={{ opacity: 0, y: 16, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
          >
            {children}
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string; icon?: ReactNode }[]; onChange(value: T): void }) {
  return (
    <div className="inline-flex rounded-xl bg-muted p-1">
      {options.map((option) => (
        <button
          key={option.value}
          onClick={() => onChange(option.value)}
          className={`relative inline-flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition ${value === option.value ? 'text-fg' : 'text-sub hover:text-fg'}`}
        >
          {value === option.value ? <motion.span layoutId={`seg-${options.map((item) => item.value).join()}`} className="absolute inset-0 rounded-lg bg-panel shadow-sm" transition={{ type: 'spring', stiffness: 500, damping: 38 }} /> : null}
          <span className="relative inline-flex items-center gap-1.5">
            {option.icon}
            {option.label}
          </span>
        </button>
      ))}
    </div>
  )
}
