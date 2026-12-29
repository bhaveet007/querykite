import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import type { Ask } from '../../../core/semantic/ask.ts'
import type { ChartKind, Point } from '../../../core/semantic/compile.ts'
import type { ViewModel } from '../api.ts'
import { change, full, keyLabel, short } from '../format.ts'
import { formatOf, layout, valueOf, type Legend } from './layout.ts'
import { Lines, Marks } from './morph.tsx'

export interface Pick {
  point: Point
  x: number
  y: number
}
interface Props {
  kind: ChartKind
  points: Point[]
  ask: Ask
  model: ViewModel
  label: string
  height: number
  grow?: boolean
  live?: boolean
  picked?: { dim: string; values: string[] } | null
  onPick?: (p: Pick) => void
  children?: ReactNode
}

export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null), [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const o = new ResizeObserver(([e]) => setW(Math.floor(e!.contentRect.width)))
    o.observe(el)
    return () => o.disconnect()
  }, [])
  return [ref, w]
}

export function Chart(p: Props) {
  const [box, width] = useWidth<HTMLDivElement>()
  const help = useId()
  const [ready, setReady] = useState(false)
  useEffect(() => void document.fonts.ready.then(() => setReady(true)), [])
  const [at, setAt] = useState<number | null>(null)
  const { kind, points, ask, model, height, grow = false, picked = null } = p
  const L = useMemo(() => (width > 0 && points.length ? layout({ kind, points, ask, model, width, height, grow, picked }) : null), [kind, points, ask, model, width, height, grow, picked, ready])
  // A quick step while data streams in, a full move when the question changes.
  const seen = useRef<string>('')
  const shape = `${kind}${JSON.stringify(ask)}${width}`
  const ms = p.live && seen.current === shape ? 180 : 620
  useEffect(() => void (seen.current = shape), [shape])
  useEffect(() => setAt(null), [shape])

  if (!L) return <div ref={box} className="chart" style={{ minHeight: height }}>{width > 0 && <p className="empty">Nothing matches. Remove a filter or widen the dates.</p>}</div>

  // With a crosshair, “at” is a stop along x. Otherwise it is a mark.
  const stops = L.stops, marks = L.marks.filter((m) => m.at >= 0 && m.hit[2] > 0)
  const items = stops ? stops.length : marks.length
  const cur = at !== null && at < items ? at : null
  const stop = stops && cur !== null ? stops[cur]! : null, mark = !stops && cur !== null ? marks[cur]! : null
  const list = stop ? stop.at.map((i) => points[i]!) : mark ? [points[mark.at]!] : []
  const lead = stop ? [...list].sort((x, y) => (valueOf(y, ask) ?? 0) - (valueOf(x, ask) ?? 0)) : list
  const tipX = stop ? stop.x : (mark?.tip[0] ?? 0), tipY = stop ? L.plot[1] : (mark?.tip[1] ?? 0)

  const find = (e: PointerEvent): number | null => {
    const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top
    if (stops) {
      if (y > L.plot[3] + 26) return null
      let best = 0
      stops.forEach((s, i) => Math.abs(s.x - x) < Math.abs(stops[best]!.x - x) && (best = i))
      return best
    }
    let best: number | null = null, d = Infinity
    marks.forEach((m, i) => {
      const [hx, hy, hw, hh] = m.hit
      if (x < hx || x > hx + hw || y < hy || y > hy + hh) return
      const q = (hx + hw / 2 - x) ** 2 + (hy + hh / 2 - y) ** 2
      if (q < d) {
        d = q
        best = i
      }
    })
    return best
  }
  const pick = (i: number | null, y?: number) => {
    if (i === null || !p.onPick) return
    if (stops) {
      const s = stops[i]!, near = s.at.map((j) => points[j]!)
      if (!near.length) return
      // On several lines, take the one closest to the pointer.
      const line = y === undefined || near.length === 1 ? near[0]! : near.reduce((a, b) => (gap(b, s.x, y) < gap(a, s.x, y) ? b : a))
      p.onPick({ point: line, x: s.x, y: y ?? L.plot[1] })
    } else p.onPick({ point: points[marks[i]!.at]!, x: marks[i]!.tip[0], y: marks[i]!.tip[1] })
  }
  const gap = (q: Point, x: number, y: number) => {
    const si = ask.dims.length > 1 ? 1 - Math.max(0, ask.dims.indexOf('time')) : -1
    const l = L.lines.find((k) => k.id === (si < 0 ? 'all' : q.keys[si])), hit = l?.pts.find((t) => Math.abs(t[0] - x) < 0.5)
    return hit ? Math.abs(hit[1] - y) : Infinity
  }
  const key = (e: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    if (step) {
      e.preventDefault()
      setAt((c) => (c === null ? (step > 0 ? 0 : items - 1) : Math.max(0, Math.min(items - 1, c + step))))
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      setAt(e.key === 'Home' ? 0 : items - 1)
    } else if ((e.key === 'Enter' || e.key === ' ') && cur !== null) {
      e.preventDefault()
      pick(cur)
    } else if (e.key === 'Escape') setAt(null)
  }

  return (
    <div ref={box} className="chart">
      <div className="stage" style={{ height: L.height }}>
        <svg width={L.width} height={L.height} role="group" tabIndex={0} aria-label={`${p.label}. ${kindName(kind)} with ${items} ${stops ? 'steps' : 'marks'}.`} aria-describedby={help} className={p.onPick ? 'can-pick' : ''}
          onPointerMove={(e) => setAt(find(e))} onPointerDown={(e) => setAt(find(e))} onPointerLeave={(e) => e.pointerType === 'mouse' && setAt(null)}
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); pick(find(e as unknown as PointerEvent), e.clientY - r.top) }} onKeyDown={key} onBlur={() => setAt(null)}>
          <g className="rules">{L.rules.filter((r) => r.cls !== 'was').map((r, i) => <line key={i} x1={r.x1} x2={r.x2} y1={r.y1} y2={r.y2} className={r.cls} />)}</g>
          {stop && <line className="cross" x1={stop.x} x2={stop.x} y1={L.plot[1]} y2={L.plot[3]} />}
          <Lines lines={L.lines} ms={ms} />
          <Marks marks={L.marks} active={mark ? mark.at : -1} ms={ms} />
          {stop && L.lines.map((l) => { const q = l.pts.find((t) => Math.abs(t[0] - stop.x) < 0.5); return q && <circle key={l.id} className="here" cx={q[0]} cy={q[1]} r={4.5} style={{ fill: l.color }} /> })}
          <g>{L.rules.filter((r) => r.cls === 'was').map((r, i) => <line key={i} x1={r.x1} x2={r.x2} y1={r.y1} y2={r.y2} className="was" />)}</g>
          <g className="labels" aria-hidden="true">
            {L.labels.map((l) => <text key={l.id} className={l.cls} textAnchor={l.anchor ?? 'start'} style={{ transform: `translate(${l.x}px, ${l.y}px)${l.rotate ? ` rotate(${l.rotate}deg)` : ''}` }}>{l.text}{l.full && l.full !== l.text && <title>{l.full}</title>}</text>)}
          </g>
        </svg>
        {cur !== null && list.length > 0 && (
          <div className="tip" style={{ left: Math.max(0, Math.min(L.width, tipX)), top: Math.max(0, tipY), transform: `translate(${tipX > L.width * 0.62 ? 'calc(-100% - 12px)' : '12px'}, ${stop ? '0' : tipY < 70 ? '8px' : 'calc(-100% - 4px)'})` }}>
            <Tip points={lead.slice(0, 8)} ask={ask} model={model} colors={L.lines} shared={stop?.key ?? null} />
          </div>
        )}
        {p.children}
      </div>
      <LegendRow legends={L.legend} hidden={L.hidden} />
      <p id={help} className="sr">Use the arrow keys to move through the chart{p.onPick ? ' and Enter to refine' : ''}.</p>
      <p className="sr" aria-live="polite">{cur !== null && lead.map((q) => say(q, ask, model)).join('; ')}</p>
    </div>
  )
}

