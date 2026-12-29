import { decode, gather, SEG, type Segment } from './column.ts'
import { columnsOf, constant, evaluate, rescale, type BExpr, type Chunk, type Vec } from './expr.ts'
import type { Table } from './table.ts'

export interface ScanStats {
  segments: number
  skipped: number
  rowsRead: number
  rowsOut: number
  /** Tests answered from the compressed form, without unpacking rows. */
  packedTests: number
}

type Verdict = 'none' | 'all' | 'some'

/** Uses a segment's min and max to settle a test without looking at any row. */
export function zone(t: Table, seg: number, c: BExpr): Verdict {
  if (c.k === 'and') {
    const a = zone(t, seg, c.a), b = zone(t, seg, c.b)
    return a === 'none' || b === 'none' ? 'none' : a === 'all' && b === 'all' ? 'all' : 'some'
  }
  if (c.k === 'or') {
    const a = zone(t, seg, c.a), b = zone(t, seg, c.b)
    return a === 'all' || b === 'all' ? 'all' : a === 'none' && b === 'none' ? 'none' : 'some'
  }
  if (c.k !== 'cmp' && c.k !== 'in') return 'some'
  const e = c.k === 'cmp' ? c.a : c.e
  if (e.k !== 'col') return 'some'
  const col = t.col(e.name)!, s = col.segs[seg]!
  const full = !s.nulls
  if (s.min === Infinity) return 'none'
  const enc = (v: number | string) => (typeof v === 'string' ? (col.dict ? col.dict.find(v) : NaN) : rescale(v, col.scale))
  if (c.k === 'in') {
    const hit = c.list.some((v) => {
      if (v === null) return false
      const x = enc(v)
      return x >= s.min && x <= s.max
    })
    return hit ? 'some' : 'none'
  }
  if (c.b.k !== 'lit' || c.b.v === null) return 'some'
  if (col.dict && c.op !== '=') return 'some'
  const v = enc(c.b.v), { min, max } = s
  const all = (yes: boolean, no: boolean): Verdict => (no ? 'none' : yes && full ? 'all' : 'some')
  switch (c.op) {
    case '=':
      return all(min === v && max === v, v < min || v > max)
    case '<':
      return all(max < v, min >= v)
    case '<=':
      return all(max <= v, min > v)
    case '>':
      return all(min > v, max <= v)
    case '>=':
      return all(min >= v, max < v)
    default:
      return 'some'
  }
}

interface Prepared {
  e: BExpr
  only: string | null
  lut: Uint8Array | null
  onNull: number
}

export class Scanner {
  readonly stats: ScanStats = { segments: 0, skipped: 0, rowsRead: 0, rowsOut: 0, packedTests: 0 }
  private readonly tests: Prepared[]
  private readonly t: Table
  private readonly src: number

  constructor(t: Table, src: number, filter: readonly BExpr[]) {
    this.t = t
    this.src = src
    this.tests = filter.map((e) => {
      const cols = [...new Set(columnsOf(e).map((c) => c.name))]
      const only = cols.length === 1 ? cols[0]! : null
      const col = only ? t.col(only)! : null
      let lut: Uint8Array | null = null, onNull = 0
      if (col?.dict && col.dict.values.length <= Math.max(4096, t.rows / 4)) {
        const n = col.dict.values.length
        const d = Float64Array.from({ length: n }, (_, i) => i)
        const r = evaluate(e, { n, get: () => ({ n, type: 'text', d, nul: null, dict: col.dict!.values, scale: 1 }) })
        lut = new Uint8Array(n)
        for (let i = 0; i < n; i++) lut[i] = r.d[i] && !r.nul?.[i] ? 1 : 0
        if (col.hasNulls) {
          const z = evaluate(e, { n: 1, get: () => constant(1, null, 'text') })
          onNull = z.d[0] && !z.nul?.[0] ? 1 : 0
        }
      }
      return { e, only, lut, onNull }
    })
  }

