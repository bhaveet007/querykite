import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { emptyAsk, timeLabel, type Ask, type TimeSpec } from '../../../core/semantic/ask.ts'
import type { ChartKind } from '../../../core/semantic/compile.ts'
import type { Choices, Parsed, Reading } from '../../../core/semantic/parse.ts'
import { UNITS, type Unit } from '../../../core/engine/dates.ts'
import { call, CallError, type RunResult, type ViewModel } from '../api.ts'
import { Chart, Stat, type Pick } from '../chart/Chart.tsx'
import { dateLabel, keyLabel } from '../format.ts'
import { HOME, base, here, linked, pack, unpack, type AskLink } from '../share.ts'
import { Icon, useApp } from '../ui.tsx'
import { Copy, Cost, DataTable, DriverView, Plan, Sql } from './Results.tsx'

const FIRST = 'Revenue by country this year'
const KIND: Record<ChartKind, string> = { stat: 'Figure', bars: 'Bars', columns: 'Columns', line: 'Line', map: 'Map', heat: 'Heat map', scatter: 'Scatter', table: 'Table' }
type View = { q: string; ask: Ask | null; kind: ChartKind | null }

export function AskPage({ dataset, setDataset, question, onQuestion }: { dataset: string; setDataset: (d: string) => void; question: { q: string; n: number } | null; onQuestion: () => void }) {
  const app = useApp()
  const [model, setModel] = useState<ViewModel>(app.model)
  const [text, setText] = useState(''), [asked, setAsked] = useState(''), [parsed, setParsed] = useState<Parsed | null>(null)
  const [res, setRes] = useState<RunResult | null>(null), [kind, setKind] = useState<ChartKind | null>(null)
  const [choices, setChoices] = useState<Choices>({}), [err, setErr] = useState<string | null>(null), [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<'read' | 'sql' | 'plan' | 'table'>('read'), [pick, setPick] = useState<Pick | null>(null), [refined, setRefined] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null), turn = useRef(0), own = dataset === 'shop'

  const run = useCallback(async (v: View, mode: 'push' | 'replace' | 'none', ch: Choices = choices, ds: string = dataset) => {
    const me = ++turn.current
    setBusy(true)
    setErr(null)
    setPick(null)
    try {
      let r: RunResult | null, p: Parsed | null = null
      if (v.ask) r = await call('run', { ask: v.ask, dataset: ds })
      else ({ parsed: p, result: r } = await call('ask', { q: v.q, dataset: ds, choices: ch }))
      if (me !== turn.current) return
      if (p) setParsed(p)
      setRefined(v.ask !== null)
      setAsked(v.q)
      const k = v.kind && r?.charts.includes(v.kind) ? v.kind : null
      setKind(k)
      if (r) setRes(r)
      // Questions about an imported file stay out of the address, as they can hold its contents.
      const link: AskLink = { q: v.q, ...(r ? { a: r.ask } : {}), ...(k ? { k } : {}) }
      const url = ds === 'shop' ? `/ask?r=${HOME}&s=${pack(link)}` : '/ask'
      if (mode === 'push' && ds === 'shop') history.pushState(null, '', base + url)
      else if (mode !== 'none') history.replaceState(null, '', base + url)
    } catch (e) {
      if (me === turn.current) setErr(e instanceof Error ? e.message : 'That did not work.')
    } finally {
      if (me === turn.current) setBusy(false)
    }
  }, [choices, dataset])

  const open = useCallback((first: boolean) => {
    const l = unpack<AskLink>(linked()), q = typeof l?.q === 'string' ? l.q.slice(0, 400) : first ? FIRST : ''
    setText(q)
    void run({ q, ask: l?.a ?? null, kind: l?.k ?? null }, l ? 'none' : 'replace', {}, 'shop').catch(() => {})
    if (l?.a) void call('ask', { q, dataset: 'shop', choices: {} }).then((x) => setParsed(x.parsed.ok ? x.parsed : null), () => {})
  }, [run])
  useEffect(() => {
    if (question) return
    if (own) open(true)
    else void load(dataset)
    const back = () => here() === '/ask' && open(true)
    addEventListener('popstate', back)
    return () => removeEventListener('popstate', back)
  }, [])
  // A question sent from elsewhere: the command palette or the tour.
  useEffect(() => {
    if (!question) return
    const go = async () => {
      if (dataset !== 'shop') {
        setDataset('shop')
        setModel(app.model)
      }
      setText(question.q)
      await run({ q: question.q, ask: null, kind: null }, 'push', choices, 'shop')
      onQuestion()
    }
    void go()
  }, [question?.n])

  async function load(ds: string) {
    setDataset(ds)
    const m = ds === 'shop' ? app.model : await call('model', { dataset: ds })
    setModel(m)
    setRes(null)
    const q = ds === 'shop' ? FIRST : m.examples[0]!
    setText(q)
    setChoices({})
    await run({ q, ask: null, kind: null }, 'replace', {}, ds)
  }

  // Keep the answer current while orders stream in.
  const last = useRef(0), waiting = useRef(false)
  useEffect(() => {
    if (!res || !own || busy || waiting.current || app.tick === 0) return
    const wait = Math.max(0, 260 - (performance.now() - last.current))
    waiting.current = true
    setTimeout(() => {
      const me = turn.current
      call('run', { ask: res.ask, dataset: 'shop' }).then((r) => {
        if (me === turn.current) setRes(r)
      }, () => {}).finally(() => {
        last.current = performance.now()
        waiting.current = false
      })
    }, wait)
  }, [app.tick])

  const ask = (q: string) => {
    if (!q.trim()) return input.current?.focus()
    setText(q)
    void run({ q, ask: null, kind: null }, 'push')
    app.did('ask')
  }
  const refine = (a: Partial<Ask>, k: ChartKind | null = null) => {
    if (!res) return
    void run({ q: asked, ask: { ...res.ask, ...a }, kind: k }, 'push')
    app.did('refine')
  }
  const unsure = parsed && !parsed.ok ? parsed : null
  const shown = kind ?? res?.charts[0] ?? 'table'
  const wide = res && (shown === 'map' ? 520 : shown === 'line' || shown === 'columns' || shown === 'scatter' ? 420 : 380)

  return (
    <main className="ask">
      <form className="askbar" onSubmit={(e) => { e.preventDefault(); ask(text) }}>
        <label htmlFor="q" className="sr">Your question</label>
        <textarea id="q" ref={input} rows={1} value={text} placeholder="Ask about orders, revenue, refunds…" enterKeyHint="go" autoComplete="off" onChange={(e) => setText(e.target.value.replaceAll('\n', ' '))} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); ask(text) } }} />
        <button type="submit" className="primary" disabled={busy && !res}>Ask</button>
      </form>
      <div className="under">
        {app.datasets.length > 1 && (
          <label className="choice"><span className="sr">Data to ask about</span><select value={dataset} onChange={(e) => void load(e.target.value)}>{app.datasets.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}</select></label>
        )}
        <ul className="ideas" aria-label="Questions to try">{model.examples.map((x) => <li key={x}><button type="button" onClick={() => ask(x)}>{x}</button></li>)}</ul>
      </div>

      {err && <p className="problem" role="alert">{err} <button type="button" className="quiet" onClick={() => ask(text)}>Try again</button></p>}

      {unsure ? (
        <section className="plate unsure" aria-live="polite">
          <p className="echo"><Echo q={asked} readings={unsure.readings} mark={unsure.unclear} /></p>
          <h2>{unsure.message}</h2>
          {unsure.unclear && (
            <ul className="options">
              {unsure.unclear.options.map((o) => (
                <li key={o.value}><button type="button" onClick={() => {
                  const next = { ...choices, [unsure.unclear!.key]: o.value }
                  setChoices(next)
                  void run({ q: asked, ask: null, kind: null }, 'push', next)
                }}><b>{o.label}</b><span>{o.detail}</span></button></li>
              ))}
            </ul>
          )}
          <p className="fine">Your answer is remembered until you reload. You can also reword the question.</p>
        </section>
      ) : res ? (
        <div className={busy ? 'answer busy' : 'answer'}>
          <section className="plate" aria-label="Answer">
            <header className="plate-head">
              <h1>{res.title}</h1>
              <div className="kinds" role="group" aria-label="Chart type">
                {!res.ask.why && res.charts.map((k) => <button key={k} type="button" aria-pressed={k === shown} title={KIND[k]} aria-label={KIND[k]} onClick={() => { setKind(k); setPick(null); if (own) history.replaceState(null, '', base + `/ask?r=${HOME}&s=${pack({ q: asked, a: res.ask, k })}`) }}><Icon name={k} /></button>)}
              </div>
            </header>
            <Controls a={res.ask} m={model} onChange={refine} />
            {res.ask.why && res.drivers ? <DriverView d={res.drivers} model={model} onPick={(dim, v) => refine({ filters: [...res.ask.filters.filter((f) => f.dim !== dim), { dim, values: [v], not: false }] })} />
              : shown === 'table' ? <DataTable data={res.table} />
              : shown === 'stat' ? <Stat big value={res.points[0]?.values[0] ?? null} before={res.points[0]?.before[0] ?? null} ask={res.ask} model={model} spark={res.spark} />
              : (
                <Chart kind={shown} points={res.points} ask={res.ask} model={model} label={res.title} height={wide!} grow live={app.live.running} onPick={setPick}>
                  {pick && <Refine pick={pick} a={res.ask} m={model} onClose={() => setPick(null)} onRefine={refine} />}
                </Chart>
              )}
            {res.notes.length > 0 && <p className="fine">{res.notes.join(' ')}</p>}
            <footer className="plate-foot">
              <Cost s={res.stats} />
              <span className="acts">
                {own && <Copy text={location.href} label="Copy link" />}
                {own && app.can('board') && !res.ask.why && <button type="button" className="quiet" onClick={() => void addTile(res, kind).then(() => app.toast('Added to your board.'), (e: unknown) => app.toast(e instanceof CallError ? e.message : 'That did not save.', true))}>Add to board</button>}
              </span>
            </footer>
          </section>
          <aside className="side">
            <div className="tabs" role="tablist" aria-label="Details">
              {([['read', 'How I read it'], ['sql', 'SQL'], ['plan', 'Plan'], ['table', 'Rows']] as const).map(([k, l]) => <button key={k} type="button" role="tab" id={`t-${k}`} aria-selected={tab === k} aria-controls="t-panel" onClick={() => setTab(k)}>{l}</button>)}
            </div>
            <div role="tabpanel" id="t-panel" aria-labelledby={`t-${tab}`}>
              {tab === 'read' && <Read q={asked} parsed={parsed} refined={refined} a={res.ask} m={model} choices={choices} onForget={(k) => { const { [k]: _, ...rest } = choices; setChoices(rest); void run({ q: asked, ask: null, kind: null }, 'push', rest) }} />}
              {tab === 'sql' && <><pre className="sql"><code><Sql text={res.stats.sql} /></code></pre><p className="acts"><Copy text={res.stats.sql} label="Copy SQL" /><button type="button" className="quiet" onClick={() => { sessionStorage.setItem('qk-sql', res.stats.sql); app.go('sql') }}>Open in SQL editor</button></p></>}
              {tab === 'plan' && <Plan s={res.stats} />}
              {tab === 'table' && <DataTable data={res.table} limit={60} />}
            </div>
          </aside>
        </div>
      ) : !err && <div className="plate wait" aria-busy="true" />}
    </main>
  )
}

