import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { WIDTHS, type Tile } from '../../../core/boards.ts'
import type { Filter } from '../../../core/semantic/ask.ts'
import { call, type TileResult } from '../api.ts'
import { Chart, Stat } from '../chart/Chart.tsx'
import { dateLabel, full, keyLabel, ms } from '../format.ts'
import { formatOf, valueOf } from '../chart/layout.ts'
import { HOME, base, linked, pack, unpack, type BoardLink } from '../share.ts'
import { Icon, useApp } from '../ui.tsx'

const ROW = 310
type Range = { from: string; to: string }

export function BoardPage() {
  const app = useApp()
  const [tiles, setTiles] = useState<Tile[] | null>(null), [got, setGot] = useState<Record<string, TileResult>>({})
  const [filters, setFilters] = useState<Filter[]>([]), [range, setRange] = useState<Range | null>(null)
  const [span, setSpan] = useState<{ first: string; last: string } | null>(null), [took, setTook] = useState(0)
  const [edit, setEdit] = useState(false), [err, setErr] = useState<string | null>(null), [shared, setShared] = useState(false)
  const busy = useRef(false), again = useRef(false), latest = useRef({ tiles, filters, range })
  latest.current = { tiles, filters, range }

  const refresh = useCallback(async () => {
    if (!latest.current.tiles) return
    if (busy.current) {
      again.current = true
      return
    }
    busy.current = true
    try {
      do {
        again.current = false
        const { tiles, filters, range } = latest.current
        const r = await call('board', { tiles: tiles!, filters, range })
        setGot(Object.fromEntries(r.tiles.map((t) => [t.id, t])))
        setSpan(r.range)
        setTook(r.ms)
        setErr(null)
      } while (again.current)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'The board could not be worked out.')
    } finally {
      busy.current = false
    }
  }, [])

  useEffect(() => {
    const l = unpack<BoardLink>(linked())
    if (Array.isArray(l?.f)) setFilters(l.f)
    if (l?.r) setRange(l.r)
    if (Array.isArray(l?.t)) {
      setTiles(l.t)
      setShared(true)
    } else void call('board.get', {}).then((b) => setTiles(b.tiles), (e: Error) => setErr(e.message))
  }, [])
  const tileKey = tiles?.map((t) => `${t.id}${JSON.stringify(t.ask)}`).sort().join()
  useEffect(() => void refresh(), [tileKey, filters, range])
  const lastTick = useRef(0)
  useEffect(() => {
    if (!app.tick || performance.now() - lastTick.current < 300) return
    lastTick.current = performance.now()
    void refresh()
  }, [app.tick])
  useEffect(() => {
    if (!tiles || shared) return
    const l: BoardLink = { ...(filters.length ? { f: filters } : {}), ...(range ? { r: range } : {}) }
    history.replaceState(null, '', base + (Object.keys(l).length ? `/board?r=${HOME}&s=${pack(l)}` : '/board'))
  }, [filters, range, tiles === null])

  const save = (next: Tile[]) => {
    setTiles(next)
    if (shared) return
    call('board.save', { board: { tiles: next } }).catch((e: Error) => app.toast(e.message, true))
  }
  const toggle = (dim: string, value: string) => {
    app.did('refine')
    setFilters((fs) => {
      const f = fs.find((x) => x.dim === dim && !x.not)
      if (!f) return [...fs, { dim, values: [value], not: false }]
      const values = f.values.includes(value) ? f.values.filter((v) => v !== value) : [...f.values, value]
      return values.length ? fs.map((x) => (x === f ? { ...f, values } : x)) : fs.filter((x) => x !== f)
    })
  }

  return (
    <main className="board">
      <header className="page-head">
        <h1>Shop at a glance</h1>
        <p>Click any bar, column or country to filter everything else.</p>
        <div className="acts">
          <button type="button" className="quiet" onClick={() => void navigator.clipboard.writeText(`${location.origin}${base}/board?r=${HOME}&s=${pack({ f: filters, r: range, t: tiles ?? [] })}`).then(() => app.toast('Link copied. It holds the layout and filters, not the data.'), () => app.toast('This browser blocked copying.', true))}><Icon name="link" size={15} /> Copy link</button>
          {app.can('board') && <button type="button" className={edit ? 'primary' : 'second'} aria-pressed={edit} onClick={() => setEdit(!edit)}>{edit ? 'Done' : 'Arrange'}</button>}
        </div>
      </header>
      {shared && <p className="notice">You opened a shared board. Changes here are not saved. <button type="button" className="quiet" onClick={() => { setShared(false); setFilters([]); setRange(null); void call('board.get', {}).then((b) => setTiles(b.tiles)) }}>Go to my board</button> <button type="button" className="quiet" onClick={() => { setShared(false); void call('board.save', { board: { tiles: tiles! } }).then(() => app.toast('Saved as your board.')) }}>Keep this one</button></p>}
      <div className="filterbar">
        {span && <ScaleBar first={span.first} last={span.last} value={range} onChange={setRange} />}
        <div className="chips" aria-live="polite">
          {filters.map((f) => {
            const d = app.model.dims.find((x) => x.id === f.dim)
            return <button key={f.dim} type="button" className="chip filter" onClick={() => setFilters(filters.filter((x) => x !== f))}>{d?.label}: {f.values.map((v) => d?.names?.[v] ?? v).join(', ')} <Icon name="close" size={11} /><span className="sr">Remove filter</span></button>
          })}
          {(filters.length > 0 || range) && <button type="button" className="quiet" onClick={() => { setFilters([]); setRange(null) }}>Clear all</button>}
          <span className="took">{took > 0 && `${tiles?.length ?? 0} tiles in ${ms(took)}`}</span>
        </div>
      </div>
      {err && <p className="problem" role="alert">{err} <button type="button" className="quiet" onClick={() => void refresh()}>Try again</button></p>}
      {tiles && <Grid tiles={tiles} edit={edit} onOrder={save} render={(t) => <TileView t={t} r={got[t.id]} filters={filters} edit={edit} onToggle={toggle}
        onEdit={(x) => save(x ? tiles.map((y) => (y.id === t.id ? x : y)) : tiles.filter((y) => y.id !== t.id))} />} />}
      {tiles?.length === 0 && <p className="empty">This board is empty. Ask a question and choose “Add to board”.</p>}
      {edit && <p className="acts"><button type="button" className="second" onClick={() => app.go('ask')}><Icon name="plus" size={15} /> Add from a question</button><button type="button" className="quiet" onClick={() => void call('board.reset', {}).then((b) => { setTiles(b.tiles); app.toast('Back to the standard board.') })}>Restore the standard board</button></p>}
    </main>
  )
}