  /** Positions in segment `i` that pass every test, or null when the segment can be skipped. */
  select(i: number): { sel: Int32Array | null; n: number } | null {
    const t = this.t, st = this.stats
    st.segments++
    const rows = t.segRows(i)
    const todo: Prepared[] = []
    for (const p of this.tests) {
      const z = zone(t, i, p.e)
      if (z === 'none') {
        st.skipped++
        return null
      }
      if (z === 'some') todo.push(p)
    }
    st.rowsRead += rows
    let sel: Int32Array | null = null, n = rows
    for (const p of todo) {
      if (n === 0) break
      const s = p.only ? t.col(p.only)!.segs[i]! : null
      const out = new Int32Array(n)
      let m = 0
      if (s && p.lut) {
        st.packedTests++
        const { lut, onNull } = p
        if (s.kind === 'rle') {
          const ends = s.ends!, data = s.data
          let r = 0
          for (let j = 0; j < n; j++) {
            const pos: number = sel ? sel[j]! : j
            while (ends[r]! <= pos) r++
            if (s.nulls?.[pos] ? onNull : lut[data[r]!]) out[m++] = pos
          }
        } else {
          const { data, base, nulls } = s
          if (!sel && !nulls) for (let j = 0; j < n; j++) {
            out[m] = j
            m += lut[data[j]! + base]!
          }
          else for (let j = 0; j < n; j++) {
            const pos: number = sel ? sel[j]! : j
            if (nulls?.[pos] ? onNull : lut[data[pos]! + base]) out[m++] = pos
          }
        }
      } else if (s && s.kind === 'rle' && !s.nulls) {
        st.packedTests++
        const col = t.col(p.only!)!, ends = s.ends!, k = ends.length
        const r = evaluate(p.e, { n: k, get: () => ({ n: k, type: col.type, d: s.data as Float64Array, nul: null, dict: col.dict?.values ?? null, scale: col.scale }) })
        let q = 0
        for (let j = 0; j < n; j++) {
          const pos: number = sel ? sel[j]! : j
          while (ends[q]! <= pos) q++
          if (r.d[q] && !r.nul?.[q]) out[m++] = pos
        }
      } else {
        const chunk = segChunk(t, i, sel, n, this.src)
        const r = evaluate(p.e, chunk)
        for (let j = 0; j < n; j++) if (r.d[j] && !r.nul?.[j]) out[m++] = sel ? sel[j]! : j
      }
      sel = out
      n = m
    }
    st.rowsOut += n
    return { sel, n }
  }
}

function load(t: Table, name: string, s: Segment, sel: Int32Array | null, n: number): Vec {
  const col = t.col(name)!
  let d: Float64Array
  if (!sel && s.kind === 'plain') d = (s.data as Float64Array).subarray(0, n)
  else {
    d = new Float64Array(n)
    if (sel) gather(s, sel, n, d)
    else decode(s, d)
  }
  let nul: Uint8Array | null = null
  if (s.nulls) {
    nul = new Uint8Array(n)
    for (let i = 0; i < n; i++) nul[i] = s.nulls[sel ? sel[i]! : i]!
  }
  return { n, type: col.type, d, nul, dict: col.dict?.values ?? null, scale: col.scale }
}

/** The chosen rows of one segment as a batch. Columns are only unpacked if something asks for them. */
export function segChunk(t: Table, i: number, sel: Int32Array | null, n: number, src: number): Chunk {
  const memo = new Map<string, Vec>(), cut = `${src}.`.length
  return {
    n,
    get(key) {
      let v = memo.get(key)
      if (!v) memo.set(key, (v = load(t, key.slice(cut), t.col(key.slice(cut))!.segs[i]!, sel, n)))
      return v
    },
  }
}

const SAMPLE = 1024
const samples = new WeakMap<Table, { rows: number; at: Int32Array; cols: Map<string, Vec> }>()

/** Estimates what share of rows pass, by running the test on an evenly spaced sample. */
export function selectivity(t: Table, filter: readonly BExpr[], src: number): number {
  if (!filter.length || t.rows === 0) return 1
  let s = samples.get(t)
  if (!s || t.rows > s.rows * 1.1 || t.rows < s.rows) {
    const n = Math.min(SAMPLE, t.rows)
    s = { rows: t.rows, at: Int32Array.from({ length: n }, (_, i) => Math.floor(((i + 0.5) * t.rows) / n)), cols: new Map() }
    samples.set(t, s)
  }
  const { at, cols } = s, n = at.length, cut = `${src}.`.length
  const chunk: Chunk = {
    n,
    get(key) {
      const name = key.slice(cut)
      let v = cols.get(name)
      if (!v) {
        const c = t.col(name)!, d = new Float64Array(n), nul = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
          const x = c.getRaw(at[i]!)
          if (x === null) nul[i] = 1
          else d[i] = x
        }
        cols.set(name, (v = { n, type: c.type, d, nul: c.hasNulls ? nul : null, dict: c.dict?.values ?? null, scale: c.scale }))
      }
      return v
    },
  }
  const pass = new Uint8Array(n).fill(1)
  for (const e of filter) {
    const r = evaluate(e, chunk)
    for (let i = 0; i < n; i++) if (!r.d[i] || r.nul?.[i]) pass[i] = 0
  }
  let hit = 0
  for (const p of pass) hit += p
  return Math.min(1, (hit + 0.5) / (n + 0.5))
}

export { SEG }
