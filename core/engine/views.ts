import type { Agg, Logical, Source } from './bind.ts'
import { SEG_MASK, SEG_SHIFT, type Column } from './column.ts'
import { daysInMonth, civil, trunc, type Unit } from './dates.ts'
import { rewrite, type BExpr } from './expr.ts'
import { GroupTable, NULL_KEY } from './hash.ts'
import { decode } from './column.ts'
import { Table, type ColumnDef } from './table.ts'

export interface ViewDef {
  name: string
  base: string
  /** A plain column, or a date column rounded down to a unit. */
  keys: { col: string; unit?: Unit }[]
  sums: string[]
}

/** One changed row: what it held before (null if new) and what it holds now. Values are encoded. */
export interface Change {
  before: Record<string, number | null> | null
  after: Record<string, number | null>
}

const keyName = (k: ViewDef['keys'][number]) => (k.unit && k.unit !== 'day' ? `${k.col}_${k.unit}` : k.col)

/** Totals per group, kept up to date from each change instead of being recomputed. */
export class View {
  readonly def: ViewDef
  readonly table: Table
  readonly keyNames: string[]
  private readonly groups: GroupTable
  private readonly baseCols: Column[]
  private readonly sumCols: Column[]
  on = true
  /** Measured cost of building from nothing, and of the latest change. */
  buildMs = 0
  lastMs = 0
  lastRows = 0

  constructor(def: ViewDef, base: Table) {
    this.def = def
    this.keyNames = def.keys.map(keyName)
    this.baseCols = def.keys.map((k) => base.col(k.col)!)
    this.sumCols = def.sums.map((s) => base.col(s)!)
    const defs: ColumnDef[] = [
      ...def.keys.map((k, i) => ({ name: this.keyNames[i]!, type: this.baseCols[i]!.type, dict: this.baseCols[i]!.dict })),
      { name: 'n', type: 'int' as const },
      ...this.sumCols.flatMap((c) => [{ name: `sum_${c.name}`, type: c.type }, { name: `n_${c.name}`, type: 'int' as const }]),
    ]
    this.table = new Table(def.name, defs, { hot: true })
    this.groups = new GroupTable(def.keys.length, null)
    const t0 = performance.now()
    this.build(base)
    this.buildMs = performance.now() - t0
  }

  private build(base: Table): void {
    const buf = () => new Float64Array(8192)
    const keys = this.baseCols.map(buf), sums = this.sumCols.map(buf)
    for (let s = 0; s < base.segments; s++) {
      const n = base.segRows(s)
      this.baseCols.forEach((c, i) => decode(c.segs[s]!, keys[i]!))
      this.sumCols.forEach((c, i) => decode(c.segs[s]!, sums[i]!))
      this.apply(n, keys, this.baseCols.map((c) => c.segs[s]!.nulls), sums, this.sumCols.map((c) => c.segs[s]!.nulls), null)
    }
  }

  private apply(n: number, keys: Float64Array[], keyNulls: (Uint8Array | null)[], sums: Float64Array[], sumNulls: (Uint8Array | null)[], sign: Int8Array | null): void {
    const cols = this.def.keys.map((k, i) => (k.unit && k.unit !== 'day' ? Float64Array.from({ length: n }, (_, j) => trunc(k.unit!, keys[i]![j]!)) : keys[i]!))
    const g = new Int32Array(n)
    this.groups.assign(cols, keyNulls, n, g)
    const t = this.table, w = cols.length
    while (t.rows < this.groups.count) {
      const row = this.groups.keys.map((k) => (k[t.rows] === NULL_KEY ? null : k[t.rows]!))
      t.appendRaw([...row, 0, ...this.sumCols.flatMap(() => [0, 0])])
    }
    const add = (c: Column, row: number, by: number) => {
      const s = c.segs[row >> SEG_SHIFT]!, d = s.data as Float64Array, i = row & SEG_MASK
      const v = (d[i] = d[i]! + by)
      if (v < s.min) s.min = v
      if (v > s.max) s.max = v
    }
    const count = t.columns[w]!
    for (let i = 0; i < n; i++) add(count, g[i]!, sign ? sign[i]! : 1)
    sums.forEach((d, j) => {
      const sc = t.columns[w + 1 + j * 2]!, nc = t.columns[w + 2 + j * 2]!, nul = sumNulls[j]
      for (let i = 0; i < n; i++) {
        if (nul?.[i]) continue
        const f = sign ? sign[i]! : 1
        add(sc, g[i]!, d[i]! * f)
        add(nc, g[i]!, f)
      }
    })
    t.version++
  }

