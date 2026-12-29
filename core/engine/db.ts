import { ident, showSelect, SqlError, type Expr, type Select } from '../sql/ast.ts'
import { parseSql } from '../sql/parser.ts'
import { bind, nearest, type Logical, type Source } from './bind.ts'
import type { Value } from './column.ts'
import { iso } from './dates.ts'
import { directRanges, execute, keyRange, only, valueAt, type PlanNode, type Result, type Route } from './exec.ts'
import { columnsOf, evaluate, type BExpr, type Vec } from './expr.ts'
import { selectivity, zone } from './scan.ts'
import { Table, type Row } from './table.ts'
import { useView, View, type Change, type ViewDef } from './views.ts'

/** What a person may see. The engine adds it to every scan, below anything a query can say. */
export interface Scope {
  /** Only rows whose region matches. Applies to every table that has a region column. */
  region: string | null
  hidden: readonly string[]
  /** Tables this person may not open at all. */
  tables?: readonly string[]
}
export const OPEN: Scope = { region: null, hidden: [] }

export interface Candidate {
  name: string
  kind: 'table' | 'view'
  cost: number | null
  rows: number | null
  /** Why it could not be used. */
  why: string | null
  chosen: boolean
}

export interface Answer {
  columns: Result['columns']
  rows: Value[][]
  total: number
  sql: string
  plan: PlanNode
  candidates: Candidate[]
  ms: number
  cached: boolean
  rowsRead: number
  segments: number
  skipped: number
}

export interface RunOptions {
  scope?: Scope
  /** Read from this table or view whatever the estimate says. Used by tests and the plan panel. */
  force?: string
  useCache?: boolean
  maxRows?: number
}

interface CacheEntry {
  answer: Answer
  deps: { table: string; filter: BExpr[] }[]
}

export function describe(e: BExpr): string {
  const s = (x: BExpr) => describe(x)
  switch (e.k) {
    case 'col':
      return e.name
    case 'lit':
      return e.v === null ? 'null' : e.type === 'date' ? iso(e.v as number) : typeof e.v === 'string' ? `‘${e.v}’` : String(e.v)
    case 'arith':
      return `(${s(e.a)} ${e.op} ${s(e.b)})`
    case 'cmp':
      return `${s(e.a)} ${e.op} ${s(e.b)}`
    case 'and':
      return `${s(e.a)} and ${s(e.b)}`
    case 'or':
      return `(${s(e.a)} or ${s(e.b)})`
    case 'not':
      return `not (${s(e.e)})`
    case 'isnull':
      return `${s(e.e)} is ${e.not ? 'not ' : ''}null`
    case 'in':
      return `${s(e.e)} in (${e.list.slice(0, 4).map((v) => s({ k: 'lit', v, type: e.e.type })).join(', ')}${e.list.length > 4 ? ', …' : ''})`
    case 'like':
      return `${s(e.e)} like ‘${e.p}’`
    case 'case':
      return 'case …'
    case 'call':
      return e.fn === 'DATE_TRUNC' ? `${e.unit} of ${s(e.args[0]!)}` : `${e.fn.toLowerCase()}(${e.args.map(s).join(', ')})`
  }
}

export class Database {
  readonly tables = new Map<string, Table>()
  readonly views = new Map<string, View>()
  private readonly cache = new Map<string, CacheEntry>()
  readonly cacheStats = { hits: 0, misses: 0, kept: 0, dropped: 0 }

  add(t: Table): void {
    this.tables.set(t.name, t)
    this.forget(t.name)
  }
  drop(name: string): void {
    this.tables.delete(name)
    this.forget(name)
  }
  private forget(table: string): void {
    for (const [k, e] of this.cache) if (e.deps.some((d) => d.table === table)) this.cache.delete(k)
  }

  addView(def: ViewDef): View {
    const base = this.tables.get(def.base)
    if (!base) throw new Error(`No table ${def.base}`)
    const v = new View(def, base)
    this.views.set(def.name, v)
    return v
  }

  insert(table: string, rows: readonly Row[]): void {
    const t = this.tables.get(table)!
    const changes: Change[] = rows.map((r) => {
      const at = t.append(r)
      return { before: null, after: this.image(t, at) }
    })
    this.changed(t, changes)
  }

