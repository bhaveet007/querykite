import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AlertList, Can, Dataset, LiveStatus, Session, ViewModel } from './api.ts'

export type Page = 'ask' | 'board' | 'alerts' | 'sql' | 'data'
export interface AppState {
  session: Session
  model: ViewModel
  datasets: Dataset[]
  setDatasets: (d: Dataset[]) => void
  live: LiveStatus
  setLive: (l: LiveStatus) => void
  alerts: AlertList | null
  setAlerts: (a: AlertList) => void
  can: (c: Can) => boolean
  go: (p: Page, search?: string) => void
  toast: (s: string, bad?: boolean) => void
  /** Goes up as live orders arrive. */
  tick: number
  /** Tells the tour that something was done. */
  did: (step: string) => void
}
export const App = createContext<AppState>(null as never)
export const useApp = () => useContext(App)

const PATHS: Record<string, string> = {
  ask: 'M3 5h18v11H9l-5 4v-4H3z', board: 'M3 4h8v9H3zM13 4h8v5h-8zM13 11h8v9h-8zM3 15h8v5H3z', alerts: 'M12 3l9 17H3zM12 10v4M12 17v.5', sql: 'M4 6l5 6-5 6M12 18h8', data: 'M4 6c0-4 16-4 16 0s-16 4-16 0zM4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0',
  play: 'M7 4l13 8-13 8z', pause: 'M7 4h3v16H7zM14 4h3v16h-3z', close: 'M5 5l14 14M19 5L5 19', sun: 'M12 7a5 5 0 100 10 5 5 0 000-10zM12 1v3M12 20v3M1 12h3M20 12h3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1', moon: 'M20 14A8.5 8.5 0 119.5 4 7 7 0 0020 14z',
  help: 'M9 9a3 3 0 116 0c0 2-3 2.5-3 5M12 18v.5', link: 'M10 14a4 4 0 006 0l4-4a4 4 0 00-6-6l-1.500 1.500M14 10a4 4 0 00-6 0l-4 4a4 4 0 006 6l1.500-1.500', grip: 'M9 5v.01M9 12v.01M9 19v.01M15 5v.01M15 12v.01M15 19v.01', plus: 'M12 5v14M5 12h14', back: 'M10 6l-6 6 6 6M4 12h16', check: 'M4 12l5 6L20 6', file: 'M6 2h9l5 5v15H6zM15 2v5h5', bolt: 'M13 2L4 14h7l-1 8 9-12h-7z', out: 'M10 4H4v16h6M9 12h11M16 8l4 4-4 4',
  bars: 'M4 5h14M4 12h9M4 19h16', columns: 'M5 20V10M12 20V4M19 20v-7', line: 'M3 17l6-7 5 4 7-9', map: 'M12 3l7.500 4.500v9L12 21l-7.500-4.500v-9z', heat: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z', scatter: 'M6 17v.01M10 11v.01M15 14v.01M18 6v.01M4 21h17M4 3v18', table: 'M3 5h18v14H3zM3 10h18M9 5v14', stat: 'M6 18L9 6M13 18l3-12M5 10h13M4 15h13',
}
export function Icon({ name, size = 18 }: { name: keyof typeof PATHS | string; size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={['grip', 'scatter'].includes(name) ? 3 : 1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>
}
export function Kite({ size = 26 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true"><path d="M20 2 30 12 14 22z" fill="var(--s1)" /><path d="M20 2 10 9l4 13z" fill="var(--s2)" /><path d="M14 22c-1 5-5 3-6 5s-3 3-6 3" fill="none" stroke="var(--ink-2)" strokeWidth="2" strokeLinecap="round" /></svg>
}

/** A panel that opens from a button and closes on Escape or a click elsewhere. */
export function Pop({ label, button, children, className = '', align = 'left' }: { label: string; button: ReactNode; children: (close: () => void) => ReactNode; className?: string; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const out = (e: globalThis.PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      btn.current?.focus()
    }
    document.addEventListener('pointerdown', out)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', out)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  return (
    <div className={`pop ${className}`} ref={ref}>
      <button ref={btn} type="button" className="pop-btn" aria-expanded={open} aria-label={label} onClick={() => setOpen(!open)}>{button}</button>
      {open && <div className={`pop-panel ${align}`} role="dialog" aria-label={label}>{children(() => setOpen(false))}</div>}
    </div>
  )
}

export function Modal({ title, onClose, children, className = '' }: { title: string; onClose: () => void; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    if (!d.open) d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog ref={ref} className={`modal ${className}`} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose() }} onClick={(e) => e.target === ref.current && onClose()}>
      <div className="modal-in">{children}</div>
    </dialog>
  )
}

export function Choice<T extends string>({ label, value, options, onChange, className = '' }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; className?: string }) {
  return (
    <label className={`choice ${className}`}>
      <span className="sr">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
    </label>
  )
}

export function useDebounced(f: () => void, ms: number, deps: unknown[]) {
  useEffect(() => {
    const t = setTimeout(f, ms)
    return () => clearTimeout(t)
  }, deps)
}