function TileView({ t, r, filters, edit, onToggle, onEdit }: { t: Tile; r: TileResult | undefined; filters: Filter[]; edit: boolean; onToggle: (dim: string, v: string) => void; onEdit: (t: Tile | null) => void }) {
  const app = useApp(), m = app.model
  const kind = t.kind && (!r || r.charts.includes(t.kind)) ? t.kind : (r?.charts[0] ?? 'bars')
  const own = filters.find((f) => t.ask.dims.includes(f.dim) && !f.not), h = t.h === 2 ? ROW * 2 + 16 : ROW, room = h - 92
  return (
    <>
      <header>
        <h2>{r?.title ?? ''}</h2>
        {edit && <span className="tile-tools">
          <label className="choice"><span className="sr">Width of {r?.title}</span><select value={t.w} onChange={(e) => onEdit({ ...t, w: Number(e.target.value) })}>{WIDTHS.map((w) => <option key={w} value={w}>{w}/12 wide</option>)}</select></label>
          <button type="button" className="icon-btn" aria-pressed={t.h === 2} title="Double height" onClick={() => onEdit({ ...t, h: t.h === 2 ? 1 : 2 })}>{t.h}×</button>
          <button type="button" className="icon-btn" aria-label={`Remove ${r?.title}`} onClick={() => onEdit(null)}><Icon name="close" size={14} /></button>
        </span>}
      </header>
      {!r ? <div className="wait" style={{ height: room }} /> : r.error ? <p className="empty">{r.error}</p>
        : kind === 'stat' ? <Stat value={r.points[0]?.values[0] ?? null} before={r.points[0]?.before[0] ?? null} ask={t.ask} model={m} spark={r.spark} />
        : kind === 'table' ? <ul className="mini">{r.points.slice(0, Math.floor(room / 26)).map((p) => <li key={p.keys.join('|')}><span>{p.keys.map((k, i) => keyLabel(m, t.ask.dims[i]!, k, t.ask.grain)).join(' · ')}</span><b>{full(valueOf(p, t.ask), formatOf(t.ask, m))}</b></li>)}</ul>
        : <Chart kind={kind} points={r.points} ask={t.ask} model={m} label={r.title} height={room} grow={kind === 'map' && innerWidth <= 1000} live={app.live.running} picked={own ? { dim: own.dim, values: own.values } : null}
            {...(edit ? {} : { onPick: ({ point }) => { const i = t.ask.dims.findIndex((d) => d !== 'time'); if (i >= 0) onToggle(t.ask.dims[i]!, point.keys[i]!) } })} />}
    </>
  )
}

