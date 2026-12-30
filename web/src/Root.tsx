import { base, here } from './share.ts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ROLES, type RoleName } from '../../core/service.ts'
import { REGIONS } from '../../core/data/world.ts'
import { call, CallError, onEvent, setToken, type AlertList, type Dataset, type LiveStatus, type Session, type ViewModel } from './api.ts'
import { compact, count, dateLabel, ms } from './format.ts'
import { AlertsPage } from './pages/Alerts.tsx'
import { AskPage } from './pages/Ask.tsx'
import { BoardPage } from './pages/Board.tsx'
import { DataPage } from './pages/Data.tsx'
import { SqlPage } from './pages/SqlPage.tsx'
import { Credits, SignIn } from './SignIn.tsx'
import { App, Icon, Kite, Modal, Pop, type AppState, type Page } from './ui.tsx'

const PAGES: { id: Page; label: string }[] = [{ id: 'ask', label: 'Ask' }, { id: 'board', label: 'Board' }, { id: 'alerts', label: 'Alerts' }, { id: 'sql', label: 'SQL' }, { id: 'data', label: 'Data' }]
const pageOf = (): Page => PAGES.find((p) => here() === `/${p.id}`)?.id ?? 'ask'
interface Entered { session: Session; model: ViewModel; key: number }

