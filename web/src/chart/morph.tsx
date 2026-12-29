import { memo, useLayoutEffect, useRef } from 'react'
import type { Line, Mark } from './layout.ts'

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches
/** Quick to leave, gentle to land, with the slightest overshoot. */
const ease = (t: number) => {
  const u = t - 1
  return 1 + 1.9 * u * u * u + 0.9 * u * u
}
const fmt = (n: number) => Math.round(n * 10) / 10
function path(p: ArrayLike<number>, close: boolean): string {
  let s = `M${fmt(p[0]!)} ${fmt(p[1]!)}`
  for (let i = 2; i < p.length; i += 2) s += `L${fmt(p[i]!)} ${fmt(p[i + 1]!)}`
  return close ? `${s}Z` : s
}

/** Moves shapes from where they are now to where they belong, however the last move was going. */
function useMorph(targets: { id: string; pts: number[]; from: () => number[]; close: boolean }[], ms: number) {
  const els = useRef(new Map<string, SVGPathElement>()), now = useRef(new Map<string, number[]>()), frame = useRef(0)
  useLayoutEffect(() => {
    cancelAnimationFrame(frame.current)
    const quick = ms === 0 || still() || document.hidden
    const jobs = targets.map((t, i) => {
      const old = now.current.get(t.id)
      const from = old ? resample(old, t.pts.length) : t.from()
      return { ...t, a: from, delay: old ? 0 : Math.min(180, i * 6) }
    })
    const ids = new Set(targets.map((t) => t.id))
    for (const k of now.current.keys()) if (!ids.has(k)) now.current.delete(k)
    const paint = (time: number) => {
      let busy = false
      for (const j of jobs) {
        const t = quick ? 1 : Math.max(0, Math.min(1, (time - j.delay) / ms)), e = t >= 1 ? 1 : ease(t)
        if (t < 1) busy = true
        const p = e === 1 ? j.pts : j.pts.map((v, i) => j.a[i]! + (v - j.a[i]!) * e)
        now.current.set(j.id, p)
        els.current.get(j.id)?.setAttribute('d', p.length ? path(p, j.close) : '')
      }
      return busy
    }
    const start = performance.now()
    paint(0)
    const step = () => {
      if (paint(performance.now() - start)) frame.current = requestAnimationFrame(step)
    }
    if (!quick) frame.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame.current)
  }, [targets, ms])
  return (id: string) => (el: SVGPathElement | null) => {
    if (el) els.current.set(id, el)
    else els.current.delete(id)
  }
}

function resample(p: number[], len: number): number[] {
  if (p.length === len || !p.length) return p
  const n = len / 2, m = p.length / 2, out: number[] = []
  for (let i = 0; i < n; i++) {
    const t = (i / Math.max(1, n - 1)) * (m - 1), a = Math.floor(t), b = Math.min(m - 1, a + 1), f = t - a
    out.push(p[a * 2]! + (p[b * 2]! - p[a * 2]!) * f, p[a * 2 + 1]! + (p[b * 2 + 1]! - p[a * 2 + 1]!) * f)
  }
  return out
}

export const Marks = memo(function Marks({ marks, active, ms }: { marks: Mark[]; active: number; ms: number }) {
  const targets = useTargets(marks, (m) => ({ id: m.id, pts: m.pts, close: true, from: () => m.pts.map((_, i) => m.seed[i % 2]!) }))
  const ref = useMorph(targets, ms)
  return <g className="marks">{marks.map((m) => <path key={m.id} ref={ref(m.id)} className={m.at >= 0 && m.at === active ? 'mark active' : m.at < 0 ? 'mark none' : 'mark'} style={{ fill: m.fill }} />)}</g>
})

export const Lines = memo(function Lines({ lines, ms }: { lines: Line[]; ms: number }) {
  const flat = (l: Line) => l.pts.flat()
  const rise = (l: Line) => () => l.pts.flatMap(([x]) => [x, l.base])
  const targets = useTargets(lines, (l) => ({ id: l.id, pts: flat(l), close: false, from: rise(l) }))
  const areas = useTargets(lines, (l) => ({ id: l.id, close: true, pts: l.area ? [l.pts[0]![0], l.base, ...flat(l), l.pts.at(-1)![0], l.base] : [], from: () => (l.area ? [l.pts[0]![0], l.base, ...rise(l)(), l.pts.at(-1)![0], l.base] : []) }))
  const ref = useMorph(targets, ms), aref = useMorph(areas, ms)
  return (
    <g>
      {lines.map((l) => <path key={`a${l.id}`} ref={aref(l.id)} className="area" style={{ fill: l.area ?? 'none' }} />)}
      {lines.map((l) => <path key={l.id} ref={ref(l.id)} className="line" style={{ stroke: l.color, strokeWidth: l.width }} />)}
    </g>
  )
})

function useTargets<T, R>(items: T[], f: (x: T) => R): R[] {
  const memo = useRef<{ items: T[]; out: R[] }>({ items: [], out: [] })
  if (memo.current.items !== items) memo.current = { items, out: items.map(f) }
  return memo.current.out
}
