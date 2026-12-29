import { addUnits, iso, trunc } from '../engine/dates.ts'
import type { Answer } from '../engine/db.ts'
import type { Value } from '../engine/column.ts'
import type { Expr, FromItem, OrderItem, Select } from '../sql/ast.ts'
import { parseSql } from '../sql/parser.ts'
import { compareRange, niceRange, resolveTime, timeLabel, type Ask } from './ask.ts'
import type { Dimension, Metric, Model } from './model.ts'

const parsed = new Map<string, Expr>()
/** Reads a snippet of SQL from the model. */
export function px(sql: string): Expr {
  let e = parsed.get(sql)
  if (!e) parsed.set(sql, (e = parseSql(`SELECT ${sql} FROM x`).q.items[0]!.e))
  return e
}
const bin = (op: Extract<Expr, { k: 'bin' }>['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b })
const and = (xs: Expr[]): Expr | null => xs.reduce<Expr | null>((a, b) => (a ? bin('AND', a, b) : b), null)
const name = (n: string): Expr => ({ k: 'col', table: null, name: n })
const num = (v: number): Expr => ({ k: 'num', v })
const day = (d: number): Expr => ({ k: 'date', v: iso(d) })

function map(e: Expr, f: (e: Expr) => Expr | null): Expr {
  const hit = f(e)
  if (hit) return hit
  const go = (x: Expr) => map(x, f)
  switch (e.k) {
    case 'unary': case 'cast': case 'isnull': return { ...e, e: go(e.e) }
    case 'bin': return { ...e, a: go(e.a), b: go(e.b) }
    case 'in': return { ...e, e: go(e.e), list: e.list.map(go) }
    case 'between': return { ...e, e: go(e.e), lo: go(e.lo), hi: go(e.hi) }
    case 'like': return { ...e, e: go(e.e), p: go(e.p) }
    case 'case': return { ...e, whens: e.whens.map((w) => ({ when: go(w.when), then: go(w.then) })), other: e.other ? go(e.other) : null }
    case 'fn': return { ...e, args: e.args.map(go), over: e.over ? { ...e.over, partition: e.over.partition.map(go), order: e.over.order.map((o) => ({ ...o, e: go(o.e) })) } : (e.over ?? null) }
    default: return e
  }
}
/** The same total, counting only rows that meet a condition. */
const when = (e: Expr, cond: Expr): Expr =>
  map(e, (x) => {
    if (x.k !== 'fn' || !['SUM', 'COUNT', 'AVG', 'MIN', 'MAX'].includes(x.name)) return null
    if (x.args[0]!.k === 'star') return { k: 'fn', name: 'SUM', args: [{ k: 'case', whens: [{ when: cond, then: num(1) }], other: num(0) }], over: null }
    return { ...x, args: [{ k: 'case', whens: [{ when: cond, then: x.args[0]! }], other: null }] }
  })

export interface Role {
  role: 'dim' | 'metric' | 'before' | 'share' | 'calc' | 'place'
  id: string
}
export interface Compiled {
  q: Select
  roles: Role[]
  /** Set when time is split in two and has to be laid over itself afterwards. */
  overlay: { from: number; to: number; bFrom: number; bTo: number } | null
  notes: string[]
}

const DEFAULT_ROWS = 20
export const MAX_SERIES = 7

export function compile(a: Ask, m: Model): Compiled {
  const notes: string[] = []
  const metric = (id: string): Metric => m.metrics.find((x) => x.id === id)!
  const dim = (id: string): Dimension => m.dims.find((x) => x.id === id)!
  const dateCol: Expr = { k: 'col', table: m.table, name: m.date ?? '' }
  const dimSql = (id: string): Expr => (id === 'time' ? (a.grain === 'day' ? dateCol : { k: 'fn', name: 'DATE_TRUNC', args: [{ k: 'str', v: a.grain }, dateCol] }) : px(dim(id).sql))
  const dimName = (id: string) => (id === 'time' ? a.grain : id)
  const roles: Role[] = []

  const range = resolveTime(a.time, m), before = compareRange(a, m)
  const inside = (r: { from: number; to: number }) => bin('AND', bin('>=', dateCol, day(r.from)), bin('<', dateCol, day(r.to)))
  const timed = a.dims.includes('time')
  const where: Expr[] = []
  if (a.each) where.push(bin(a.each.op, { k: 'col', table: m.table, name: 'revenue' }, num(a.each.value)))
  for (const f of a.filters) {
    const e = px(dim(f.dim).sql), d = dim(f.dim)
    const vals: Expr[] = f.values.map((v) => (d.names && v === 'true' ? { k: 'bool', v: true } : d.names && v === 'false' ? { k: 'bool', v: false } : d.ordered ? num(Number(v)) : { k: 'str', v }))
    where.push(vals.length === 1 ? bin(f.not ? '<>' : '=', e, vals[0]!) : { k: 'in', e, list: vals, not: f.not })
  }
  const dates: Expr[] = []
  if (before) dates.push(before.to === range.from ? inside({ from: before.from, to: range.to }) : bin('OR', inside(before), inside(range)))
  else if (a.time) {
    if (a.time.k !== 'abs' || a.time.from) dates.push(bin('>=', dateCol, day(range.from)))
    if (range.to <= m.today) dates.push(bin('<', dateCol, day(range.to)))
  }

  const items: Select['items'] = [], group: Expr[] = [], order: OrderItem[] = []
  const add = (e: Expr, alias: string, role: Role) => {
    items.push({ e, alias })
    roles.push(role)
  }
  for (const id of a.dims) {
    add(dimSql(id), dimName(id), { role: 'dim', id })
    group.push(dimSql(id))
  }
  const split = before && !timed
  for (const id of a.metrics) add(split ? when(px(metric(id).sql), bin('>=', dateCol, day(range.from))) : px(metric(id).sql), id, { role: 'metric', id })
  if (split) for (const id of a.metrics) add(when(px(metric(id).sql), bin('<', dateCol, day(before.to))), `${id}_before`, { role: 'before', id })

  const lead = a.metrics[0]!, leadSql = px(metric(lead).sql)
  if (a.calc === 'share' && metric(lead).additive && !split) {
    const part: Expr[] = timed && a.dims.length === 2 ? [dimSql('time')] : []
    add(bin('/', leadSql, { k: 'fn', name: 'SUM', args: [leadSql], over: { partition: part, order: [], frame: null } }), 'share', { role: 'share', id: lead })
  }
  if ((a.calc === 'running' || a.calc === 'smooth') && timed) {
    const part = a.dims.filter((d) => d !== 'time').map(dimSql)
    const smooth = a.calc === 'smooth'
    if (smooth || metric(lead).additive)
      add({ k: 'fn', name: smooth ? 'AVG' : 'SUM', args: [leadSql], over: { partition: part, order: [{ e: dimSql('time'), desc: false }], frame: smooth ? { from: { kind: 'offset', n: 6, dir: 'preceding' }, to: { kind: 'current' } } : null } }, smooth ? 'smoothed' : 'running_total', { role: 'calc', id: lead })
  }

  const sources = new Set<string>()
  const collect = (e: Expr) => map(e, (x) => {
    if (x.k === 'col' && x.table && x.table !== m.table) sources.add(x.table)
    return null
  })
  ;[...items.map((i) => i.e), ...where].forEach(collect)
  const from: FromItem[] = [{ table: m.table, sub: null, alias: m.table, join: 'from', on: null }]
  for (const s of sources) from.push({ table: s, sub: null, alias: s, join: 'inner', on: px(m.joins[s]!) })

  const having = a.having ? bin(a.having.op, leadSql, num(metric(lead).format === 'percent' ? a.having.value / 100 : a.having.value)) : null
  let q: Select = { with: [], distinct: false, items, from, where: and([...where, ...dates]), group, having, order, limit: null, offset: 0 }
  const others = a.dims.filter((d) => d !== 'time')

  if (timed) {
    order.push(...a.dims.slice().sort((x) => (x === 'time' ? -1 : 1)).map((d) => ({ e: name(dimName(d)), desc: false })))
    // Too many lines to read: keep the largest few, chosen by a first query over the same rows.
    const d = others[0]
    if (d) {
      const chosen = a.filters.find((f) => f.dim === d && !f.not)?.values.length ?? Infinity
      const count = Math.min(dim(d).values.length || 99, chosen)
      const keep = a.limit ?? (count > MAX_SERIES ? MAX_SERIES : null)
      if (keep !== null) {
        const top: Select = { ...q, with: [], items: [{ e: dimSql(d), alias: d }], group: [dimSql(d)], having: null, order: [{ e: leadSql, desc: a.sort !== 'least' }, { e: dimSql(d), desc: false }], limit: keep }
        q = { ...q, with: [{ name: 'top', q: strip(top, m.table) }], from: [...q.from, { table: 'top', sub: null, alias: 'top', join: 'inner', on: bin('=', { k: 'col', table: 'top', name: d }, dimSql(d)) }] }
        notes.push(`Showing the ${keep} ${a.sort === 'least' ? 'smallest' : 'largest'} ${dim(d).plural}.`)
      }
    }
  } else if (a.per && others.length) {
    // Rank inside each group, then keep the first few of each.
    const inner: Select = { ...q, items: [...items, { e: { k: 'fn', name: 'ROW_NUMBER', args: [], over: { partition: [dimSql(a.per)], order: [{ e: leadSql, desc: a.sort !== 'least' }, { e: dimSql(others.find((d) => d !== a.per)!), desc: false }], frame: null } }, alias: 'place' }], order: [] }
    roles.push({ role: 'place', id: 'place' })
    q = {
      with: [{ name: 'ranked', q: strip(inner, m.table) }], distinct: false, items: roles.map((r, i) => ({ e: name(i < items.length ? items[i]!.alias! : 'place'), alias: null })),
      from: [{ table: 'ranked', sub: null, alias: 'ranked', join: 'from', on: null }], where: bin('<=', name('place'), num(a.limit ?? 3)), group: [], having: null,
      order: [{ e: name(dimName(a.per)), desc: false }, { e: name('place'), desc: false }], limit: null, offset: 0,
    }
  } else if (others.length) {
    const natural = others.every((d) => dim(d).ordered) && !a.sort
    if (natural || others.length === 2) order.push(...a.dims.map((d) => ({ e: name(dimName(d)), desc: false })))
    else {
      const desc = a.sort !== 'least' && a.sort !== 'fell'
      const byChange = (a.sort === 'grew' || a.sort === 'fell') && split
      order.push({ e: byChange ? bin('/', bin('-', name(lead), name(`${lead}_before`)), name(`${lead}_before`)) : name(lead), desc }, { e: name(dimName(others[0]!)), desc: false })
      if (byChange) {
        // Aliases can't be combined inside ORDER BY, so spell the change out.
        const cur = items[a.dims.length]!.e, was = items[a.dims.length + a.metrics.length]!.e
        order[0] = { e: metric(lead).additive ? bin('/', bin('-', cur, was), was) : bin('-', cur, was), desc }
      }
      const size = dim(others[0]!).values.length || 99
      q.limit = a.limit ?? (size > 30 ? DEFAULT_ROWS : null)
      if (a.limit === null && q.limit) notes.push(a.filters.length ? `Showing at most ${q.limit} ${dim(others[0]!).plural}.` : `Showing the first ${q.limit} of ${size} ${dim(others[0]!).plural}.`)
    }
  }
  if (timed && a.grain !== 'day') {
    // Part-periods at the ends look like dips. Say so.
    const early = trunc(a.grain, range.from) !== range.from, late = addUnits(trunc(a.grain, range.to - 1), a.grain, 1) !== range.to
    if (early || late) notes.push(`The ${early && late ? `first and last ${a.grain}s are` : `${early ? 'first' : 'last'} ${a.grain} is`} incomplete.`)
  }
  if (before) notes.push(`Compared with ${niceRange(before)}.`)
  return { q: strip(q, m.table), roles, overlay: before && timed ? { ...range, bFrom: before.from, bTo: before.to } : null, notes }
}

/** Drops table names where only one table is in play, to keep the SQL easy to read. */
function strip(q: Select, table: string): Select {
  if (q.from.length > 1) return q
  const f = (e: Expr) => map(e, (x) => (x.k === 'col' && x.table === table ? { ...x, table: null } : null))
  return { ...q, items: q.items.map((i) => {
    const e = f(i.e)
    return { e, alias: e.k === 'col' && e.name === i.alias ? null : i.alias }
  }), where: q.where && f(q.where), group: q.group.map(f), having: q.having && f(q.having), order: q.order.map((o) => ({ ...o, e: f(o.e) })) }
}

/** Results in the form charts use: one record per mark. */
export interface Point {
  keys: string[]
  values: (number | null)[]
  before: (number | null)[]
  share: number | null
  calc: number | null
}

export function shape(ans: Pick<Answer, 'rows'>, c: Compiled, a: Ask): Point[] {
  const at = (role: Role['role']) => c.roles.flatMap((r, i) => (r.role === role ? [i] : []))
  const dims = at('dim'), vals = at('metric'), befores = at('before'), share = at('share')[0], calc = at('calc')[0]
  const n = (v: Value | undefined) => (typeof v === 'number' ? v : v === true ? 1 : v === false ? 0 : null)
  const points = ans.rows.map((r) => ({
    keys: dims.map((i) => (r[i] === null ? '(blank)' : String(r[i]))),
    values: vals.map((i) => n(r[i])), before: befores.map((i) => n(r[i])),
    share: share === undefined ? null : n(r[share]), calc: calc === undefined ? null : n(r[calc]),
  }))
  const o = c.overlay
  if (!o) return points
  // Lay the earlier stretch over the later one, step by step.
  const t = a.dims.indexOf('time'), step = new Map<string, string>()
  for (let i = 0; i < 1000; i++) {
    const now = addUnits(trunc(a.grain, o.from), a.grain, i)
    if (now >= o.to) break
    step.set(iso(addUnits(trunc(a.grain, o.bFrom), a.grain, i)), iso(now))
  }
  const first = iso(trunc(a.grain, o.from))
  const out = new Map<string, Point>()
  for (const p of points) if (p.keys[t]! >= first) out.set(p.keys.join('|'), { ...p, before: p.values.map(() => null) })
  for (const p of points) {
    const to = p.keys[t]! < iso(o.bTo) ? step.get(p.keys[t]!) : undefined
    if (!to) continue
    const keys = p.keys.map((k, i) => (i === t ? to : k)), id = keys.join('|')
    const hit = out.get(id)
    if (hit) hit.before = p.values
  }
  return [...out.values()]
}

export type ChartKind = 'stat' | 'bars' | 'columns' | 'line' | 'map' | 'heat' | 'scatter' | 'table'

/** Charts that suit the question, best first. */
export function chartsFor(a: Ask, m: Model, count: number): ChartKind[] {
  const others = a.dims.filter((d) => d !== 'time'), timed = a.dims.includes('time')
  if (!a.dims.length) return ['stat', 'table']
  if (timed) return others.length ? ['line', 'columns', 'table'] : count <= 8 ? ['columns', 'line', 'table'] : ['line', 'columns', 'table']
  if (others.length === 2) return a.per ? ['bars', 'table'] : ['heat', 'table']
  const d = others[0]!, moved = a.sort === 'grew' || a.sort === 'fell'
  const out: ChartKind[] = []
  // A map shades the size of each country, which would hide a ranking by change.
  if (moved) out.push('bars')
  if (a.metrics.length > 1) out.push('scatter')
  if (d === 'country' && m.dataset === 'shop' && !a.limit) out.push('map')
  if (m.dims.find((x) => x.id === d)!.ordered) out.push('columns', 'bars')
  else if (!moved) out.push('bars')
  if (d === 'country' && m.dataset === 'shop' && a.limit) out.push('map')
  return [...out, 'table']
}

export function title(a: Ask, m: Model): string {
  const label = (id: string) => m.metrics.find((x) => x.id === id)!.label
  const dn = (id: string) => (id === 'time' ? a.grain : m.dims.find((d) => d.id === id)!.label.toLowerCase())
  const low = (s: string, i: number) => (i ? s.toLowerCase() : s)
  const vals = (f: Ask['filters'][number]) => {
    const d = m.dims.find((x) => x.id === f.dim)!, n = f.values.map((v) => d.names?.[v] ?? v)
    return `${f.not ? 'not ' : ''}${n.length > 3 ? `${n.length} ${d.plural}` : n.join(' and ')}`
  }
  const what = a.metrics.map((id, i) => low(label(id), i)).join(' and ')
  const by = a.per ? ` for the top ${a.limit ?? 3} ${m.dims.find((d) => d.id === a.dims.find((x) => x !== a.per))!.plural} in each ${dn(a.per)}` : a.dims.length ? ` by ${a.dims.map(dn).join(' and ')}` : ''
  const share = a.calc === 'share' ? 'Share of ' : a.calc === 'running' ? 'Running total of ' : ''
  return `${a.why ? 'What changed: ' : ''}${share ? share + what.toLowerCase() : what}${by}${a.sort === 'grew' ? ', largest rise first' : a.sort === 'fell' ? ', largest fall first' : ''}${a.filters.length ? `, ${a.filters.map(vals).join(', ')}` : ''}${a.time ? `, ${/^\d|^[A-Z][a-z]{2}\b/.test(timeLabel(a.time)) ? timeLabel(a.time) : timeLabel(a.time).toLowerCase()}` : ''}`
}