const kindName = (k: ChartKind) => ({ stat: 'Single figure', bars: 'Bar chart', columns: 'Column chart', line: 'Line chart', map: 'Hexagon map', heat: 'Heat map', scatter: 'Scatter chart', table: 'Table' })[k]
const say = (q: Point, a: Ask, m: ViewModel) => `${q.keys.map((k, i) => keyLabel(m, a.dims[i]!, k, a.grain, true)).join(', ')}: ${full(valueOf(q, a), formatOf(a, m))}`

function Tip({ points, ask, model, colors, shared }: { points: Point[]; ask: Ask; model: ViewModel; colors: { id: string; color: string }[]; shared: string | null }) {
  const f = formatOf(ask, model), ti = ask.dims.indexOf('time'), si = shared !== null && ask.dims.length > 1 ? 1 - Math.max(0, ti) : -1
  const metric = (i: number) => model.metrics.find((x) => x.id === ask.metrics[i])!
  if (si >= 0)
    return (
      <>
        <p className="tip-head">{keyLabel(model, ask.dims[1 - si]!, shared!, ask.grain, true)}</p>
        {points.map((q) => <p key={q.keys[si]} className="tip-row"><i style={{ background: colors.find((c) => c.id === q.keys[si])?.color }} /><b>{full(valueOf(q, ask), f)}</b> <span>{keyLabel(model, ask.dims[si]!, q.keys[si]!, ask.grain)}</span></p>)}
      </>
    )
  const q = points[0]!, d = change(q.values[0] ?? null, q.before[0] ?? null)
  return (
    <>
      <p className="tip-head">{q.keys.map((k, i) => keyLabel(model, ask.dims[i]!, k, ask.grain, true)).join(' · ')}</p>
      <p className="tip-row"><b>{full(valueOf(q, ask), f)}</b> <span>{ask.calc === 'share' ? `of ${metric(0).label.toLowerCase()}` : metric(0).label.toLowerCase()}</span></p>
      {ask.calc && q.values[0] != null && <p className="tip-row"><b>{full(q.values[0], metric(0).format)}</b> <span>{metric(0).label.toLowerCase()}</span></p>}
      {q.values.slice(1).map((v, i) => <p key={i} className="tip-row"><b>{full(v, metric(i + 1).format)}</b> <span>{metric(i + 1).label.toLowerCase()}</span></p>)}
      {q.before[0] != null && <p className="tip-row"><b>{full(q.before[0], f)}</b> <span>{ask.compare === 'year' ? 'a year earlier' : 'the period before'}{d ? `, ${d}` : ''}</span></p>}
    </>
  )
}