/** Tiles flow in order across twelve columns. Dragging changes the order; tiles slide to their new places. */
function Grid({ tiles, edit, onOrder, render }: { tiles: Tile[]; edit: boolean; onOrder: (t: Tile[]) => void; render: (t: Tile) => React.ReactNode }) {
  const [order, setOrder] = useState(tiles), [drag, setDrag] = useState<string | null>(null), [said, setSaid] = useState('')
  const els = useRef(new Map<string, HTMLElement>()), was = useRef(new Map<string, DOMRect>()), swapped = useRef(0)
  useEffect(() => setOrder(tiles), [tiles])
  useLayoutEffect(() => {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    for (const [id, el] of els.current) {
      const now = el.getBoundingClientRect(), old = was.current.get(id)
      if (old && edit && !reduce && (Math.abs(old.x - now.x) > 2 || Math.abs(old.y - now.y) > 2)) el.animate([{ transform: `translate(${old.x - now.x}px, ${old.y - now.y}px)` }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' })
      was.current.set(id, now)
    }
  })
  const move = (id: string, to: number) => {
    const from = order.findIndex((t) => t.id === id), next = [...order]
    if (from < 0 || to < 0 || to >= order.length || from === to) return null
    next.splice(to, 0, next.splice(from, 1)[0]!)
    setOrder(next)
    return next
  }
  const at = useRef({ x: 0, y: 0 }), hover = useRef(() => {})
  hover.current = () => {
    if (!drag || performance.now() - swapped.current < 280) return
    const hit = document.elementsFromPoint(at.current.x, at.current.y).map((x) => x.closest<HTMLElement>('[data-tile]')).find((x) => x && x.dataset.tile !== drag)
    if (hit) {
      swapped.current = performance.now()
      move(drag, order.findIndex((t) => t.id === hit.dataset.tile))
    }
  }
  // Holding a tile near the top or bottom scrolls, so it can reach places off screen.
  // The page listens rather than the handle, as a handle that moves in the page loses its pointer.
  useEffect(() => {
    if (!drag) return
    const over = (e: globalThis.PointerEvent) => {
      at.current = { x: e.clientX, y: e.clientY }
      hover.current()
    }
    const end = () => dropRef.current()
    addEventListener('pointermove', over)
    addEventListener('pointerup', end)
    addEventListener('pointercancel', end)
    const t = setInterval(() => {
      const y = at.current.y, by = y > innerHeight - 110 ? 9 : y < 170 ? -9 : 0
      if (by) {
        scrollBy(0, by)
        hover.current()
      }
    }, 16)
    return () => {
      clearInterval(t)
      removeEventListener('pointermove', over)
      removeEventListener('pointerup', end)
      removeEventListener('pointercancel', end)
    }
  }, [drag])
  const drop = () => {
    if (!drag) return
    setDrag(null)
    if (order.some((t, i) => t !== tiles[i])) onOrder(order)
  }
  const dropRef = useRef(drop)
  dropRef.current = drop
  const key = (e: KeyboardEvent, id: string) => {
    const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key]
    if (!d) return
    e.preventDefault()
    const at = order.findIndex((t) => t.id === id), next = move(id, at + d)
    if (!next) return
    onOrder(next)
    setSaid(`Moved to place ${at + d + 1} of ${order.length}.`)
    requestAnimationFrame(() => els.current.get(id)?.querySelector<HTMLElement>('.grip')?.focus())
  }
  return (
    <div className={edit ? 'tiles editing' : 'tiles'}>
      {order.map((t) => (
        <section key={t.id} data-tile={t.id} ref={(el) => { if (el) els.current.set(t.id, el); else { els.current.delete(t.id); was.current.delete(t.id) } }} className={drag === t.id ? 'plate tile dragging' : 'plate tile'} style={{ '--w': t.w, '--h': t.h } as React.CSSProperties}>
          {edit && <button type="button" className="grip" aria-label="Move this tile. Use the arrow keys or drag." onKeyDown={(e) => key(e, t.id)} onPointerDown={(e) => { e.preventDefault(); e.currentTarget.focus(); at.current = { x: e.clientX, y: e.clientY }; setDrag(t.id) }}><Icon name="grip" size={16} /></button>}
          {render(t)}
        </section>
      ))}
      <p className="sr" aria-live="polite">{said}</p>
    </div>
  )
}

const index = (iso: string) => +iso.slice(0, 4) * 12 + +iso.slice(5, 7) - 1
const month = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`

/** The scale bar of a map, measuring months. Drag its ends, or drag across it, to set the period. */
function ScaleBar({ first, last, value, onChange }: { first: string; last: string; value: Range | null; onChange: (r: Range | null) => void }) {
  const a = index(first), b = index(last), n = b - a + 1
  const lo = value ? Math.max(0, index(value.from) - a) : 0, hi = value ? Math.min(n - 1, index(value.to) - 1 - a) : n - 1
  const bar = useRef<HTMLDivElement>(null), grab = useRef<{ kind: 'lo' | 'hi' | 'new' | 'move'; at: number; lo: number; hi: number } | null>(null)
  const set = (l: number, h: number) => {
    const [x, y] = [Math.max(0, Math.min(l, h)), Math.min(n - 1, Math.max(l, h))]
    const next = x === 0 && y === n - 1 ? null : { from: month(a + x), to: month(a + y + 1) }
    if (JSON.stringify(next) !== JSON.stringify(value)) onChange(next)
  }
  const at = (e: PointerEvent) => {
    const r = bar.current!.getBoundingClientRect()
    return Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)))
  }
  const down = (e: PointerEvent, kind: 'lo' | 'hi' | 'new' | 'move') => {
    e.stopPropagation()
    bar.current!.setPointerCapture(e.pointerId)
    const i = at(e)
    grab.current = { kind, at: i, lo, hi }
    if (kind === 'new') set(i, i)
  }
  const move = (e: PointerEvent) => {
    const g = grab.current
    if (!g) return
    const i = at(e)
    if (g.kind === 'lo') set(Math.min(i, g.hi), g.hi)
    else if (g.kind === 'hi') set(g.lo, Math.max(i, g.lo))
    else if (g.kind === 'new') set(g.at, i)
    else {
      const d = Math.max(-g.lo, Math.min(n - 1 - g.hi, i - g.at))
      set(g.lo + d, g.hi + d)
    }
  }
  const key = (e: KeyboardEvent, side: 'lo' | 'hi') => {
    const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -6, PageUp: 6 }[e.key]
    if (!d) return
    e.preventDefault()
    if (side === 'lo') set(Math.max(0, Math.min(hi, lo + d)), hi)
    else set(lo, Math.min(n - 1, Math.max(lo, hi + d)))
  }
  const name = (i: number) => dateLabel(month(a + i), 'month', true)
  const handle = (side: 'lo' | 'hi', i: number) => <button type="button" role="slider" className={`handle ${side}`} style={{ left: `${((side === 'lo' ? i : i + 1) / n) * 100}%` }} aria-label={side === 'lo' ? 'First month' : 'Last month'} aria-valuemin={0} aria-valuemax={n - 1} aria-valuenow={i} aria-valuetext={name(i)} onKeyDown={(e) => key(e, side)} onPointerDown={(e) => down(e, side)} />
  return (
    <div className="scalebar">
      <p><b>{lo === 0 && hi === n - 1 ? 'All time' : lo === hi ? name(lo) : `${name(lo)} to ${name(hi)}`}</b> <span>Drag across the bar to choose months</span></p>
      <div ref={bar} className="bar" onPointerDown={(e) => down(e, 'new')} onPointerMove={move} onPointerUp={() => (grab.current = null)} onPointerCancel={() => (grab.current = null)}>
        {Array.from({ length: n }, (_, i) => <i key={i} className={`${i % 2 ? 'odd' : ''}${i < lo || i > hi ? ' out' : ''}`} />)}
        {value && <span className="window" style={{ left: `${(lo / n) * 100}%`, width: `${((hi - lo + 1) / n) * 100}%` }} onPointerDown={(e) => down(e, 'move')} />}
        {handle('lo', lo)}{handle('hi', hi)}
      </div>
      <div className="years" aria-hidden="true">{Array.from({ length: n }, (_, i) => a + i).filter((i, k) => i % 12 === 0 || k === 0).filter((i, k, l) => k > 0 || !l[1] || l[1] - i > 2).map((i) => <span key={i} style={{ left: `${((i - a) / n) * 100}%` }}>{i % 12 === 0 ? Math.floor(i / 12) : dateLabel(month(i), 'month', true)}</span>)}</div>
    </div>
  )
}
