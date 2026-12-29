import { addUnits, civil, iso, parseIso, trunc, UNITS, type Unit } from '../engine/dates.ts'
import type { Model } from './model.ts'

/** A question after it has been understood: typed, checkable and small enough for a link. */
export interface Ask {
  metrics: string[]
  /** Up to two. `time` stands for the date at `grain`. */
  dims: string[]
  grain: Unit
  time: TimeSpec | null
  filters: Filter[]
  /** Only orders worth this much or little. */
  each: { op: CmpOp; value: number } | null
  compare: 'previous' | 'year' | null
  /** Rank by the metric or by its change. */
  sort: 'most' | 'least' | 'grew' | 'fell' | null
  limit: number | null
  /** Take the top few inside each value of this dimension. */
  per: string | null
  having: { op: CmpOp; value: number } | null
  calc: 'share' | 'running' | 'smooth' | null
  why: boolean
}
export type CmpOp = '>' | '>=' | '<' | '<='
export interface Filter {
  dim: string
  values: string[]
  not: boolean
}
export type TimeSpec = { k: 'last'; n: number; unit: Unit } | { k: 'prev'; unit: Unit } | { k: 'this'; unit: Unit } | { k: 'abs'; from: string | null; to: string | null }

export const emptyAsk = (): Ask => ({ metrics: [], dims: [], grain: 'month', time: null, filters: [], each: null, compare: null, sort: null, limit: null, per: null, having: null, calc: null, why: false })

/** Turns a time phrase into whole days, `to` not included. */
export function resolveTime(t: TimeSpec | null, m: Pick<Model, 'first' | 'today'>): { from: number; to: number } {
  const end = m.today + 1
  if (!t) return { from: m.first, to: end }
  switch (t.k) {
    case 'last':
      return { from: addUnits(end, t.unit, -t.n), to: end }
    case 'this':
      return { from: trunc(t.unit, m.today), to: end }
    case 'prev': {
      const to = trunc(t.unit, m.today)
      return { from: addUnits(to, t.unit, -1), to }
    }
    case 'abs':
      return { from: t.from ? parseIso(t.from)! : m.first, to: t.to ? parseIso(t.to)! : end }
  }
}