async function addTile(r: RunResult, kind: ChartKind | null) {
  const b = await call('board.get', {}), k = kind ?? r.charts[0]!
  await call('board.save', { board: { tiles: [...b.tiles, { id: `q${Date.now().toString(36)}`, ask: r.ask, kind: k, w: k === 'stat' ? 3 : k === 'line' || k === 'heat' ? 7 : k === 'map' ? 5 : 4, h: k === 'map' ? 2 : 1 }] } })
}

/** The question with each understood phrase underlined. */
function Echo({ q, readings, mark }: { q: string; readings: Reading[]; mark?: { from: number; to: number } | null }) {
  const cuts = [...readings.map((r) => ({ from: r.from, to: r.to, cls: r.kind, title: r.as })), ...(mark && mark.to - mark.from < q.length ? [{ from: mark.from, to: mark.to, cls: 'unknown', title: '' }] : [])].sort((a, b) => a.from - b.from)
  const out: ReactNode[] = []
  let at = 0
  cuts.forEach((c, i) => {
    if (c.from < at) return
    out.push(q.slice(at, c.from), <mark key={i} className={c.cls} title={c.title}>{q.slice(c.from, c.to)}</mark>)
    at = c.to
  })
  return <>{out}{q.slice(at)}</>
}

function Read({ q, parsed, refined, a, m, choices, onForget }: { q: string; parsed: Parsed | null; refined: boolean; a: Ask; m: ViewModel; choices: Choices; onForget: (k: string) => void }) {
  const metric = (id: string) => m.metrics.find((x) => x.id === id)!
  return (
    <div className="read">
      {q && <p className="echo small"><Echo q={q} readings={parsed?.readings ?? []} /></p>}
      {parsed && <dl>{parsed.readings.map((r, i) => <div key={i} className={r.kind}><dt>{r.text}</dt><dd>{r.as}</dd></div>)}</dl>}
      {parsed?.ok && parsed.assumed.map((s) => <p key={s} className="assumed">{s}</p>)}
      {refined && <p className="assumed">You have refined the chart since typing this. The controls above it show where it stands.</p>}
      <h4>How it is worked out</h4>
      <dl className="defs">{a.metrics.map((id) => <div key={id}><dt>{metric(id).label}</dt><dd>{metric(id).about}</dd></div>)}</dl>
      {Object.keys(choices).length > 0 && <><h4>Your earlier answers</h4><ul className="plain">{Object.entries(choices).map(([k, v]) => <li key={k}>“{k.replace(/^\w+:/, '')}” means {v ? (m.metrics.find((x) => x.id === v)?.label ?? v) : 'nothing'} <button type="button" className="quiet" onClick={() => onForget(k)}>Forget</button></li>)}</ul></>}
      <p className="fine">Questions are read with a word list and grammar rules written for this data, not a language model. When a word is unclear, it asks.</p>
    </div>
  )
}