  /** Adds new rows, and moves changed ones by taking the old image out and putting the new one in. */
  maintain(changes: readonly Change[]): void {
    const t0 = performance.now()
    const n = changes.reduce((a, c) => a + (c.before ? 2 : 1), 0)
    const sign = new Int8Array(n)
    const side = (names: string[]) => names.map(() => ({ d: new Float64Array(n), nul: null as Uint8Array | null }))
    const keyNames = this.baseCols.map((c) => c.name), sumNames = this.sumCols.map((c) => c.name)
    const keys = side(keyNames), sums = side(sumNames)
    let i = 0
    const put = (row: Record<string, number | null>, s: number) => {
      sign[i] = s
      const fill = (to: typeof keys, names: string[]) =>
        names.forEach((name, j) => {
          const v = row[name]
          if (v === null || v === undefined) (to[j]!.nul ??= new Uint8Array(n))[i] = 1
          else to[j]!.d[i] = v
        })
      fill(keys, keyNames)
      fill(sums, sumNames)
      i++
    }
    for (const c of changes) {
      if (c.before) put(c.before, -1)
      put(c.after, 1)
    }
    this.apply(n, keys.map((k) => k.d), keys.map((k) => k.nul), sums.map((k) => k.d), sums.map((k) => k.nul), sign)
    this.lastMs = performance.now() - t0
    this.lastRows = changes.length
  }
}

class Cannot extends Error {}

