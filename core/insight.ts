import { addUnits, iso, weekday } from './engine/dates.ts'
import type { Database, Scope } from './engine/db.ts'
import type { Expr } from './sql/ast.ts'
import { showExpr } from './sql/ast.ts'
import { compareRange, niceRange, resolveTime, type Ask, type Filter } from './semantic/ask.ts'
import { px } from './semantic/compile.ts'
import { WEEKDAYS, type Metric, type Model } from './semantic/model.ts'

/** Why did a number change? Splits the change over every grouping and ranks what stands out. */
export interface DriverRow {
  value: string
  now: number
  before: number
  delta: number
  /** Part of the whole change that came from here. Null where parts don't add up. */
  share: number | null
}
export interface DriverSet {
  dim: string
  label: string
  rows: DriverRow[]
  /** How far the change is from being spread evenly: 0 even, 1 all in one place. */
  focus: number
}
export interface Drivers {
  metric: string
  now: number
  before: number
  against: string
  sets: DriverSet[]
  story: string
}

interface Range {
  from: number
  to: number
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`

export function filterSql(f: Filter, m: Model): string {
  const d = m.dims.find((x) => x.id === f.dim)!
  const vals = f.values.map((v) => (d.ordered ? String(Number(v)) : v === 'true' || v === 'false' ? v.toUpperCase() : quote(v)))
  return `${d.sql} ${vals.length === 1 ? `${f.not ? '<>' : '='} ${vals[0]}` : `${f.not ? 'NOT ' : ''}IN (${vals.join(', ')})`}`
}

function conditional(sql: string, cond: string): string {
  const e = px(sql)
  const go = (x: Expr): Expr => {
    if (x.k === 'bin') return { ...x, a: go(x.a), b: go(x.b) }
    if (x.k !== 'fn') return x
    const arg = x.args[0]!
    return arg.k === 'star' ? { k: 'fn', name: 'SUM', args: [{ k: 'case', whens: [{ when: px(cond), then: { k: 'num', v: 1 } }], other: { k: 'num', v: 0 } }], over: null } : { ...x, args: [{ k: 'case', whens: [{ when: px(cond), then: arg }], other: null }] }
  }
  return showExpr(go(e))
}

export function findDrivers(db: Database, scope: Scope, m: Model, metric: Metric, filters: Filter[], now: Range, bases: Range[], against: string): Drivers {
  const d = `${m.table}.${m.date}`
  const within = (r: Range) => `(${d} >= DATE '${iso(r.from)}' AND ${d} < DATE '${iso(r.to)}')`
  const inBase = bases.map(within).join(' OR ')
  const div = metric.additive ? bases.length : 1
  const where = [`(${within(now)} OR ${inBase})`, ...filters.map((f) => filterSql(f, m))].join(' AND ')
  const from = (sql: string) => `${m.table}${Object.entries(m.joins).filter(([t]) => `${sql} ${where}`.includes(`${t}.`)).map(([t, on]) => ` JOIN ${t} ON ${on}`).join('')}`
  const cur = conditional(metric.sql, within(now)), was = conditional(metric.sql, `(${inBase})`)
  const num = (v: unknown) => (typeof v === 'number' ? v : 0)
  const whole = db.query(`SELECT ${cur} AS now, ${was} AS was FROM ${from('')} WHERE ${where}`, { scope }).rows[0]!
  const total = num(whole[0]), base = num(whole[1]) / div, change = total - base

  const skip = new Set(filters.filter((f) => !f.not && f.values.length === 1).map((f) => f.dim))
  if (skip.has('country') || skip.has('city')) skip.add('region')
  if (skip.has('product')) ['brand', 'category', 'material'].forEach((x) => skip.add(x))
  const sets: DriverSet[] = []
  for (const dim of m.dims) {
    if (skip.has(dim.id) || dim.id === 'weekday' || dim.id === 'discount_step' || dim.id === 'material') continue
    const rows = db.query(`SELECT ${dim.sql} AS v, ${cur} AS now, ${was} AS was FROM ${from(dim.sql)} WHERE ${where} GROUP BY ${dim.sql}`, { scope }).rows.map((r): DriverRow => {
      const n = num(r[1]), b = num(r[2]) / div, key = r[0] === null ? '(blank)' : String(r[0])
      return { value: dim.names?.[key] ?? key, now: n, before: b, delta: n - b, share: metric.additive && change !== 0 ? (n - b) / change : null }
    })
    if (rows.length < 2) continue
    rows.sort((x, y) => (y.share ?? Math.abs(y.delta)) - (x.share ?? Math.abs(x.delta)))
    // Compare each value's part of the change with its normal part of the whole.
    let focus = 0
    if (metric.additive && base > 0) {
      const top = rows[0]!, normal = top.before / base
      focus = Math.max(0, Math.min(1, ((top.share ?? 0) - normal) / Math.max(0.05, 1 - normal))) * (Math.abs(top.delta) > 2 * Math.sqrt(Math.max(1, top.before)) || metric.format === 'money' ? 1 : 0.4)
      // Finer groupings find a “top” value by chance more often.
      focus /= 1 + Math.log10(rows.length) * 0.35
    } else if (!metric.additive) focus = Math.min(1, Math.abs(rows[0]!.delta) / Math.max(1e-9, Math.abs(base)) / 4) / (1 + Math.log10(rows.length))
    sets.push({ dim: dim.id, label: dim.label, rows: rows.slice(0, 6), focus })
  }
  sets.sort((a, b) => b.focus - a.focus)
  return { metric: metric.id, now: total, before: base, against, sets: sets.slice(0, 5), story: story(m, metric, total, base, against, sets) }
}

const pct = (x: number) => `${Math.round(x * 100)}%`
function story(m: Model, metric: Metric, now: number, before: number, against: string, sets: DriverSet[]): string {
  const label = metric.label.toLowerCase()
  if (before === 0) return now === 0 ? `There was no ${label} in either period.` : `There was no ${label} ${against}, so there is nothing to compare with.`
  const change = (now - before) / Math.abs(before)
  if (Math.abs(change) < 0.03) return `${metric.label} barely moved: ${change >= 0 ? 'up' : 'down'} ${(Math.abs(change) * 100).toFixed(1)}% ${against}. Nothing below needs explaining.`
  const head = `${metric.label} ${change >= 2 ? `rose to ${+(1 + change).toFixed(1)} times the level` : `${change > 0 ? 'rose' : 'fell'} ${pct(Math.abs(change))}`} ${change >= 2 ? against.replace(/^against/, 'of') : against}.`
  const s = sets[0], top = s?.rows[0]
  if (!s || !top) return head
  if (!metric.additive) return `${head} The largest move was ${top.value}. Averages don’t add up, so parts can’t be given a share of the change.`
  if (s.focus < 0.18) return `${head} The change is spread evenly: no single ${m.dims.find((d) => d.id === s.dim)!.label.toLowerCase()} or other group explains it.`
  const share = top.share ?? 0, normal = top.before / before
  return `${head} ${top.value} made up ${share > 1 ? 'more than all' : pct(share)} of the change, but is normally ${pct(normal)} of the total.${share > 1 ? ' Other parts moved the opposite way.' : ''}`
}

export function whyFor(db: Database, scope: Scope, m: Model, a: Ask): Drivers {
  const now = resolveTime(a.time, m), before = compareRange({ ...a, compare: a.compare ?? 'previous' }, m)!
  return findDrivers(db, scope, m, m.metrics.find((x) => x.id === a.metrics[0])!, a.filters, now, [before], `against ${niceRange(before)}`)
}

/** Something that happened which the previous weeks would not have predicted. */
export interface Alert {
  id: string
  metric: 'orders' | 'refunds'
  up: boolean
  /** Whether this is likely unwelcome. */
  bad: boolean
  title: string
  filters: Filter[]
  from: string
  to: string
  actual: number
  expected: number
  /** Distance from normal, in standard deviations. */
  score: number
  series: { day: string; value: number; expected: number | null; low: number | null; high: number | null }[]
}

const LOOK = 14, WEEKS = 5, CHART = 35
const MIN_SCORE = 5.5, PAIR_SCORE = 3.8, MIN_CHANGE = 0.35, MIN_COUNT = 15

interface Slice {
  key: string
  parts: Record<string, string>
  metric: Alert['metric']
  days: Float64Array
}

/** Compares each recent day with the same weekday in the five weeks before, for every slice. */
export function findAlerts(db: Database, scope: Scope, m: Model, lastFull: number): Alert[] {
  const start = lastFull - LOOK - WEEKS * 7 - 21, n = lastFull - start + 1
  const since = `ordered_on >= DATE '${iso(start)}' AND ordered_on < DATE '${iso(lastFull + 1)}'`
  const slices = new Map<string, Slice>()
  const add = (metric: Alert['metric'], parts: Record<string, string>, day: number, v: number) => {
    const key = `${metric}|${Object.entries(parts).map(([k, x]) => `${k}=${x}`).join('&')}`
    let s = slices.get(key)
    if (!s) slices.set(key, (s = { key, parts, metric, days: new Float64Array(n) }))
    s.days[day]! += v
  }
  const base = Date.parse(iso(start)) / 864e5
  const at = (v: unknown) => Date.parse(v as string) / 864e5 - base
  for (const [d, country, channel, orders, refunds] of db.query(`SELECT ordered_on, country, channel, COUNT(*), SUM(refunded) FROM orders WHERE ${since} GROUP BY ordered_on, country, channel`, { scope, maxRows: 1e6, useCache: false }).rows) {
    const i = at(d), o = orders as number, r = refunds as number
    const c = country as string, h = channel as string
    add('orders', {}, i, o)
    add('orders', { country: c }, i, o)
    add('orders', { channel: h }, i, o)
    add('orders', { country: c, channel: h }, i, o)
    add('refunds', { country: c }, i, r)
    add('refunds', { channel: h }, i, r)
  }
  for (const [d, country, category, orders] of db.query(`SELECT ordered_on, country, category, COUNT(*) FROM orders WHERE ${since} GROUP BY ordered_on, country, category`, { scope, maxRows: 1e6, useCache: false }).rows) {
    add('orders', { category: category as string }, at(d), orders as number)
    add('orders', { country: country as string, category: category as string }, at(d), orders as number)
  }
  for (const [d, brand, refunds] of db.query(`SELECT o.ordered_on, p.brand, SUM(o.refunded) FROM orders o JOIN products p ON p.product_id = o.product_id WHERE o.${since.replace('AND ordered_on', 'AND o.ordered_on')} GROUP BY o.ordered_on, p.brand`, { scope, maxRows: 1e6, useCache: false }).rows) add('refunds', { brand: brand as string }, at(d), refunds as number)

  const normal = (s: Slice, i: number): { mid: number; sd: number; mean: number } | null => {
    const past: number[] = []
    let sum = 0
    for (let j = Math.max(0, i - WEEKS * 7); j < i; j++) sum += s.days[j]!
    const mean = sum / Math.max(1, Math.min(i, WEEKS * 7))
    for (let w = 1; w <= WEEKS && i - 7 * w >= 0; w++) past.push(s.days[i - 7 * w]!)
    if (past.length < 4) return null
    past.sort((a, b) => a - b)
    const mid = median(past), spread = median(past.map((x) => Math.abs(x - mid)).sort((a, b) => a - b)) * 1.4826
    // Counts vary by about their square root even when nothing is going on.
    return { mid, mean, sd: Math.max(spread, 1.15 * Math.sqrt(Math.max(mid, mean)), 1.2) }
  }
  interface Hit { s: Slice; i: number; mid: number; delta: number; z: number }
  const hits: Hit[] = []
  // Five weekdays can be low or high by luck, so a day must also stand out from the average day.
  const measure = (s: Slice, i: number) => {
    const e = i >= 0 && i < n ? normal(s, i) : null
    if (!e) return null
    const v = s.days[i]!, up = v > e.mid
    const safe = v - (up ? Math.max(e.mid, e.mean) : Math.min(e.mid, e.mean))
    // Uneven weeks explain a slow day, but not sales all but stopping, so a stop is judged by counting noise alone.
    const low = Math.min(e.mid, e.mean), sd = v <= low * 0.15 ? 1.15 * Math.sqrt(low) : e.sd
    return { mid: e.mid, delta: v - e.mid, z: safe > 0 === up ? safe / sd : 0 }
  }
  for (const s of slices.values())
    for (let i = n - LOOK; i < n; i++) {
      const e = measure(s, i)
      if (!e) continue
      const { delta, z } = e
      // A total stop can only fall so far, so two bad days in a row also count.
      const near = [measure(s, i - 1), measure(s, i + 1)].some((x) => x && x.z * z > 0 && Math.abs(x.z) >= PAIR_SCORE && Math.abs(x.delta) >= 0.7 * x.mid)
      const strong = Math.abs(z) >= MIN_SCORE || (Math.abs(z) >= PAIR_SCORE && near && Math.abs(delta) >= 0.7 * e.mid)
      if (strong && Math.abs(delta) >= (s.metric === 'refunds' ? 10 : MIN_COUNT) && Math.abs(delta) >= MIN_CHANGE * e.mid) hits.push({ s, i, mid: e.mid, delta, z })
    }
  // Keep the sharpest description of each event, and drop slices that only echo it.
  hits.sort((a, b) => Number(a.s.metric === 'refunds') - Number(b.s.metric === 'refunds') || Math.abs(b.z) - Math.abs(a.z))
  const kept: Hit[] = []
  for (const h of hits) {
    const echo = kept.some((k) => {
      if (k.i !== h.i || k.delta > 0 !== h.delta > 0) return false
      // More orders bring more refunds with them.
      const follows = k.s.metric === 'orders' && h.s.metric === 'refunds' && h.delta > 0
      if (k.s.metric !== h.s.metric && !follows) return false
      if (Object.entries(h.s.parts).some(([d, v]) => k.s.parts[d] !== undefined && k.s.parts[d] !== v)) return false
      return follows || Math.abs(h.delta) <= Math.abs(k.delta) * 1.5
    })
    if (!echo) kept.push(h)
  }
  const groups = new Map<string, Hit[]>()
  for (const h of kept) {
    const id = `${h.s.key}|${h.delta > 0}`, list = groups.get(id) ?? []
    list.push(h)
    groups.set(id, list)
  }
  const out: Alert[] = []
  for (const list of groups.values()) {
    list.sort((a, b) => a.i - b.i)
    let run: Hit[] = []
    const flush = () => {
      if (!run.length) return
      const s = run[0]!.s, up = run[0]!.delta > 0, a = start + run[0]!.i, b = start + run[run.length - 1]!.i
      const actual = run.reduce((x, h) => x + h.s.days[h.i]!, 0), expected = run.reduce((x, h) => x + h.mid, 0)
      const series: Alert['series'] = []
      for (let i = Math.max(0, n - CHART); i < n; i++) {
        const e = normal(s, i)
        series.push({ day: iso(start + i), value: s.days[i]!, expected: e?.mid ?? null, low: e ? Math.max(0, e.mid - 3 * e.sd) : null, high: e ? e.mid + 3 * e.sd : null })
      }
      const where = ['country', 'channel', 'category', 'brand'].flatMap((k) => (s.parts[k] ? [s.parts[k]!] : [])).join(' · ')
      const change = Math.abs(actual - expected) / Math.max(1, expected)
      const how = up ? (change >= 1 ? `${+(actual / Math.max(1, expected)).toFixed(1)} times the usual number` : `${pct(change)} above normal`) : `${pct(change)} below normal`
      out.push({
        id: `${s.key}|${iso(a)}`, metric: s.metric, up, bad: s.metric === 'refunds' ? up : !up,
        title: `${where ? `${where}: ` : ''}${s.metric} ${how}`,
        filters: Object.entries(s.parts).map(([dim, v]) => ({ dim, values: [v], not: false })),
        from: iso(a), to: iso(b), actual, expected, score: Math.max(...run.map((h) => Math.abs(h.z))), series,
      })
      run = []
    }
    for (const h of list) {
      if (run.length && h.i > run[run.length - 1]!.i + 1) flush()
      run.push(h)
    }
    flush()
  }
  return out.sort((a, b) => (a.to === b.to ? b.score - a.score : a.to < b.to ? 1 : -1))
}

const median = (xs: number[]) => (xs.length % 2 ? xs[(xs.length - 1) / 2]! : (xs[xs.length / 2 - 1]! + xs[xs.length / 2]!) / 2)

export function alertDrivers(db: Database, scope: Scope, m: Model, a: Alert): Drivers {
  const day = (s: string) => Date.parse(s) / 864e5
  const from = day(a.from), to = day(a.to) + 1
  const bases = [1, 2, 3, 4].map((w) => ({ from: addUnits(from, 'week', -w), to: addUnits(to, 'week', -w) })).filter((r) => to - from <= 7 || r.to <= from)
  const days = to - from === 1 ? `the four ${WEEKDAYS[weekday(from)]}s before` : 'the same days in the four weeks before'
  return findDrivers(db, scope, m, m.metrics.find((x) => x.id === a.metric)!, a.filters, { from, to }, bases, `against ${days}`)
}