const TIMES: [string, TimeSpec | null][] = [['All time', null], ['This month', { k: 'this', unit: 'month' }], ['Last month', { k: 'prev', unit: 'month' }], ['Last 7 days', { k: 'last', n: 7, unit: 'day' }], ['Last 30 days', { k: 'last', n: 30, unit: 'day' }], ['Last 90 days', { k: 'last', n: 90, unit: 'day' }], ['This year', { k: 'this', unit: 'year' }], ['Last year', { k: 'prev', unit: 'year' }]]

/** The question as a row of controls, so any part can be changed without retyping. */
function Controls({ a, m, onChange }: { a: Ask; m: ViewModel; onChange: (a: Partial<Ask>) => void }) {
  const tk = JSON.stringify(a.time), known = TIMES.some(([, t]) => JSON.stringify(t) === tk)
  const dims = [...(m.date ? [{ value: 'time', label: a.grain }] : []), ...m.dims.map((d) => ({ value: d.id, label: d.label.toLowerCase() }))]
  const setDim = (i: number, v: string) => {
    const next = [...a.dims]
    if (v) next[i] = v
    else next.splice(i, 1)
    const uniq = [...new Set(next)]
    onChange({ dims: uniq, per: a.per && uniq.includes(a.per) && uniq.length === 2 ? a.per : null, calc: a.calc === 'share' || uniq.includes('time') ? a.calc : null, limit: null, sort: null, having: null, ...(uniq.length === 2 ? { metrics: a.metrics.slice(0, 1) } : {}) })
  }
  const sel = (label: string, value: string, options: { value: string; label: string }[], f: (v: string) => void, cls = '') => (
    <label className={`ctl ${cls}`}><span className="sr">{label}</span><select value={value} onChange={(e) => f(e.target.value)}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
  )
  return (
    <div className="controls">
      {sel('Measure', a.metrics[0]!, m.metrics.map((x) => ({ value: x.id, label: x.label })), (v) => onChange({ metrics: [v, ...a.metrics.slice(1).filter((x) => x !== v)] }), 'strong')}
      {a.metrics.slice(1).map((id) => <button key={id} type="button" className="chip" onClick={() => onChange({ metrics: a.metrics.filter((x) => x !== id) })}>and {m.metrics.find((x) => x.id === id)!.label.toLowerCase()} <Icon name="close" size={11} /><span className="sr">Remove</span></button>)}
      {!a.why && <>
        <span>by</span>
        {sel('Group by', a.dims[0] ?? '', [{ value: '', label: 'nothing' }, ...dims], (v) => setDim(0, v))}
        {a.dims.length > 0 && <><span>and</span>{sel('Then by', a.dims[1] ?? '', [{ value: '', label: 'nothing' }, ...dims.filter((d) => d.value !== a.dims[0])], (v) => setDim(1, v))}</>}
        {a.dims.includes('time') && <><span>per</span>{sel('Time step', a.grain, UNITS.map((u) => ({ value: u, label: u })), (v) => onChange({ grain: v as Unit }))}</>}
      </>}
      {m.date && sel('Period', known ? tk : 'custom', [...TIMES.map(([l, t]) => ({ value: JSON.stringify(t), label: l })), ...(known ? [] : [{ value: 'custom', label: timeLabel(a.time) }])], (v) => v !== 'custom' && onChange({ time: JSON.parse(v) as TimeSpec | null }))}
      {m.date && sel('Compare', a.compare ?? '', [...(a.why ? [] : [{ value: '', label: 'no comparison' }]), { value: 'previous', label: 'vs period before' }, { value: 'year', label: 'vs year earlier' }], (v) => onChange({ compare: (v || null) as Ask['compare'], ...(v && !a.time ? { time: { k: 'this', unit: 'year' } as TimeSpec } : {}) }))}
      {a.filters.map((f) => {
        const d = m.dims.find((x) => x.id === f.dim)!, vs = f.values.map((v) => d.names?.[v] ?? v)
        return <button key={f.dim + String(f.not)} type="button" className="chip filter" onClick={() => onChange({ filters: a.filters.filter((x) => x !== f) })}>{f.not ? 'not ' : 'only '}{vs.length > 2 ? `${vs.length} ${d.plural}` : vs.join(' and ')} <Icon name="close" size={11} /><span className="sr">Remove filter</span></button>
      })}
      {a.each && <button type="button" className="chip filter" onClick={() => onChange({ each: null })}>orders {a.each.op} {a.each.value} <Icon name="close" size={11} /><span className="sr">Remove filter</span></button>}
      {a.having && <button type="button" className="chip filter" onClick={() => onChange({ having: null })}>groups {a.having.op} {a.having.value} <Icon name="close" size={11} /><span className="sr">Remove filter</span></button>}
      {a.limit && <button type="button" className="chip" onClick={() => onChange({ limit: null, per: null, sort: null })}>{a.sort === 'least' ? 'lowest' : 'top'} {a.limit} <Icon name="close" size={11} /><span className="sr">Show all</span></button>}
    </div>
  )
}