/** Rewrites a query to read from a view, or says in plain words why it can't. */
export function useView(q: Logical, src: Source, view: View, describe: (e: BExpr) => string): Logical | string {
  const i = src.idx, def = view.def
  if (!q.grouped) return 'it lists single rows'
  if (src.join === 'left' || q.sources.some((s) => s.join === 'left')) return 'it uses a LEFT JOIN'
  const plain = new Map(def.keys.map((k, j) => [k.unit && k.unit !== 'day' ? '' : k.col, view.keyNames[j]!]))
  const dated = def.keys.map((k, j) => ({ ...k, name: view.keyNames[j]! })).filter((k) => k.unit && k.unit !== 'day')
  const col = (name: string, type: Extract<BExpr, { k: 'col' }>['type']): BExpr => ({ k: 'col', key: `${i}.${name}`, src: i, name, type })

  const swap = (e: BExpr): BExpr =>
    rewrite(e, (x) => {
      if (x.k === 'call' && x.fn === 'DATE_TRUNC') {
        const a = x.args[0]!
        if (a.k === 'col' && a.src === i && !plain.has(a.name)) {
          const d = dated.find((k) => k.col === a.name && rollsUp(k.unit!, x.unit!))
          if (d) return { ...x, args: [col(d.name, 'date')] }
        }
      }
      if (x.k === 'call' && (x.fn === 'YEAR' || x.fn === 'MONTH' || x.fn === 'QUARTER')) {
        const a = x.args[0]!
        if (a.k === 'col' && a.src === i && !plain.has(a.name)) {
          const d = dated.find((k) => k.col === a.name && k.unit === 'month')
          if (d) return { ...x, args: [col(d.name, 'date')] }
        }
      }
      // A date limit that falls exactly on a period boundary means the same thing for the period.
      if (x.k === 'cmp' && x.a.k === 'col' && x.a.src === i && x.b.k === 'lit' && typeof x.b.v === 'number' && !plain.has(x.a.name)) {
        const name = x.a.name, d = dated.find((k) => k.col === name)
        if (d) {
          const v = x.b.v
          if ((x.op === '>=' || x.op === '<') && trunc(d.unit!, v) === v) return { ...x, a: col(d.name, 'date') }
          if (d.unit === 'month' && (x.op === '<=' || x.op === '>') && civil(v).d === daysInMonth(civil(v).y, civil(v).m)) return { ...x, a: col(d.name, 'date') }
          throw new Cannot(`it needs exact days, and this view only has ${d.unit}s`)
        }
      }
      if (x.k === 'col' && x.src === i) {
        if (!plain.has(x.name)) throw new Cannot(`it doesn’t keep ${x.name}`)
        return x
      }
      return null
    })

  const agg = (a: Agg): Agg => {
    if (a.fn === 'count*') return { ...a, fn: 'sum0', arg: col('n', 'int') }
    const x = a.arg!
    const mine: boolean = touches(x, i)
    if (!mine) {
      if (a.fn === 'min' || a.fn === 'max' || a.fn === 'distinct') return a
      throw new Cannot(`it can’t total ${describe(x)} from groups`)
    }
    if (a.fn === 'distinct' || a.fn === 'min' || a.fn === 'max') {
      if (x.k === 'col' && !plain.has(x.name)) throw new Cannot(`it doesn’t keep ${x.name}`)
      return { ...a, arg: swap(x) }
    }
    if (x.k !== 'col' || !def.sums.includes(x.name)) throw new Cannot(`it doesn’t keep a total of ${describe(x)}`)
    if (a.fn === 'count') return { ...a, fn: 'sum0', arg: col(`n_${x.name}`, 'int') }
    if (a.fn === 'sum') return { ...a, fn: 'sum', arg: nonEmpty(col(`sum_${x.name}`, x.type), col(`n_${x.name}`, 'int')) }
    return { ...a, fn: 'ratio', arg: col(`sum_${x.name}`, x.type), arg2: col(`n_${x.name}`, 'int') }
  }

  try {
    const filter = src.filter.map((f) => {
      try {
        return swap(f)
      } catch (e) {
        if (e instanceof Cannot && f === src.guard) throw new Cannot(`it doesn’t keep region, which your access rule needs`)
        throw e
      }
    })
    filter.push({ k: 'cmp', op: '>', a: col('n', 'int'), b: { k: 'lit', v: 0, type: 'int' }, type: 'bool' })
    const sources = q.sources.map((s) => (s === src ? { ...s, table: view.table, filter, guard: src.guard ? filter[src.filter.indexOf(src.guard)]! : null } : s))
    return {
      ...q, sources,
      joins: q.joins.map((j) => ({ a: swap(j.a), b: swap(j.b) })),
      post: q.post.map(swap),
      keys: q.keys.map((k) => ({ ...k, e: swap(k.e) })),
      aggs: q.aggs.map(agg),
    }
  } catch (e) {
    if (e instanceof Cannot) return e.message
    throw e
  }
}

/** A group whose every value was NULL must stay NULL, not become zero. */
const nonEmpty = (sum: BExpr, n: BExpr): BExpr => ({ k: 'case', whens: [{ when: { k: 'cmp', op: '>', a: n, b: { k: 'lit', v: 0, type: 'int' }, type: 'bool' }, then: sum }], other: null, type: sum.type })

function touches(e: BExpr, src: number): boolean {
  let hit = false
  rewrite(e, (x) => {
    if (x.k === 'col' && x.src === src) hit = true
    return null
  })
  return hit
}

const rollsUp = (from: Unit, to: Unit) => from === to || (from === 'month' && (to === 'quarter' || to === 'year')) || (from === 'quarter' && to === 'year')
