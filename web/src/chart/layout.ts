import { COUNTRIES } from '../../../core/data/world.ts'
import type { Ask } from '../../../core/semantic/ask.ts'
import type { ChartKind, Point } from '../../../core/semantic/compile.ts'
import type { Format } from '../../../core/semantic/model.ts'
import type { ViewModel } from '../api.ts'
import { series, slot } from '../colors.ts'
import { change, keyLabel, short } from '../format.ts'

/** Every mark is the same number of points, so a bar can turn into a hexagon and a hexagon into a dot. */
export const N = 24
export interface Mark {
  id: string
  pts: number[]
  fill: string
  /** Index into the points given to the layout. −1 marks a place with no data. */
  at: number
  hit: [number, number, number, number]
  /** Where a tooltip or menu attaches. */
  tip: [number, number]
  /** Point the shape grows out of when it is new. */
  seed: [number, number]
}
export interface Line {
  id: string
  pts: [number, number][]
  color: string
  width: number
  area: string | null
  base: number
}
export interface Label {
  id: string
  x: number
  y: number
  text: string
  anchor?: 'start' | 'middle' | 'end'
  cls?: string
  rotate?: number
  full?: string
}
export interface Rule {
  x1: number
  y1: number
  x2: number
  y2: number
  cls: string
}
export interface Legend {
  kind: 'series' | 'scale' | 'note'
  items: { label: string; color: string; shape: 'rect' | 'line' | 'tick' }[]
  lo?: string
  hi?: string
}
export interface Layout {
  width: number
  height: number
  marks: Mark[]
  lines: Line[]
  labels: Label[]
  rules: Rule[]
  /** Positions along x that the crosshair snaps to, with the points found there. */
  stops: { x: number; key: string; at: number[] }[] | null
  plot: [number, number, number, number]
  legend: Legend[]
  hidden: string | null
}
export interface ChartInput {
  kind: ChartKind
  points: Point[]
  ask: Ask
  model: ViewModel
  width: number
  height: number
  /** Let the chart be as tall as its rows need. */
  grow: boolean
  picked: { dim: string; values: string[] } | null
}

let ctx: CanvasRenderingContext2D | null = null
export function tw(s: string, size = 12.5, weight = 500): number {
  ctx ??= document.createElement('canvas').getContext('2d')
  if (!ctx) return s.length * size * 0.55
  ctx.font = `${weight} ${size}px "Archivo Variable", system-ui, sans-serif`
  return ctx.measureText(s).width
}
function clip(s: string, max: number, size = 12.5): string {
  if (tw(s, size) <= max) return s
  let n = s.length - 1
  while (n > 1 && tw(`${s.slice(0, n)}…`, size) > max) n--
  return `${s.slice(0, n).trimEnd()}…`
}