/** The stretch of time to compare with: same length just before, or same dates a year earlier. */
export function compareRange(a: Ask, m: Pick<Model, 'first' | 'today'>): { from: number; to: number } | null {
  if (!a.compare) return null
  const { from, to } = resolveTime(a.time, m)
  if (a.compare === 'year') return { from: addUnits(from, 'year', -1), to: addUnits(to, 'year', -1) }
  // Whole months compare with whole months, however many days each has.
  const f = civil(from), t = civil(to), months = (t.y - f.y) * 12 + t.m - f.m
  if (f.d === 1 && t.d === 1 && months > 0) return { from: addUnits(from, 'month', -months), to: from }
  // A period still under way compares with the same number of days of the one before.
  if (a.time?.k === 'this') {
    const prev = addUnits(from, a.time.unit, -1)
    return { from: prev, to: Math.min(from, prev + (to - from)) }
  }
  // Shops have a weekly rhythm: a Tuesday compares with last Tuesday, not with Monday.
  if (to - from < 7) return { from: from - 7, to: to - 7 }
  return { from: from - (to - from), to: from }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function niceDate(day: number, year = true): string {
  const c = civil(day)
  return `${c.d} ${MONTHS[c.m - 1]}${year ? ` ${c.y}` : ''}`
}
export function niceRange(r: { from: number; to: number }): string {
  const a = civil(r.from), last = r.to - 1, b = civil(last)
  if (r.from === last) return niceDate(r.from)
  if (a.d === 1 && civil(r.to).d === 1) {
    if (a.y === b.y && a.m === b.m) return `${MONTHS[a.m - 1]} ${a.y}`
    if (a.m === 1 && b.m === 12) return a.y === b.y ? String(a.y) : `${a.y} to ${b.y}`
    return `${MONTHS[a.m - 1]}${a.y === b.y ? '' : ` ${a.y}`} to ${MONTHS[b.m - 1]} ${b.y}`
  }
  return `${niceDate(r.from, a.y !== b.y)} to ${niceDate(last)}`
}
export function timeLabel(t: TimeSpec | null): string {
  if (!t) return 'All time'
  if (t.k === 'last') return t.n === 1 ? (t.unit === 'day' ? 'Today' : `Last full ${t.unit}`) : `Last ${t.n} ${t.unit}s`
  if (t.k === 'this') return t.unit === 'day' ? 'Today' : `This ${t.unit}`
  if (t.k === 'prev') return t.unit === 'day' ? 'Yesterday' : `Last ${t.unit}`
  if (t.from && t.to) return niceRange({ from: parseIso(t.from)!, to: parseIso(t.to)! })
  if (t.from) return `Since ${niceDate(parseIso(t.from)!)}`
  return `Before ${niceDate(parseIso(t.to!)!)}`
}

const ops = new Set(['>', '>=', '<', '<='])
const oneOf = <T,>(v: unknown, xs: readonly T[]): T | null => (xs.includes(v as T) ? (v as T) : null)

/** Checks an Ask from outside (a link, a request) piece by piece. Anything unknown is rejected. */
export function checkAsk(x: unknown, m: Model): Ask {
  const bad = (what: string): never => {
    throw new Error(`That question has ${what} I don’t recognise.`)
  }
  if (typeof x !== 'object' || x === null) return bad('a shape')
  const r = x as Record<string, unknown>
  const a = emptyAsk()
  const list = (v: unknown, max: number): string[] => (Array.isArray(v) && v.length <= max && v.every((s) => typeof s === 'string' && s.length <= 120) ? (v as string[]) : bad('a list'))
  a.metrics = list(r.metrics, 3)
  if (!a.metrics.length || a.metrics.some((id) => !m.metrics.some((q) => q.id === id))) bad('a measure')
  a.dims = list(r.dims ?? [], 2)
  const dim = (id: string) => (id === 'time' && m.date !== null) || m.dims.some((d) => d.id === id)
  if (a.dims.some((d) => !dim(d)) || new Set(a.dims).size !== a.dims.length) bad('a grouping')
  a.grain = oneOf(r.grain ?? 'month', UNITS) ?? bad('a time step')
  if (r.time) {
    const t = r.time as Record<string, unknown>
    if (!m.date) bad('a date')
    const unit = oneOf(t.unit, UNITS)
    const day = (v: unknown) => v === null || (typeof v === 'string' && parseIso(v) !== null)
    if (t.k === 'last' && unit && Number.isInteger(t.n) && (t.n as number) > 0 && (t.n as number) <= 3650) a.time = { k: 'last', n: t.n as number, unit }
    else if ((t.k === 'this' || t.k === 'prev') && unit) a.time = { k: t.k, unit }
    else if (t.k === 'abs' && day(t.from) && day(t.to) && (t.from || t.to)) a.time = { k: 'abs', from: t.from as string | null, to: t.to as string | null }
    else bad('a time')
  }
  if (r.filters !== undefined) {
    if (!Array.isArray(r.filters) || r.filters.length > 12) return bad('a filter')
    a.filters = r.filters.map((f: Record<string, unknown>) => {
      const d = m.dims.find((q) => q.id === f?.dim) ?? bad('a filter')
      return { dim: d.id, values: list(f.values, 40), not: f.not === true }
    })
  }
  const cmp = (v: unknown) => {
    const c = v as Record<string, unknown>
    return ops.has(c.op as string) && typeof c.value === 'number' && Number.isFinite(c.value) ? { op: c.op as CmpOp, value: c.value } : bad('a limit')
  }
  if (r.each) a.each = cmp(r.each)
  if (r.having) a.having = cmp(r.having)
  a.compare = r.compare ? (m.date ? oneOf(r.compare, ['previous', 'year'] as const) : null) ?? bad('a comparison') : null
  a.sort = r.sort ? oneOf(r.sort, ['most', 'least', 'grew', 'fell'] as const) ?? bad('an order') : null
  a.limit = r.limit ? (Number.isInteger(r.limit) && (r.limit as number) > 0 && (r.limit as number) <= 500 ? (r.limit as number) : bad('a limit')) : null
  a.per = r.per ? (typeof r.per === 'string' && m.dims.some((d) => d.id === r.per) ? r.per : bad('a grouping')) : null
  a.calc = r.calc ? oneOf(r.calc, ['share', 'running', 'smooth'] as const) ?? bad('a calculation') : null
  a.why = r.why === true
  return a
}

export const toIso = iso