  update(table: string, edits: readonly { row: number; set: Row }[]): void {
    const t = this.tables.get(table)!
    const changes: Change[] = edits.map(({ row, set }) => {
      const before = this.image(t, row)
      for (const [k, v] of Object.entries(set)) {
        const c = t.col(k)!
        c.setRaw(row, c.encode(v))
      }
      return { before, after: this.image(t, row) }
    })
    this.changed(t, changes)
  }

  private image(t: Table, row: number): Record<string, number | null> {
    const o: Record<string, number | null> = {}
    for (const c of t.columns) o[c.name] = c.getRaw(row)
    return o
  }

  private changed(t: Table, changes: Change[]): void {
    if (!changes.length) return
    t.version++
    for (const v of this.views.values()) if (v.def.base === t.name) v.maintain(changes)
    this.invalidate(t, changes)
  }

  /**
   * An answer depends only on the rows its scans let through. If no changed row passes a scan's
   * tests, before or after the change, that scan returns exactly what it did, and the answer stands.
   */
  private invalidate(t: Table, changes: Change[]): void {
    const images = changes.flatMap((c) => (c.before ? [c.before, c.after] : [c.after]))
    const n = images.length, vecs = new Map<string, Vec>()
    const get = (key: string): Vec => {
      const name = key.slice(key.indexOf('.') + 1)
      let v = vecs.get(name)
      if (!v) {
        const c = t.col(name)!, d = new Float64Array(n), nul = new Uint8Array(n)
        images.forEach((r, i) => {
          const x = r[name]
          if (x === null || x === undefined) nul[i] = 1
          else d[i] = x
        })
        vecs.set(name, (v = { n, type: c.type, d, nul, dict: c.dict?.values ?? null, scale: c.scale }))
      }
      return v
    }
    const hits = (filter: BExpr[]): boolean => {
      const pass = new Uint8Array(n).fill(1)
      for (const f of filter) {
        const r = evaluate(f, { n, get })
        for (let i = 0; i < n; i++) if (!r.d[i] || r.nul?.[i]) pass[i] = 0
      }
      return pass.includes(1)
    }
    for (const [key, e] of this.cache) {
      const mine = e.deps.filter((d) => d.table === t.name)
      if (!mine.length) continue
      if (mine.some((d) => hits(d.filter))) {
        this.cache.delete(key)
        this.cacheStats.dropped++
      } else this.cacheStats.kept++
    }
  }

  get cacheSize(): number {
    return this.cache.size
  }
  clearCache(): void {
    this.cache.clear()
  }

  query(sql: string, opts: RunOptions = {}): Answer {
    return this.run(parseSql(sql).q, opts)
  }