export function Root() {
  const [me, setMe] = useState<Entered | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null)
  const [datasets, setDatasets] = useState<Dataset[]>([]), [live, setLive] = useState<LiveStatus | null>(null), [about, setAbout] = useState(false)
  const enter = async (role: RoleName, region?: string) => {
    setBusy(true)
    setError(null)
    try {
      const r = await call('session.start', { role, ...(region ? { region } : {}) })
      setToken(r.session.token)
      setDatasets(r.datasets)
      setLive(r.live)
      setMe({ session: r.session, model: r.model, key: performance.now() })
      if (!PAGES.some((p) => here() === `/${p.id}`)) history.replaceState(null, '', base + '/ask')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const leave = () => {
    setToken(null)
    setMe(null)
    history.replaceState(null, '', base + '/')
  }
  return (
    <>
      {me && live ? <Shell key={me.key} me={me} datasets={datasets} setDatasets={setDatasets} live={live} setLive={setLive} onRole={enter} onLeave={leave} onAbout={() => setAbout(true)} /> : <SignIn onEnter={(r, g) => void enter(r, g)} busy={busy} error={error} about={() => setAbout(true)} />}
      {about && <About signedIn={me !== null} canReset={me?.session.can.includes('live') ?? false} onClose={() => setAbout(false)} onReset={() => void call('reset', {}).then(leave, (e: Error) => setError(e.message)).finally(() => setAbout(false))} />}
    </>
  )
}

const STEPS = [
  { id: 'ask', text: 'Ask a question', hint: 'Which countries bring in the most, against last year?' },
  { id: 'refine', text: 'Click part of a chart', hint: 'Every bar, point and country opens the next question.' },
  { id: 'live', text: 'Let live orders in', hint: 'Thousands a second, with totals kept up to date.' },
  { id: 'break', text: 'Break a checkout', hint: 'See whether the alert finds it, and what it blames.' },
  { id: 'role', text: 'Look as a regional manager', hint: 'Same questions, one region, no cost prices.' },
] as const

function Shell({ me, datasets, setDatasets, live, setLive, onRole, onLeave, onAbout }: { me: Entered; datasets: Dataset[]; setDatasets: (d: Dataset[]) => void; live: LiveStatus; setLive: (l: LiveStatus) => void; onRole: (r: RoleName, region?: string) => void; onLeave: () => void; onAbout: () => void }) {
  const [page, setPage] = useState<Page>(pageOf), [tick, setTick] = useState(0), [alerts, setAlerts] = useState<AlertList | null>(null)
  const [note, setNote] = useState<{ text: string; bad: boolean; n: number } | null>(null), [palette, setPalette] = useState(false), [dataset, setDataset] = useState('shop'), [question, setQuestion] = useState<{ q: string; n: number } | null>(null)
  const [done, setDone] = useState<string[]>(() => JSON.parse(sessionStorage.getItem('qk-tour') ?? '[]') as string[]), [tour, setTour] = useState(() => sessionStorage.getItem('qk-tour-off') !== '1')
  const [offline, setOffline] = useState(!navigator.onLine), [model, setModel] = useState(me.model)
  const { session } = me

  const toast = useCallback((text: string, bad = false) => setNote({ text, bad, n: Date.now() }), [])
  useEffect(() => {
    if (!note) return
    const t = setTimeout(() => setNote(null), note.bad ? 7000 : 4000)
    return () => clearTimeout(t)
  }, [note])
  const did = useCallback((s: string) => setDone((d) => {
    if (d.includes(s)) return d
    sessionStorage.setItem('qk-tour', JSON.stringify([...d, s]))
    return [...d, s]
  }), [])
  useEffect(() => {
    if (session.role === 'manager') did('role')
  }, [])
  const go = useCallback((p: Page, search = '') => {
    history.pushState(null, '', base + `/${p}${search}`)
    setPage(p)
    if (search) setDataset('shop')
    scrollTo(0, 0)
  }, [])
  useEffect(() => {
    const back = () => setPage(pageOf())
    const net = () => setOffline(!navigator.onLine)
    addEventListener('popstate', back)
    addEventListener('online', net)
    addEventListener('offline', net)
    return () => {
      removeEventListener('popstate', back)
      removeEventListener('online', net)
      removeEventListener('offline', net)
    }
  }, [])

  const known = useRef<Set<string> | null>(null), checking = useRef(false)
  const check = useCallback(async () => {
    if (checking.current) return
    checking.current = true
    try {
      const a = await call('alerts', {})
      const fresh = known.current ? a.alerts.filter((x) => !known.current!.has(x.id) && x.to > '2026-11-30') : []
      known.current = new Set([...(known.current ?? []), ...a.alerts.map((x) => x.id)])
      setAlerts(a)
      if (fresh[0]) toast(`New alert. ${fresh[0].title}.`)
    } catch {
      // The next check will try again.
    } finally {
      checking.current = false
    }
  }, [])
  useEffect(() => {
    void check()
    return onEvent((e) => {
      if (e.type === 'live') setLive(e.live)
      else if (e.type === 'data') setTick(e.version)
      else void check()
    })
  }, [])
  // Relative dates such as “this month” move with the live clock.
  const month = live.today.slice(0, 7)
  useEffect(() => void (live.added > 0 && call('model', { dataset: 'shop' }).then(setModel, () => {})), [month])

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette((p) => !p)
      } else if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) {
        e.preventDefault()
        if (pageOf() !== 'ask') go('ask')
        setTimeout(() => document.getElementById('q')?.focus(), 30)
      }
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [])

  const unseen = alerts?.alerts.filter((a) => !a.seen).length ?? 0
  const app = useMemo<AppState>(() => ({ session, model, datasets, setDatasets, live, setLive, alerts, setAlerts, can: (c) => session.can.includes(c), go, toast, tick, did }), [session, model, datasets, live, alerts, tick])
  const ask = (q: string) => {
    setQuestion({ q, n: Date.now() })
    if (page !== 'ask') {
      history.pushState(null, '', base + '/ask')
      setPage('ask')
    }
  }
  const show = (id: string) => {
    if (id === 'ask') {
      ask('Fastest growing countries by revenue vs last year')
      did('ask')
    } else if (id === 'refine') ask('Revenue by country this year')
    else if (id === 'live') {
      go('board')
      if (app.can('live')) void call('live.start', { rate: 2500 }).then((l) => { setLive(l); did('live') })
      else toast('A regional manager can’t start live orders. Switch role first.', true)
    } else if (id === 'break') go('alerts')
    else onRole('manager', REGIONS[2])
  }
  const next = STEPS.find((s) => !done.includes(s.id))
  const nav = (cls: string) => <nav className={cls} aria-label="Main">{PAGES.map((p) => <a key={p.id} href={`${base}/${p.id}`} aria-current={page === p.id ? 'page' : undefined} onClick={(e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) return; e.preventDefault(); if (page !== p.id) go(p.id) }}><Icon name={p.id} size={19} /><span>{p.label}</span>{p.id === 'alerts' && unseen > 0 && <b className="badge" aria-label={`${unseen} new`}>{unseen}</b>}</a>)}</nav>

  return (
    <App.Provider value={app}>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top">
        <a className="brand" href={`${base}/ask`} onClick={(e) => { e.preventDefault(); go('ask') }}><Kite /> <span>QueryKite</span></a>
        {nav('nav')}
        <div className="top-right">
          {liveControl()}
          <button type="button" className="icon-btn wide-only" onClick={() => setPalette(true)} aria-label="Search and commands" title="Ctrl K"><kbd>Ctrl K</kbd></button>
          <Theme />
          <button type="button" className="icon-btn" onClick={onAbout} aria-label="How this demo works"><Icon name="help" /></button>
          <Pop label="Role" align="right" className="who" button={<><b>{session.region ?? ROLES[session.role].label}</b><span>{session.region ? 'Manager' : 'All regions'}</span></>}>{(close) => (
            <div className="menu">
              <p className="fine">Look at the same data as someone else.</p>
              {(['founder', 'analyst'] as const).map((r) => <button key={r} type="button" aria-current={session.role === r} onClick={() => { close(); onRole(r) }}>{ROLES[r].label}</button>)}
              {REGIONS.map((g) => <button key={g} type="button" aria-current={session.region === g} onClick={() => { close(); onRole('manager', g) }}>Regional manager, {g}</button>)}
              <hr />
              <button type="button" onClick={onLeave}><Icon name="out" size={15} /> Sign out</button>
            </div>
          )}</Pop>
        </div>
      </header>
      {tour && (
        <section className="tour" aria-label="Things to try">
          <h2>Try</h2>
          <ol>{STEPS.map((s, i) => { const ok = done.includes(s.id); return <li key={s.id} className={ok ? 'ok' : s === next ? 'next' : ''}><button type="button" title={s.hint} onClick={() => show(s.id)}><span className="num">{ok ? <Icon name="check" size={12} /> : i + 1}</span>{s.text}{ok && <span className="sr"> (done)</span>}</button></li> })}</ol>
          <p>{next ? next.hint : 'That is all five. Now ask your own.'}</p>
          <button type="button" className="icon-btn" aria-label="Hide things to try" onClick={() => { setTour(false); sessionStorage.setItem('qk-tour-off', '1') }}><Icon name="close" size={14} /></button>
        </section>
      )}
      {offline && <p className="notice strip" role="status">You are offline. Everything here still works, as the engine runs on this device.</p>}
      <div id="main" tabIndex={-1}>
        {page === 'ask' && <AskPage dataset={dataset} setDataset={setDataset} question={question} onQuestion={() => setQuestion(null)} />}
        {page === 'board' && <BoardPage />}
        {page === 'alerts' && <AlertsPage />}
        {page === 'sql' && <SqlPage />}
        {page === 'data' && <DataPage onAsk={(d) => { setDataset(d); go('ask'); did('ask') }} />}
      </div>
      <footer className="foot"><span>Harbour &amp; Fen is a fictional shop. All orders are sample data.</span><button type="button" className="quiet" onClick={onAbout}>How this demo works</button><Credits /></footer>
      {nav('tabbar')}
      {palette && <Palette onClose={() => setPalette(false)} onAsk={ask} onGo={go} examples={model.examples} />}
      <div className="toasts" role="status">{note && <p key={note.n} className={note.bad ? 'bad' : ''}>{note.text}</p>}</div>
    </App.Provider>
  )

  function liveControl() {
    const start = (rate: number) => void call('live.start', { rate }).then((l) => { setLive(l); did('live') }, (e: Error) => toast(e instanceof CallError ? e.message : 'That did not start.', true))
    const stop = () => void call('live.stop', {}).then(setLive)
    const inside = (
      <div className="live-panel">
        <p className="live-now">{live.running ? <><b>{count(live.perSecond)}</b> orders in the last second</> : live.added ? `Paused after ${count(live.added)} new orders` : 'No live orders yet'}</p>
        {app.can('live') ? <div className="rates" role="group" aria-label="Orders per second">{[500, 2500, 10000].map((r) => <button key={r} type="button" aria-pressed={live.running && live.rate === r} disabled={live.full} onClick={() => start(r)}>{compact(r)}<span>a second</span></button>)}<button type="button" aria-pressed={!live.running} onClick={stop}>Off</button></div> : <p className="fine">Your role can watch but not start live orders.</p>}
        {live.added > 0 && <dl>
          <div><dt>Shop’s clock</dt><dd>{dateLabel(live.today, 'day', true)}</dd></div>
          <div><dt>New orders</dt><dd>{count(live.added)}</dd></div>
          <div><dt>Earlier orders refunded</dt><dd>{count(live.changed)}</dd></div>
          <div><dt>Updating all stored totals</dt><dd>{ms(live.upkeepMs)} per {live.batch} orders</dd></div>
          <div><dt>Rebuilding them instead</dt><dd>{ms(live.rebuildMs)}</dd></div>
        </dl>}
        {live.full && <p className="fine">That is the limit for one visit. Reload to start again.</p>}
        <p className="fine">Orders are generated on this device. The clock runs fast, and they last until you reload.</p>
      </div>
    )
    return <Pop label="Live orders" align="right" className={live.running ? 'live on' : 'live'} button={<><i aria-hidden="true" /><span>{live.running ? `${dateLabel(live.today, 'day')} ${live.today.slice(0, 4)}` : 'Live orders'}</span></>}>{() => inside}</Pop>
  }
}