/** What can be done with the bar, hexagon or point that was clicked. */
function Refine({ pick, a, m, onClose, onRefine }: { pick: Pick; a: Ask; m: ViewModel; onClose: () => void; onRefine: (a: Partial<Ask>, k?: ChartKind | null) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.querySelector('button')?.focus({ preventScroll: true })
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    const out = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose()
    document.addEventListener('keydown', esc)
    const t = setTimeout(() => document.addEventListener('pointerdown', out))
    return () => {
      clearTimeout(t)
      document.removeEventListener('keydown', esc)
      document.removeEventListener('pointerdown', out)
    }
  }, [])
  const acts: { label: string; do: Partial<Ask> }[] = []
  a.dims.forEach((id, i) => {
    const key = pick.point.keys[i]!
    if (id === 'time') {
      const to = after(key, a.grain), finer: Record<Unit, Unit> = { year: 'month', quarter: 'month', month: 'day', week: 'day', day: 'day' }
      const time: TimeSpec = { k: 'abs', from: key, to }
      if (a.grain !== 'day') acts.push({ label: `Zoom into ${dateLabel(key, a.grain, true)} by ${finer[a.grain]}`, do: { time, grain: finer[a.grain], compare: null } })
      acts.push({ label: `What changed in ${dateLabel(key, a.grain, true)}?`, do: { time, why: true, compare: 'previous', dims: [], calc: null, limit: null, per: null, having: null, sort: null } })
      return
    }
    if (key === '(blank)') return
    const d = m.dims.find((x) => x.id === id)!, name = keyLabel(m, id, key, a.grain), rest = a.filters.filter((f) => f.dim !== id), only = [...rest, { dim: id, values: [key], not: false }]
    const others = a.dims.filter((x) => x !== id)
    const clean = { limit: null, per: null, having: null, sort: null, calc: null } as const
    const down = d.drill && !a.dims.includes(d.drill) && m.dims.some((x) => x.id === d.drill) ? m.dims.find((x) => x.id === d.drill)! : null
    if (down) acts.push({ label: `Break ${name} down by ${down.label.toLowerCase()}`, do: { ...clean, filters: only, dims: [down.id, ...others].slice(0, 2) } })
    if (m.date && !a.dims.includes('time')) acts.push({ label: `${name} over time`, do: { ...clean, filters: only, dims: ['time'], grain: 'month', compare: null } })
    if (others.length) acts.push({ label: `Only ${name}`, do: { ...clean, filters: only, dims: others } })
    const out = a.filters.find((f) => f.dim === id && f.not)
    acts.push({ label: `Leave out ${name}`, do: { filters: [...a.filters.filter((f) => f !== out), { dim: id, values: [...(out?.values ?? []), key], not: true }] } })
  })
  return (
    <div ref={ref} className="refine" role="dialog" aria-label="Refine" style={{ left: `clamp(0px, ${pick.x - 110}px, calc(100% - 250px))`, top: Math.max(0, pick.y + 8) }}>
      <p>{pick.point.keys.map((k, i) => keyLabel(m, a.dims[i]!, k, a.grain, true)).join(' · ')}</p>
      {acts.map((x) => <button key={x.label} type="button" onClick={() => onRefine(x.do)}>{x.label}</button>)}
    </div>
  )
}
function after(iso: string, g: Unit): string {
  const d = new Date(`${iso}T00:00:00Z`)
  if (g === 'day') d.setUTCDate(d.getUTCDate() + 1)
  else if (g === 'week') d.setUTCDate(d.getUTCDate() + 7)
  else d.setUTCMonth(d.getUTCMonth() + ({ month: 1, quarter: 3, year: 12 } as Record<string, number>)[g]!)
  return d.toISOString().slice(0, 10)
}
export { emptyAsk }