export function LegendRow({ legends, hidden }: { legends: Legend[]; hidden: string | null }) {
  if (!legends.length && !hidden) return null
  return (
    <div className="legend">
      {legends.map((g, i) => g.kind === 'scale'
        ? <span key={i} className="scale"><span>{g.lo}</span><span className="steps">{g.items.map((s) => <i key={s.color} style={{ background: s.color }} />)}</span><span>{g.hi}</span></span>
        : g.items.map((s) => <span key={s.label} className="key"><i className={s.shape} style={{ background: s.color }} />{s.label}</span>))}
      {hidden && <span className="more">{hidden}</span>}
    </div>
  )
}

/** A single figure, with its recent course behind it. */
export function Stat({ value, before, ask, model, spark, big }: { value: number | null; before: number | null; ask: Ask; model: ViewModel; spark: { day: string; value: number | null }[] | null; big?: boolean }) {
  const m = model.metrics.find((x) => x.id === ask.metrics[0])!, d = change(value, before)
  const up = value !== null && before !== null && value > before, good = m.good === 0 || !d ? '' : up === (m.good > 0) ? 'good' : 'bad'
  return (
    <div className={big ? 'stat big' : 'stat'}>
      <p className="figure">{big ? short(value, m.format) : short(value, m.format)}</p>
      {big && value !== null && <p className="exact">{full(value, m.format)}</p>}
      {d && <p className={`delta ${good}`}><span aria-hidden="true">{up ? '▲' : '▼'}</span> {d} <span className="against">against {full(before, m.format)} {ask.compare === 'year' ? 'a year earlier' : 'the period before'}</span></p>}
      {spark && <Chart kind="line" height={big ? 190 : 120} label={`${m.label} over time`} model={model} ask={{ ...ask, dims: ['time'], compare: null, calc: null, grain: spark.length > 1 && spark[1]!.day.slice(8) === '01' && spark[0]!.day.slice(8) === '01' ? 'month' : 'day' }} points={spark.map((s) => ({ keys: [s.day], values: [s.value], before: [], share: null, calc: null }))} />}
    </div>
  )
}