function Theme() {
  const [t, setT] = useState(document.documentElement.dataset.theme ?? ''), dark = t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
  return <button type="button" className="icon-btn" aria-label={dark ? 'Use light colours' : 'Use dark colours'} onClick={() => {
    const n = dark ? 'light' : 'dark'
    document.documentElement.dataset.theme = n
    try {
      localStorage.setItem('qk-theme', n)
    } catch {
      // Private windows may refuse; the choice then lasts for this visit.
    }
    setT(n)
  }}><Icon name={dark ? 'sun' : 'moon'} /></button>
}

function Palette({ onClose, onAsk, onGo, examples }: { onClose: () => void; onAsk: (q: string) => void; onGo: (p: Page) => void; examples: string[] }) {
  const [q, setQ] = useState(''), [at, setAt] = useState(0)
  const rows = useMemo(() => {
    const s = q.trim().toLowerCase(), hit = (x: string) => x.toLowerCase().includes(s)
    return [...(s ? [{ label: `Ask “${q.trim()}”`, run: () => onAsk(q.trim()) }] : []), ...PAGES.filter((p) => hit(p.label)).map((p) => ({ label: `Go to ${p.label}`, run: () => onGo(p.id) })), ...examples.filter(hit).map((x) => ({ label: x, run: () => onAsk(x) }))]
  }, [q])
  const cur = Math.min(at, rows.length - 1)
  return (
    <Modal title="Commands" onClose={onClose} className="palette">
      <input autoFocus role="combobox" aria-expanded="true" aria-controls="pal" aria-activedescendant={`pal-${cur}`} aria-label="Ask or go to a page" placeholder="Ask a question or go to a page" value={q} onChange={(e) => { setQ(e.target.value); setAt(0) }} onKeyDown={(e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((cur + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length) }
        if (e.key === 'Enter' && rows[cur]) { e.preventDefault(); onClose(); rows[cur].run() }
      }} />
      <ul id="pal" role="listbox" aria-label="Results">{rows.map((r, i) => <li key={r.label} id={`pal-${i}`} role="option" aria-selected={i === cur} onPointerMove={() => setAt(i)} onClick={() => { onClose(); r.run() }}>{r.label}</li>)}</ul>
    </Modal>
  )
}