function rect(x: number, y: number, w: number, h: number, r: number, side: 'right' | 'left' | 'top' | 'bottom' | 'all' | 'none'): number[] {
  const out: number[] = []
  const rr = Math.max(0, Math.min(r, w / 2, h / 2, side === 'right' || side === 'left' ? w : 99, side === 'top' || side === 'bottom' ? h : 99))
  const round = { tl: ['left', 'top', 'all'], tr: ['right', 'top', 'all'], br: ['right', 'bottom', 'all'], bl: ['left', 'bottom', 'all'] }
  const corner = (cx: number, cy: number, sx: number, sy: number, from: number, on: boolean) => {
    for (let i = 0; i < 6; i++) {
      const a = ((from + (i / 5) * 90) * Math.PI) / 180, q = on ? rr : 0
      out.push(cx + sx * q + Math.cos(a) * q, cy + sy * q + Math.sin(a) * q)
    }
  }
  corner(x, y, 1, 1, 180, round.tl.includes(side))
  corner(x + w, y, -1, 1, 270, round.tr.includes(side))
  corner(x + w, y + h, -1, -1, 0, round.br.includes(side))
  corner(x, y + h, 1, -1, 90, round.bl.includes(side))
  return out
}
function hex(cx: number, cy: number, r: number): number[] {
  const v = Array.from({ length: 6 }, (_, i) => ((-150 + i * 60) * Math.PI) / 180).map((a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const)
  return v.flatMap((a, i) => {
    const b = v[(i + 1) % 6]!
    return [0, 0.25, 0.5, 0.75].flatMap((t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
  })
}
const dot = (cx: number, cy: number, r: number): number[] => Array.from({ length: N }, (_, i) => ((-135 + (i / N) * 360) * Math.PI) / 180).flatMap((a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)])

export function ticks(lo: number, hi: number, n: number): number[] {
  if (!(hi > lo)) return [lo]
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p
  const out: number[] = []
  for (let v = Math.floor(lo / step) * step; v < hi + step * 0.999; v += step) out.push(Math.abs(v) < step / 1e6 ? 0 : v)
  return out
}

/** The number a chart draws: the share, running total or average when one was asked for. */
export function valueOf(p: Point, a: Ask): number | null {
  if (a.calc === 'share' && p.share !== null) return p.share
  if ((a.calc === 'running' || a.calc === 'smooth') && p.calc !== null) return p.calc
  return p.values[0] ?? null
}
export function formatOf(a: Ask, m: ViewModel, i = 0): Format {
  return a.calc === 'share' && i === 0 ? 'percent' : m.metrics.find((x) => x.id === a.metrics[i])!.format
}

const SEQ = 7
function sequential(vals: (number | null)[]): (v: number | null) => string {
  const xs = vals.filter((v): v is number => v !== null)
  const lo = Math.min(...xs), hi = Math.max(...xs)
  return (v) => (v === null ? 'var(--none)' : `var(--q${hi === lo ? 4 : Math.min(SEQ, 1 + Math.floor(((v - lo) / (hi - lo)) * SEQ))})`)
}
export const scaleClass = (fill: string) => (/--q[4-7]/.test(fill) ? 'on-deep' : 'on-pale')

export function layout(c: ChartInput): Layout {
  switch (c.kind) {
    case 'map': return map(c)
    case 'heat': return heat(c)
    case 'scatter': return scatter(c)
    case 'columns': return columns(c)
    case 'line': return line(c)
    default: return bars(c)
  }
}
const blank = (c: ChartInput): Layout => ({ width: c.width, height: c.height, marks: [], lines: [], labels: [], rules: [], stops: null, plot: [0, 0, c.width, c.height], legend: [], hidden: null })
const faded = (c: ChartInput, keys: string[]): boolean => {
  if (!c.picked) return false
  const i = c.ask.dims.indexOf(c.picked.dim)
  return i >= 0 && !c.picked.values.includes(keys[i]!)
}
const beforeName = (a: Ask) => (a.compare === 'year' ? 'A year earlier' : 'Period before')

function bars(c: ChartInput): Layout {
  const out = blank(c), { ask: a, model: m, width: W } = c, f = formatOf(a, m)
  const grouped = a.per !== null, gi = grouped ? a.dims.indexOf(a.per!) : -1, li = grouped ? 1 - gi : 0
  const sections = grouped ? new Set(c.points.map((p) => p.keys[gi])).size : 0
  const row = c.grow || grouped ? 30 : Math.max(29, Math.min(46, Math.floor((c.height - 6) / Math.max(1, c.points.length)))), thick = row > 36 ? 24 : 18
  const room = c.grow ? Infinity : Math.max(1, Math.floor((c.height - 4 - sections * 26) / row))
  const shown = c.points.slice(0, room)
  if (shown.length < c.points.length) out.hidden = `${c.points.length - shown.length} more not shown`
  const name = (p: Point) => keyLabel(m, a.dims[li]!, p.keys[li]!, a.grain)
  const lab = Math.min(W * 0.4, Math.max(48, ...shown.map((p) => tw(name(p)))) + 12)
  const vals = shown.map((p) => valueOf(p, a)), was = shown.map((p) => (a.calc === 'share' ? null : (p.before[0] ?? null)))
  const all = [...vals, ...was].filter((v): v is number => v !== null)
  const hi = Math.max(0, ...all), lo = Math.min(0, ...all)
  const moved = a.sort === 'grew' || a.sort === 'fell'
  const say = (p: Point, v: number | null) => { const d = moved ? change(p.values[0] ?? null, p.before[0] ?? null) : null; return d ? (W < 480 ? d : `${d}  (${short(v, f)})`) : short(v, f) }
  const tail = Math.max(30, ...shown.map((p, i) => tw(say(p, vals[i]!), 12.5, 650))) + 12
  const head = lo < 0 ? tail : 0
  const x = (v: number) => lab + head + ((v - lo) / (hi - lo || 1)) * (W - lab - tail - head)
  let y = 2, last: string | undefined
  shown.forEach((p, i) => {
    if (grouped && p.keys[gi] !== last) {
      last = p.keys[gi]
      out.labels.push({ id: `g${last}`, x: 0, y: y + 18, text: keyLabel(m, a.per!, last!, a.grain), cls: 'group' })
      y += 26
    }
    const v = vals[i]!, x0 = x(0), x1 = x(v ?? 0), top = y + (row - thick) / 2
    const w = Math.max(v ? 1.5 : 0, Math.abs(x1 - x0))
    const id = p.keys.join('|')
    out.marks.push({ id, at: i, fill: faded(c, p.keys) ? 'var(--quiet)' : series(1), pts: rect(Math.min(x0, x1), top, w, thick, 4, x1 >= x0 ? 'right' : 'left'), hit: [0, y, W, row], tip: [Math.min(W - 20, Math.max(x0, x1)), top], seed: [x0, top + thick / 2] })
    out.labels.push({ id: `l${id}`, x: lab - 10, y: y + row / 2 + 4.5, text: clip(name(p), lab - 12), anchor: 'end', cls: 'name', full: name(p) })
    const b = was[i]
    if (b !== null && b !== undefined) out.rules.push({ x1: x(b), x2: x(b), y1: top - 4, y2: top + thick + 4, cls: 'was' })
    const vx = v !== null && v < 0 ? x1 - 7 : Math.max(x1, b ? Math.max(x1, x(b)) : x1) + 7
    out.labels.push({ id: `v${id}`, x: vx, y: y + row / 2 + 4.5, text: say(p, v), anchor: v !== null && v < 0 ? 'end' : 'start', cls: 'value' })
    y += row
  })
  out.rules.push({ x1: x(0), x2: x(0), y1: 0, y2: y, cls: 'base' })
  out.height = c.grow ? y + 4 : c.height
  if (was.some((b) => b !== null)) out.legend.push({ kind: 'series', items: [{ label: a.time ? 'This period' : 'Now', color: series(1), shape: 'rect' }, { label: beforeName(a), color: 'var(--ink-2)', shape: 'tick' }] })
  return out
}

function yAxis(out: Layout, lo: number, hi: number, f: Format, left: number, right: number, top: number, bottom: number): (v: number) => number {
  const ts = ticks(lo, hi, Math.max(2, Math.min(5, Math.floor((bottom - top) / 52))))
  const a = ts[0]!, b = ts[ts.length - 1]!
  const y = (v: number) => bottom - ((v - a) / (b - a || 1)) * (bottom - top)
  for (const t of ts) {
    out.rules.push({ x1: left, x2: right, y1: y(t), y2: y(t), cls: t === 0 || t === a ? 'base' : 'grid' })
    out.labels.push({ id: `y${t}`, x: left - 8, y: y(t) + 4, text: short(t, f), anchor: 'end', cls: 'tick' })
  }
  return y
}

/** Keys along x, in order, and the series drawn at each. */
function cross(c: ChartInput) {
  const { ask: a, model: m } = c, xi = Math.max(0, a.dims.indexOf('time')), si = a.dims.length > 1 ? 1 - xi : -1
  const xd = a.dims[xi]!, order = m.dims.find((d) => d.id === xd)?.values ?? []
  const xs = [...new Set(c.points.map((p) => p.keys[xi]!))]
  if (xd === 'time') xs.sort()
  else if (order.length && m.dims.find((d) => d.id === xd)?.ordered && !a.sort) xs.sort((p, q) => order.indexOf(p) - order.indexOf(q))
  const total = new Map<string, number>()
  if (si >= 0) for (const p of c.points) total.set(p.keys[si]!, (total.get(p.keys[si]!) ?? 0) + (p.values[0] ?? 0))
  const sd = si >= 0 ? a.dims[si]! : null, so = (sd && m.dims.find((d) => d.id === sd)?.values) || []
  const ss = [...total.keys()].sort((p, q) => (so.length <= 8 && so.length ? so.indexOf(p) - so.indexOf(q) : total.get(q)! - total.get(p)!)).slice(0, 8)
  const color = (s: string | null) => (s === null || sd === null ? series(1) : c.picked?.dim === sd && !c.picked.values.includes(s) ? 'var(--quiet)' : series(slot(sd, s, so, ss)))
  return { xi, si, xd, xs, sd, ss, color }
}

function xLabels(out: Layout, c: ChartInput, xd: string, xs: string[], x: (i: number) => number, y: number, left: number, right: number): void {
  const text = xs.map((k) => (xd === 'weekday' ? keyLabel(c.model, xd, k, c.ask.grain).slice(0, 3) : keyLabel(c.model, xd, k, c.ask.grain)))
  const w = Math.max(...text.map((t) => tw(t, 12))) + 14, step = Math.max(1, Math.ceil((xs.length * w) / Math.max(1, right - left)))
  text.forEach((t, i) => {
    if (i % step) return
    const px = x(i), half = tw(t, 12) / 2
    out.labels.push({ id: `x${xs[i]}`, x: Math.max(left - 30 + half, Math.min(out.width - half, px)), y, text: t, anchor: 'middle', cls: 'tick' })
  })
}

function columns(c: ChartInput): Layout {
  const out = blank(c), { ask: a, width: W, height: H } = c, f = formatOf(a, c.model)
  const { xi, si, xd, xs, sd, ss, color } = cross(c)
  const left = 50, right = W - 4, top = 14, bottom = H - 26, at = new Map(c.points.map((p, i) => [p.keys.join('|'), i]))
  const sum = xs.map((k) => (si < 0 ? (valueOf(c.points[at.get(k)!]!, a) ?? 0) : ss.reduce((t, s) => t + Math.max(0, valueOf(c.points[at.get(xi ? `${s}|${k}` : `${k}|${s}`) ?? -1] ?? { values: [0], share: null, calc: null, keys: [], before: [] }, a) ?? 0), 0)))
  const was = c.points.map((p) => p.before[0] ?? null)
  const y = yAxis(out, Math.min(0, ...sum), Math.max(0, ...sum, ...(si < 0 ? was.map((v) => v ?? 0) : [])), f, left, right, top, bottom)
  const band = (right - left) / xs.length, thick = Math.min(24, Math.max(1, band - 2)), x = (i: number) => left + band * (i + 0.5)
  const peak = sum.indexOf(Math.max(...sum))
  xs.forEach((k, i) => {
    const stack = si < 0 ? [null] : ss
    let up = 0
    const tall = stack.filter((s) => at.has(s === null ? k : xi ? `${s}|${k}` : `${k}|${s}`))
    tall.forEach((s, j) => {
      const id = s === null ? k : xi ? `${s}|${k}` : `${k}|${s}`, p = c.points[at.get(id)!]!, v = valueOf(p, a) ?? 0
      const y0 = y(up), y1 = y(up + v), end = j === tall.length - 1
      up += v
      const h = Math.max(v ? 1 : 0, Math.abs(y0 - y1) - (end || s === null ? 0 : 2))
      out.marks.push({ id, at: at.get(id)!, fill: s === null && faded(c, p.keys) ? 'var(--quiet)' : color(s), pts: rect(x(i) - thick / 2, Math.min(y0, y1), thick, h, 4, end ? (v >= 0 ? 'top' : 'bottom') : 'none'), hit: [x(i) - band / 2, s === null ? top : Math.min(y0, y1), band, s === null ? bottom - top : Math.abs(y0 - y1)], tip: [x(i), Math.min(y0, y1)], seed: [x(i), bottom] })
      const b = s === null ? p.before[0] : null
      if (b !== null && b !== undefined) out.rules.push({ x1: x(i) - thick / 2 - 4, x2: x(i) + thick / 2 + 4, y1: y(b), y2: y(b), cls: 'was' })
    })
    if (i === peak || (xs.length <= 8 && band > 56 && si < 0)) out.labels.push({ id: `v${k}`, x: x(i), y: y(Math.max(0, sum[i]!)) - 7, text: short(sum[i]!, f), anchor: 'middle', cls: 'value' })
  })
  xLabels(out, c, xd, xs, x, H - 7, left, right)
  if (sd) out.legend.push({ kind: 'series', items: ss.map((s) => ({ label: keyLabel(c.model, sd, s, a.grain), color: color(s), shape: 'rect' as const })) })
  else if (was.some((v) => v !== null)) out.legend.push({ kind: 'series', items: [{ label: 'This period', color: series(1), shape: 'rect' }, { label: beforeName(a), color: 'var(--ink-2)', shape: 'tick' }] })
  out.plot = [left, top, right, bottom]
  return out
}

function line(c: ChartInput): Layout {
  const out = blank(c), { ask: a, model: m, width: W, height: H } = c, f = formatOf(a, m)
  const { xi, si, xd, xs, sd, ss, color } = cross(c)
  const names = ss.map((s) => keyLabel(m, sd!, s, a.grain))
  const left = 50, top = 14, bottom = H - 26
  const byX = new Map(xs.map((k, i) => [k, i]))
  const lists = si < 0 ? [c.points.map((p, i) => ({ p, i }))] : ss.map((s) => c.points.flatMap((p, i) => (p.keys[si] === s ? [{ p, i }] : [])))
  lists.forEach((l) => l.sort((p, q) => byX.get(p.p.keys[xi]!)! - byX.get(q.p.keys[xi]!)!))
  const raw = a.calc === 'smooth' && si < 0
  const vals = c.points.flatMap((p) => [valueOf(p, a), raw ? (p.values[0] ?? null) : null, si < 0 ? (p.before[0] ?? null) : null]).filter((v): v is number => v !== null)
  const additive = m.metrics.find((x) => x.id === a.metrics[0])!.additive
  const hi = Math.max(...vals, 0), lo0 = Math.min(...vals)
  const lo = additive || lo0 < 0 ? Math.min(0, lo0) : Math.max(0, lo0 - (hi - lo0) * 0.3)

  // Name lines at their ends when there is room for each name; otherwise the legend does it.
  const probe = ticks(lo, hi, 4), yp = (v: number) => bottom - ((v - probe[0]!) / (probe[probe.length - 1]! - probe[0]! || 1)) * (bottom - top)
  const ends = lists.map((l) => l.at(-1)).map((e) => (e ? yp(valueOf(e.p, a) ?? 0) : 0)).sort((p, q) => p - q)
  const direct = si >= 0 && ss.length <= 4 && W > 480 && ends.every((y, i) => !i || y - ends[i - 1]! >= 16)
  const right = W - (direct ? Math.max(...names.map((n) => tw(n, 12.5, 600))) + 18 : 14)
  const y = yAxis(out, lo, hi, f, left, right, top, bottom)
  const x = (i: number) => (xs.length === 1 ? (left + right) / 2 : left + 6 + ((right - left - 12) * i) / (xs.length - 1))
  if (si < 0 && c.points.some((p) => p.before[0] != null)) {
    out.lines.push({ id: '~before', pts: c.points.filter((p) => p.before[0] != null).map((p) => [x(byX.get(p.keys[xi]!)!), y(p.before[0]!)]), color: 'var(--quiet-line)', width: 2, area: null, base: bottom })
    out.legend.push({ kind: 'series', items: [{ label: 'This period', color: series(1), shape: 'line' }, { label: beforeName(a), color: 'var(--quiet-line)', shape: 'line' }] })
  }
  if (raw) {
    out.lines.push({ id: '~raw', pts: c.points.map((p) => [x(byX.get(p.keys[xi]!)!), y(p.values[0] ?? 0)]), color: 'var(--quiet-line)', width: 1.25, area: null, base: bottom })
    out.legend.push({ kind: 'series', items: [{ label: `Average of 7 ${a.grain}s`, color: series(1), shape: 'line' }, { label: `Each ${a.grain}`, color: 'var(--quiet-line)', shape: 'line' }] })
  }
  lists.forEach((l, i) => {
    const s = si < 0 ? null : ss[i]!, col = color(s)
    const pts = l.flatMap(({ p }): [number, number][] => {
      const v = valueOf(p, a)
      return v === null ? [] : [[x(byX.get(p.keys[xi]!)!), y(v)]]
    })
    if (!pts.length) return
    out.lines.push({ id: s ?? 'all', pts, color: col, width: 2, area: si < 0 && !raw ? col : null, base: y(Math.max(lo, 0)) })
    const e = pts.at(-1)!
    out.marks.push({ id: `${s ?? 'all'}~end`, at: l.at(-1)!.i, fill: col, pts: dot(e[0], e[1], 4), hit: [0, 0, 0, 0], tip: e, seed: e })
    if (direct) out.labels.push({ id: `e${s}`, x: e[0] + 10, y: e[1] + 4.5, text: names[i]!, anchor: 'start', cls: 'end' })
  })
  if (si < 0 && xs.length > 2 && !raw) {
    const l = lists[0]!, best = l.reduce((p, q) => ((valueOf(q.p, a) ?? -Infinity) > (valueOf(p.p, a) ?? -Infinity) ? q : p))
    const v = valueOf(best.p, a), i = byX.get(best.p.keys[xi]!)!, text = short(v, f), half = tw(text, 12.5, 650) / 2
    if (v !== null) out.labels.push({ id: 'peak', x: Math.max(left + half, Math.min(right - half, x(i))), y: Math.max(11, y(v) - 9), text, anchor: 'middle', cls: 'value' })
  }
  xLabels(out, c, xd, xs, x, H - 7, left, right)
  out.stops = xs.map((k, i) => ({ x: x(i), key: k, at: c.points.flatMap((p, j) => (p.keys[xi] === k && (si < 0 || ss.includes(p.keys[si]!)) ? [j] : [])) }))
  if (si >= 0) out.legend.push({ kind: 'series', items: ss.map((s, i) => ({ label: names[i]!, color: color(s), shape: 'line' as const })) })
  out.plot = [left, top, right, bottom]
  return out
}

function map(c: ChartInput): Layout {
  const out = blank(c), { ask: a, model: m, width: W } = c, f = formatOf(a, m)
  const at = new Map(c.points.map((p, i) => [p.keys[0]!, i]))
  const R = Math.min(W / (6.55 * Math.sqrt(3)), c.height / 9.6), H = c.grow ? R * 9.6 : c.height
  out.height = H
  out.plot = [0, 0, W, H]
  const dx = R * Math.sqrt(3), dy = R * 1.5
  const ox = (W - dx * 6.5) / 2, oy = (H - (dy * 5 + 2 * R)) / 2 + R
  const fill = sequential(c.points.map((p) => valueOf(p, a)))
  for (const k of COUNTRIES) {
    const cx = ox + (k.hex[0] - 1 + (k.hex[1] % 2 ? 0.5 : 0)) * dx + dx * 0.5, cy = oy + k.hex[1] * dy, i = at.get(k.name) ?? -1
    const v = i < 0 ? null : valueOf(c.points[i]!, a), col = i < 0 ? 'var(--none)' : fill(v), dim = i >= 0 && faded(c, [k.name])
    out.marks.push({ id: k.name, at: i, fill: dim ? 'var(--quiet)' : col, pts: hex(cx, cy, R - 1.6), hit: [cx - dx / 2, cy - R * 0.86, dx, R * 1.72], tip: [cx, cy - R * 0.75], seed: [cx, cy] })
    const tone = i < 0 ? 'off' : dim ? 'on-pale' : scaleClass(col), roomy = R > 33 && i >= 0
    out.labels.push({ id: `l${k.name}`, x: cx, y: cy + (roomy ? -1 : 5), text: k.code, anchor: 'middle', cls: `code ${tone}`, full: k.name })
    if (roomy) out.labels.push({ id: `v${k.name}`, x: cx, y: cy + 15, text: short(v, f), anchor: 'middle', cls: `hexval ${tone}` })
  }
  const xs = c.points.map((p) => valueOf(p, a)).filter((v): v is number => v !== null)
  if (xs.length > 1) out.legend.push({ kind: 'scale', items: Array.from({ length: SEQ }, (_, i) => ({ label: '', color: `var(--q${i + 1})`, shape: 'rect' as const })), lo: short(Math.min(...xs), f), hi: short(Math.max(...xs), f) })
  return out
}

function heat(c: ChartInput): Layout {
  const out = blank(c), { ask: a, model: m, width: W } = c, f = formatOf(a, m)
  const rank = (i: number) => {
    const d = m.dims.find((x) => x.id === a.dims[i])!, t = new Map<string, number>()
    for (const p of c.points) t.set(p.keys[i]!, (t.get(p.keys[i]!) ?? 0) + (p.values[0] ?? 0))
    const ks = [...t.keys()]
    return d.ordered ? ks.sort((p, q) => d.values.indexOf(p) - d.values.indexOf(q)) : ks.sort((p, q) => t.get(q)! - t.get(p)!)
  }
  let [ri, ci] = [0, 1]
  // The longer, ordered side runs along x.
  if (rank(0).length > rank(1).length && m.dims.find((x) => x.id === a.dims[0])!.ordered) [ri, ci] = [1, 0]
  const allR = rank(ri), allC = rank(ci), rows = allR.slice(0, c.grow ? 24 : Math.max(3, Math.floor((c.height - 40) / 20))), cols = allC.slice(0, 24)
  if (rows.length < allR.length || cols.length < allC.length) out.hidden = `Largest ${rows.length} by ${cols.length} shown, the rest are in the table`
  const rn = rows.map((k) => keyLabel(m, a.dims[ri]!, k, a.grain)), cn = cols.map((k) => (a.dims[ci] === 'hour' ? k.padStart(2, '0') : keyLabel(m, a.dims[ci]!, k, a.grain)))
  const left = Math.min(W * 0.34, Math.max(...rn.map((s) => tw(s))) + 14), cw = (W - left) / cols.length
  const tilt = Math.max(...cn.map((s) => tw(s, 12))) > cw - 4, top = tilt ? Math.min(96, Math.max(...cn.map((s) => tw(s, 12))) * 0.72 + 16) : 22
  const ch = c.grow ? Math.min(44, Math.max(24, (c.height - top) / rows.length)) : Math.min(44, (c.height - top) / rows.length)
  const at = new Map(c.points.map((p, i) => [`${p.keys[ri]}|${p.keys[ci]}`, i])), fill = sequential(c.points.map((p) => valueOf(p, a)))
  rows.forEach((r, i) => {
    out.labels.push({ id: `r${r}`, x: left - 10, y: top + ch * (i + 0.5) + 4.5, text: clip(rn[i]!, left - 12), anchor: 'end', cls: 'name', full: rn[i]! })
    cols.forEach((k, j) => {
      const n = at.get(`${r}|${k}`) ?? -1, v = n < 0 ? null : valueOf(c.points[n]!, a), x = left + cw * j, y = top + ch * i, col = fill(v)
      out.marks.push({ id: `${r}|${k}`, at: n, fill: col, pts: rect(x + 1, y + 1, cw - 2, ch - 2, 3, 'all'), hit: [x, y, cw, ch], tip: [x + cw / 2, y], seed: [x + cw / 2, y + ch / 2] })
      if (cw > 52 && ch > 21 && n >= 0) out.labels.push({ id: `v${r}|${k}`, x: x + cw / 2, y: y + ch / 2 + 4.5, text: short(v, f), anchor: 'middle', cls: `cell ${scaleClass(col)}` })
    })
  })
  cn.forEach((t, j) => out.labels.push(tilt ? { id: `c${cols[j]}`, x: left + cw * (j + 0.5), y: top - 6, text: clip(t, 120, 12), anchor: 'start', cls: 'tick', rotate: -42 } : { id: `c${cols[j]}`, x: left + cw * (j + 0.5), y: 14, text: t, anchor: 'middle', cls: 'tick' }))
  out.height = c.grow ? top + ch * rows.length + 4 : c.height
  const xs = c.points.map((p) => valueOf(p, a)).filter((v): v is number => v !== null)
  if (xs.length > 1) out.legend.push({ kind: 'scale', items: Array.from({ length: SEQ }, (_, i) => ({ label: '', color: `var(--q${i + 1})`, shape: 'rect' as const })), lo: short(Math.min(...xs), f), hi: short(Math.max(...xs), f) })
  return out
}

function scatter(c: ChartInput): Layout {
  const out = blank(c), { ask: a, model: m, width: W, height: H } = c, fx = formatOf(a, m, 0), fy = formatOf(a, m, 1)
  const X = c.points.map((p) => p.values[0] ?? 0), Y = c.points.map((p) => p.values[1] ?? 0)
  const left = 54, right = W - 16, top = 30, bottom = H - 44
  const low = (v: number[], i: number) => (m.metrics.find((x) => x.id === a.metrics[i])!.additive ? Math.min(0, ...v) : Math.min(...v) - (Math.max(...v) - Math.min(...v)) * 0.15)
  const y = yAxis(out, low(Y, 1), Math.max(...Y), fy, left, right, top, bottom)
  const ts = ticks(low(X, 0), Math.max(...X), Math.max(2, Math.floor((right - left) / 110))), a0 = ts[0]!, b0 = ts[ts.length - 1]!
  const x = (v: number) => left + ((v - a0) / (b0 - a0 || 1)) * (right - left)
  for (const t of ts) {
    out.rules.push({ x1: x(t), x2: x(t), y1: top, y2: bottom, cls: 'grid' })
    out.labels.push({ id: `x${t}`, x: Math.min(x(t), W - tw(short(t, fx), 12) / 2), y: bottom + 18, text: short(t, fx), anchor: 'middle', cls: 'tick' })
  }
  out.labels.push({ id: 'xt', x: right, y: H - 6, text: `${m.metrics.find((q) => q.id === a.metrics[0])!.label} →`, anchor: 'end', cls: 'axis' }, { id: 'yt', x: 0, y: 12, text: `↑ ${m.metrics.find((q) => q.id === a.metrics[1])!.label}`, anchor: 'start', cls: 'axis' })
  const placed: [number, number, number, number][] = X.map((v, i) => [x(v) - 6, y(Y[i]!) - 6, x(v) + 6, y(Y[i]!) + 6])
  const order = X.map((_, i) => i).sort((p, q) => X[q]! - X[p]!)
  for (const i of order) {
    const p = c.points[i]!, cx = x(X[i]!), cy = y(Y[i]!), id = p.keys.join('|'), text = keyLabel(m, a.dims[0]!, p.keys[0]!, a.grain)
    out.marks.push({ id, at: i, fill: faded(c, p.keys) ? 'var(--quiet)' : series(1), pts: dot(cx, cy, 6), hit: [cx - 13, cy - 13, 26, 26], tip: [cx, cy - 6], seed: [cx, cy] })
    const w = tw(text, 12.5)
    const spot = ([[cx + 10, cy + 4.5, 'start'], [cx - 10, cy + 4.5, 'end'], [cx, cy - 11, 'middle'], [cx, cy + 20, 'middle']] as const).find(([lx, ly, an]) => {
      const x0 = an === 'start' ? lx : an === 'end' ? lx - w : lx - w / 2, box = [x0, ly - 11, x0 + w, ly + 3] as [number, number, number, number]
      if (box[0] < left || box[2] > W || box[1] < top - 10 || box[3] > bottom) return false
      const free = placed.every((q, j) => j === i || box[2] < q[0] || box[0] > q[2] || box[3] < q[1] || box[1] > q[3])
      if (free) placed.push(box)
      return free
    })
    if (spot) out.labels.push({ id: `l${id}`, x: spot[0], y: spot[1], text, anchor: spot[2], cls: 'name' })
  }
  out.plot = [left, top, right, bottom]
  return out
}