  run(q: Select, opts: RunOptions = {}): Answer {
    const scope = opts.scope ?? OPEN
    const sql = showSelect(q)
    const key = `${JSON.stringify([scope.region, scope.hidden, scope.tables ?? [], opts.maxRows ?? 0])}|${sql}`
    const useCache = opts.useCache !== false && !opts.force
    if (useCache) {
      const hit = this.cache.get(key)
      if (hit) {
        this.cacheStats.hits++
        this.cache.delete(key)
        this.cache.set(key, hit)
        return { ...hit.answer, cached: true, ms: 0 }
      }
      this.cacheStats.misses++
    }
    const t0 = performance.now()
    const deps: CacheEntry['deps'] = []
    const r = this.execute(q, scope, new Map(), deps, opts.force ?? null)
    const cap = opts.maxRows ?? 10000, n = Math.min(cap, r.result.rows)
    const rows: Value[][] = Array.from({ length: n }, (_, i) => r.result.vecs.map((v) => valueAt(v, i)))
    const answer: Answer = { columns: r.result.columns, rows, total: r.result.rows, sql, plan: r.plan, candidates: r.candidates, ms: performance.now() - t0, cached: false, rowsRead: r.rowsRead, segments: r.segments, skipped: r.skipped }
    if (useCache) {
      this.cache.set(key, { answer, deps })
      if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!)
    }
    return answer
  }

  private execute(q: Select, scope: Scope, outer: Map<string, Table>, deps: CacheEntry['deps'], force: string | null): { result: Result; plan: PlanNode; candidates: Candidate[]; rowsRead: number; segments: number; skipped: number } {
    const extra = { rowsRead: 0, segments: 0, skipped: 0 }
    const inner: PlanNode[] = []
    let innerCandidates: Candidate[] = []
    const named = new Map(outer)
    const derive = (sub: Select, name: string): Table => {
      const r = this.execute(sub, scope, named, deps, force)
      extra.rowsRead += r.rowsRead
      extra.segments += r.segments
      extra.skipped += r.skipped
      inner.push({ ...r.plan, notes: [`builds ${name}`, ...r.plan.notes] })
      if (!innerCandidates.length) innerCandidates = r.candidates
      const t = new Table(name, r.result.columns)
      const cols = t.columns
      for (let i = 0; i < r.result.rows; i++)
        t.appendRaw(r.result.vecs.map((v, j) => (v.nul?.[i] ? null : v.dict ? cols[j]!.dict!.code(v.dict[v.d[i]!]!) : cols[j]!.scale === v.scale ? v.d[i]! : (v.d[i]! / v.scale) * cols[j]!.scale)))
      return t
    }
    for (const w of q.with) named.set(w.name, derive(w.q, w.name))

    const hidden = new Set(scope.hidden)
    const sources: Source[] = q.from.map((f, idx) => {
      if (f.sub) return { idx, alias: f.alias, table: derive(f.sub, f.alias), base: false, join: f.join, filter: [], guard: null, denied: new Set() }
      const own = named.get(f.table!)
      if (own) return { idx, alias: f.alias, table: own, base: false, join: f.join, filter: [], guard: null, denied: new Set() }
      const t = scope.tables?.includes(f.table!) ? undefined : this.tables.get(f.table!)
      if (!t) {
        const near = nearest(f.table!, [...this.tables.keys(), ...named.keys()].filter((n) => !scope.tables?.includes(n)))
        throw new SqlError(`There is no table called ${f.table}.${near ? ` Did you mean ${near}?` : ''}`, f.at ?? null)
      }
      const filter: BExpr[] = []
      let guard: BExpr | null = null
      if (scope.region && t.col('region')) {
        guard = { k: 'cmp', op: '=', a: { k: 'col', key: `${idx}.region`, src: idx, name: 'region', type: 'text' }, b: { k: 'lit', v: scope.region, type: 'text' }, type: 'bool' }
        filter.push(guard)
      }
      return { idx, alias: f.alias, table: t, base: true, join: f.join, filter, guard, denied: hidden }
    })
    const logical = bind(q, sources)
    for (const s of sources) if (s.base) deps.push({ table: s.table.name, filter: [...s.filter] })

    const { best, candidates } = this.choose(logical, force)
    const r = execute(best.q, best.route, best.est, describe)
    if (inner.length) attach(r.info.plan, inner)
    return {
      result: r.result, plan: r.info.plan,
      candidates: sources.some((s) => s.base) ? candidates : innerCandidates,
      rowsRead: r.info.rowsRead + extra.rowsRead, segments: r.info.segments + extra.segments, skipped: r.info.skipped + extra.skipped,
    }
  }

  /** Costs every way of answering and picks the cheapest. One unit is roughly one value read. */
  private choose(q: Logical, force: string | null) {
    const options: { name: string; kind: 'table' | 'view'; q: Logical }[] = []
    const candidates: Candidate[] = []
    const based = new Set([...this.views.values()].map((v) => v.def.base))
    const main = [...q.sources].filter((s) => s.base).sort((a, b) => Number(based.has(b.table.name)) - Number(based.has(a.table.name)) || b.table.rows - a.table.rows)[0] ?? q.sources[0]!
    options.push({ name: main.table.name, kind: 'table', q })
    if (main.base)
      for (const v of this.views.values()) {
        if (v.def.base !== main.table.name) continue
        const r = v.on ? useView(q, main, v, describe) : 'it is switched off'
        if (typeof r === 'string') candidates.push({ name: v.def.name, kind: 'view', cost: null, rows: v.table.rows, why: r, chosen: false })
        else options.push({ name: v.def.name, kind: 'view', q: r })
      }
    let best: { q: Logical; route: Route; est: Est; cost: number; name: string } | null = null
    for (const o of options) {
      const c = cheapest(o.q)
      candidates.push({ name: o.name, kind: o.kind, cost: Math.round(c.cost), rows: o.q.sources[main.idx]!.table.rows, why: null, chosen: false })
      if (force ? o.name === force || (!best && o === options[0]) : !best || c.cost < best.cost) best = { ...c, q: o.q, name: o.name }
    }
    for (const c of candidates) c.chosen = c.name === best!.name && c.why === null
    candidates.sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity))
    return { best: best!, candidates }
  }
}