function About({ signedIn, canReset, onClose, onReset }: { signedIn: boolean; canReset: boolean; onClose: () => void; onReset: () => void }) {
  const [sure, setSure] = useState(false)
  return (
    <Modal title="How this demo works" onClose={onClose}>
      <h2>How this demo works</h2>
      <p>This demo runs the backend in your browser. The repository has the server version: the same code behind an HTTP API on Node.</p>
      <ul>
        <li>On opening, your browser makes about 400,000 orders for Harbour &amp; Fen, a shop that doesn’t exist. The same orders appear on every visit.</li>
        <li>The query engine is written for this project: it stores columns packed, reads SQL, weighs several ways to answer and picks the cheapest. Times shown are measured on your device.</li>
        <li>Questions are read by grammar rules and a word list, not a language model. It knows this data and asks when a word is unclear.</li>
        <li>Roles are enforced inside the engine. Switching role here is open to everyone, so you can compare.</li>
        <li>Boards, imported files and seen alerts are kept in this browser. Imported files never leave it. Live orders are lost on reload.</li>
      </ul>
      <p className="acts">
        <button type="button" className="primary" onClick={onClose}>Close</button>
        {signedIn && (canReset ? (sure ? <><button type="button" className="danger" onClick={onReset}>Yes, delete my boards and files</button><button type="button" className="quiet" onClick={() => setSure(false)}>Keep them</button></> : <button type="button" className="second" onClick={() => setSure(true)}>Reset the demo</button>) : <span className="fine">Switch to founder or analyst to reset the demo.</span>)}
      </p>
      <p className="fine"><Credits /></p>
    </Modal>
  )
}