function attach(plan: PlanNode, extra: PlanNode[]): void {
  let n = plan
  while (n.children.length) n = n.children[0]!
  n.children.push(...extra)
}

interface Est {
  scan: number[]
  joined: number
  groups: number
}

function cheapest(q: Logical): { route: Route; est: Est; cost: number } {
  const needed = q.sources.map((s) => {
    const cols = new Set<string>()
    const add = (e: BExpr | null | undefined) => e && columnsOf(e).forEach((c) => c.src === s.idx && cols.add(c.name))
    q.keys.forEach((k) => add(k.e))
    q.aggs.forEach((a) => (add(a.arg), add(a.arg2)))
    q.post.forEach(add)
    q.joins.forEach((j) => (add(j.a), add(j.b)))
    if (!q.grouped) q.items.forEach((i) => add(i.e))
    return cols.size
  })
  const scan = q.sources.map((s) => {
    const t = s.table
    let read = 0
    for (let i = 0; i < t.segments; i++) if (!s.filter.some((f) => zone(t, i, f) === 'none')) read += t.segRows(i)
    const rows = read === 0 ? 0 : Math.min(read, t.rows * selectivity(t, s.filter, s.idx))
    return { rows, cost: t.segments * 4 + read * 0.6 * s.filter.length + rows * needed[s.idx]! }
  })
  const fixed = q.sources.some((s) => s.join === 'left')
  const n = q.sources.length
  const price = (order: number[]) => {
    let rows = scan[order[0]!]!.rows, cost = scan[order[0]!]!.cost
    const seen = new Set([order[0]!])
    for (const b of order.slice(1)) {
      const on = q.joins.find((j) => (only(j.b) === b && seen.has(only(j.a))) || (only(j.a) === b && seen.has(only(j.b))))
      if (!on) return null
      seen.add(b)
      const inner = only(on.b) === b ? on.b : on.a
      const t = q.sources[b]!.table
      const ndv = inner.k === 'col' ? Math.max(1, Math.min(t.rows, t.col(inner.name)!.distinct())) : Math.max(1, t.rows)
      cost += scan[b]!.cost + scan[b]!.rows * 4 + rows * 3
      rows = q.sources[b]!.join === 'left' ? Math.max(rows, (rows * scan[b]!.rows) / ndv) : (rows * scan[b]!.rows) / ndv
    }
    return { rows, cost }
  }
  let best: { order: number[]; rows: number; cost: number } | null = null
  const walk = (order: number[]) => {
    if (order.length === n) {
      const p = price(order)
      if (p && (!best || p.cost < best.cost)) best = { order: [...order], ...p }
      return
    }
    for (let i = 0; i < n; i++) if (!order.includes(i)) walk([...order, i])
  }
  if (fixed || n > 5) {
    const order = q.sources.map((s) => s.idx)
    best = { order, ...(price(order) ?? { rows: 0, cost: 0 }) }
  } else walk([])
  const b = best as { order: number[]; rows: number; cost: number } | null
  if (!b) throw new SqlError('Every joined table needs a condition linking it to another table.')
  let groups = q.keys.length ? 1 : q.grouped ? 1 : b.rows
  for (const k of q.keys) {
    const r = keyRange(k.e, q.sources)
    const unit = k.e.k === 'call' ? ({ week: 7, month: 30, quarter: 91, year: 365 } as Record<string, number>)[k.e.unit ?? ''] ?? 1 : 1
    groups *= k.e.k === 'col' ? q.sources[k.e.src]!.table.col(k.e.name)!.distinct() : r ? Math.max(1, r.size / unit) : 100
  }
  groups = Math.min(groups, Math.max(1, b.rows))
  const work = q.grouped ? b.rows * (q.keys.length * (directRanges(q) ? 1 : 4) + q.aggs.reduce((a, g) => a + (g.fn === 'distinct' ? 8 : 1), 0)) + groups * 2 : b.rows
  return { route: { probe: b.order[0]!, builds: b.order.slice(1) }, est: { scan: scan.map((s) => s.rows), joined: b.rows, groups }, cost: b.cost + work }
}

export const col = (name: string, table: string | null = null): Expr => ({ k: 'col', table, name })
export { ident }
