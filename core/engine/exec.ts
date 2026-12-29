import { SqlError } from '../sql/ast.ts'
import type { ColType, Value } from './column.ts'
import { iso, trunc } from './dates.ts'
import { evaluate, type BExpr, type Chunk, type Vec } from './expr.ts'
import { GroupTable, GrowVec, hash, NULL_KEY, PairSet, Recoder, type KeyRange } from './hash.ts'
import { Scanner, segChunk } from './scan.ts'
import type { Agg, Logical, Source, Win } from './bind.ts'

export interface PlanNode {
  op: string
  detail: string
  est: number | null
  rows: number
  ms: number
  notes: string[]
  children: PlanNode[]
}
export interface Result {
  columns: { name: string; type: ColType }[]
  vecs: Vec[]
  rows: number
}
/** One way of running a query: which table to read first and what to join in which order. */
export interface Route {
  probe: number
  builds: number[]
}

const MAX_JOIN_ROWS = 8_000_000
const now = () => performance.now()

/** Rank of every row for sorting: numbers as they are, text by alphabetical place, NULL first. */
export function sortKey(v: Vec): Float64Array {
  let d = v.d
  if (v.dict) {
    const order = Array.from(v.dict, (_, i) => i).sort((a, b) => (v.dict![a]! < v.dict![b]! ? -1 : v.dict![a]! > v.dict![b]! ? 1 : 0))
    const rank = new Float64Array(order.length)
    order.forEach((c, i) => (rank[c] = i))
    d = new Float64Array(v.n)
    for (let i = 0; i < v.n; i++) d[i] = rank[v.d[i]!]!
  } else if (v.nul) d = v.d.slice(0, v.n)
  if (v.nul) for (let i = 0; i < v.n; i++) if (v.nul[i]) d[i] = NULL_KEY
  return d
}

function sorted(n: number, keys: { d: Float64Array; desc: boolean }[]): Int32Array {
  const ix = Int32Array.from({ length: n }, (_, i) => i)
  if (!keys.length) return ix
  return ix.sort((a, b) => {
    for (const k of keys) {
      const x = k.d[a]!, y = k.d[b]!
      if (x !== y) return x < y !== k.desc ? -1 : 1
    }
    return a - b
  })
}

export function take(v: Vec, ix: Int32Array): Vec {
  const n = ix.length, d = new Float64Array(n)
  let nul: Uint8Array | null = null
  for (let i = 0; i < n; i++) d[i] = v.d[ix[i]!]!
  if (v.nul) {
    nul = new Uint8Array(n)
    for (let i = 0; i < n; i++) nul[i] = v.nul[ix[i]!]!
  }
  return { ...v, n, d, nul }
}

const chunkOf = (n: number, cols: Map<string, Vec>): Chunk => ({
  n,
  get(key) {
    const v = cols.get(key)
    if (!v) throw new Error(`missing ${key}`)
    return v
  },
})

export function keepTrue(c: Chunk, tests: BExpr[]): Int32Array | null {
  if (!tests.length) return null
  const pass = new Uint8Array(c.n).fill(1)
  for (const t of tests) {
    const r = evaluate(t, c)
    for (let i = 0; i < c.n; i++) if (!r.d[i] || r.nul?.[i]) pass[i] = 0
  }
  let m = 0
  for (const p of pass) m += p
  const out = new Int32Array(m)
  for (let i = 0, j = 0; i < c.n; i++) if (pass[i]) out[j++] = i
  return out
}

/** The build side of a join: the smaller table, kept in memory and looked up by key. */
class Build {
  readonly cols = new Map<string, GrowVec>()
  rows = 0
  private head = new Int32Array(0)
  private next = new Int32Array(0)
  private keys: Vec[] = []
  private codes: Float64Array[] = []
  private readonly recoders: (Recoder | null)[]
  private min = 0
  direct = false
  unique = true

  constructor(private_src: Source, needed: string[], keyExprs: BExpr[], scanner: Scanner) {
    const src = private_src, t = src.table
    for (const k of needed) this.cols.set(k, new GrowVec(t.col(k.slice(k.indexOf('.') + 1))!.type))
    const keys = keyExprs.map((e) => new GrowVec(e.type))
    for (let i = 0; i < t.segments; i++) {
      const s = scanner.select(i)
      if (!s || !s.n) continue
      const c = segChunk(t, i, s.sel, s.n, src.idx)
      for (const [k, g] of this.cols) g.push(c.get(k))
      keyExprs.forEach((e, j) => keys[j]!.push(evaluate(e, c)))
      this.rows += s.n
    }
    this.keys = keys.map((k) => k.vec())
    this.recoders = this.keys.map((k) => (k.dict ? new Recoder(false) : null))
    this.codes = this.keys.map((k, j) => this.recoders[j]?.codes(k) ?? k.d)
    this.index()
  }

  private index(): void {
    const n = this.rows
    this.next = new Int32Array(n).fill(-1)
    if (this.codes.length === 1) {
      const d = this.codes[0]!, nul = this.keys[0]!.nul
      let min = Infinity, max = -Infinity, whole = true
      for (let i = 0; i < n; i++) {
        if (nul?.[i]) continue
        const v = d[i]!
        if (v < min) min = v
        if (v > max) max = v
        if (v !== Math.floor(v)) whole = false
      }
      if (n && whole && max - min <= 8 * n + 4096) {
        this.direct = true
        this.min = min
        this.head = new Int32Array(max - min + 1).fill(-1)
      }
    }
    if (!this.direct) this.head = new Int32Array(2 ** Math.ceil(Math.log2(n * 2 + 16))).fill(-1)
    for (let i = n - 1; i >= 0; i--) {
      if (this.keys.some((k) => k.nul?.[i])) continue
      const h = this.direct ? this.codes[0]![i]! - this.min : this.hashOf(this.codes, i)
      const first = this.head[h]!
      if (first >= 0) this.unique = false
      this.next[i] = first
      this.head[h] = i
    }
  }
  private hashOf(cols: Float64Array[], i: number): number {
    let h = 0
    for (const c of cols) h = hash(c[i]!, h * 31)
    return h & (this.head.length - 1)
  }

  /** Pairs each probe row with its matches. `outer` keeps rows that have none, marked −1. */
  probe(vecs: Vec[], n: number, outer: boolean): { left: Int32Array; right: Int32Array; n: number } {
    const cols = vecs.map((v, j) => {
      const k = this.keys[j]!
      if (this.recoders[j]) return this.recoders[j]!.codes(v)
      if (v.scale === k.scale) return v.d
      const o = new Float64Array(n), f = k.scale / v.scale
      for (let i = 0; i < n; i++) o[i] = v.d[i]! * f
      return o
    })
    let left = new Int32Array(Math.max(16, n)), right = new Int32Array(left.length), m = 0
    const { head, next } = this
    for (let i = 0; i < n; i++) {
      let at = -1
      if (!vecs.some((v) => v.nul?.[i])) {
        if (this.direct) {
          const h = cols[0]![i]! - this.min
          at = h >= 0 && h < head.length && h === (h | 0) ? head[h]! : -1
        } else if (this.rows) at = head[this.hashOf(cols, i)]!
      }
      let found = false
      for (; at >= 0; at = next[at]!) {
        if (!this.direct) {
          let same = true
          for (let j = 0; j < cols.length; j++) if (cols[j]![i] !== this.codes[j]![at]) same = false
          if (!same) continue
        }
        found = true
        if (m === left.length) [left, right] = [grow(left), grow(right)]
        left[m] = i
        right[m++] = at
      }
      if (!found && outer) {
        if (m === left.length) [left, right] = [grow(left), grow(right)]
        left[m] = i
        right[m++] = -1
      }
    }
    return { left, right, n: m }
  }
}
const grow = (a: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> => {
  const b = new Int32Array(a.length * 2)
  b.set(a)
  return b
}

class AggState {
  private a = new Float64Array(1024)
  private c = new Float64Array(1024)
  private set: PairSet | null = null
  private text: Recoder | null = null
  private scale = 1
  private readonly spec: Agg
  constructor(spec: Agg) {
    this.spec = spec
    if (spec.fn === 'distinct') this.set = new PairSet()
    if (spec.arg?.type === 'text') this.text = new Recoder(true)
  }
  update(ch: Chunk, g: Int32Array, groups: number): void {
    if (groups > this.a.length) {
      const size = Math.max(groups, this.a.length * 2)
      const a = new Float64Array(size), c = new Float64Array(size)
      a.set(this.a)
      c.set(this.c)
      this.a = a
      this.c = c
    }
    const { a, c } = this, n = ch.n, fn = this.spec.fn
    if (fn === 'count*') {
      for (let i = 0; i < n; i++) c[g[i]!]!++
      return
    }
    const v = evaluate(this.spec.arg!, ch), nul = v.nul
    this.scale = v.scale
    const d = this.text ? this.text.codes(v) : v.d
    switch (fn) {
      case 'count':
        for (let i = 0; i < n; i++) if (!nul?.[i]) c[g[i]!]!++
        return
      case 'sum':
      case 'sum0':
      case 'avg':
        if (!nul) for (let i = 0; i < n; i++) {
          a[g[i]!]! += d[i]!
          c[g[i]!]!++
        }
        else for (let i = 0; i < n; i++) if (!nul[i]) {
          a[g[i]!]! += d[i]!
          c[g[i]!]!++
        }
        return
      case 'ratio': {
        const w = evaluate(this.spec.arg2!, ch)
        for (let i = 0; i < n; i++) if (!nul?.[i]) {
          a[g[i]!]! += d[i]!
          c[g[i]!]! += w.d[i]!
        }
        return
      }
      case 'distinct': {
        const s = this.set!
        for (let i = 0; i < n; i++) if (!nul?.[i] && s.add(g[i]!, d[i]!)) c[g[i]!]!++
        return
      }
      case 'min':
      case 'max': {
        const sign = fn === 'min' ? 1 : -1, dict = this.text?.dict
        for (let i = 0; i < n; i++) {
          if (nul?.[i]) continue
          const k = g[i]!, x = d[i]!
          if (!c[k]) a[k] = x
          else if (dict) {
            const p = dict[x]!, q = dict[a[k]!]!
            if (sign > 0 ? p < q : p > q) a[k] = x
          } else if ((x - a[k]!) * sign < 0) a[k] = x
          c[k]!++
        }
        return
      }
    }
  }
  finish(n: number): Vec {
    const fn = this.spec.fn, a = this.a, c = this.c
    if (fn === 'count*' || fn === 'count' || fn === 'distinct') return { n, type: 'int', d: c.slice(0, n), nul: null, dict: null, scale: 1 }
    const d = a.slice(0, n)
    let nul: Uint8Array | null = null
    for (let i = 0; i < n; i++) {
      if (!c[i]) {
        if (fn !== 'sum0') (nul ??= new Uint8Array(n))[i] = 1
        d[i] = 0
      } else if (fn === 'avg' || fn === 'ratio') d[i] = d[i]! / c[i]! / this.scale
    }
    const scaled = fn === 'avg' || fn === 'ratio' ? 1 : this.scale
    return { n, type: this.spec.type, d, nul, dict: this.text ? this.text.dict : null, scale: scaled }
  }
}

/** Bounds of a group key when they are known up front, so groups can be addressed directly. */
export function keyRange(e: BExpr, sources: Source[]): KeyRange | null {
  if (e.k === 'call' && e.fn === 'DATE_TRUNC') {
    const r = keyRange(e.args[0]!, sources)
    if (!r) return null
    const lo = trunc(e.unit!, r.min)
    return { min: lo, size: r.min + r.size - lo }
  }
  if (e.k !== 'col' || e.src < 0) return null
  const c = sources[e.src]!.table.col(e.name)!
  if (c.dict) return { min: 0, size: c.dict.values.length }
  if (c.type === 'float' || c.type === 'decimal') return null
  const { min, max } = c.range()
  return Number.isInteger(min) && Number.isInteger(max) ? { min, size: max - min + 1 } : null
}

const DIRECT_LIMIT = 1 << 18
export function directRanges(q: Logical): KeyRange[] | null {
  if (!q.keys.length) return []
  const rs = q.keys.map((k) => keyRange(k.e, q.sources))
  if (rs.some((r) => !r)) return null
  return rs.reduce((a, r) => a * (r!.size + 1), 1) <= DIRECT_LIMIT ? (rs as KeyRange[]) : null
}

export interface ExecInfo {
  plan: PlanNode
  rowsRead: number
  segments: number
  skipped: number
}

export function execute(q: Logical, route: Route, est: { scan: number[]; joined: number; groups: number }, describe: (e: BExpr) => string): { result: Result; info: ExecInfo } {
  const { sources } = q
  const probe = sources[route.probe]!
  const info = { rowsRead: 0, segments: 0, skipped: 0 }

  // Which columns later steps will ask for.
  const used = new Set<string>()
  const note = (e: BExpr | null | undefined) => {
    if (!e) return
    if (e.k === 'col') {
      if (e.src >= 0) used.add(e.key)
      return
    }
    rewriteVisit(e, note)
  }
  q.keys.forEach((k) => note(k.e))
  q.aggs.forEach((a) => (note(a.arg), note(a.arg2)))
  q.post.forEach(note)
  q.joins.forEach((j) => (note(j.a), note(j.b)))
  if (!q.grouped) {
    q.items.forEach((i) => note(i.e))
    q.order.forEach((o) => note(o.e))
    q.wins.forEach((w) => (note(w.arg), note(w.fallback), w.partition.forEach(note), w.order.forEach((o) => note(o.e))))
  }
  const colsFor = (src: number) => [...used].filter((k) => k.startsWith(`${src}.`))

  const scanNode = (s: Source, sc: Scanner, ms: number): PlanNode => {
    info.rowsRead += sc.stats.rowsRead
    info.segments += sc.stats.segments
    info.skipped += sc.stats.skipped
    const notes: string[] = []
    if (sc.stats.skipped) notes.push(`${sc.stats.skipped} of ${sc.stats.segments} blocks skipped using their min and max`)
    if (sc.stats.packedTests) notes.push(`${sc.stats.packedTests} block tests ran on compressed values`)
    if (s.guard) notes.push(`access rule: ${describe(s.guard)}`)
    return { op: 'Scan', detail: s.table.name + (s.filter.length ? ` where ${s.filter.map(describe).join(' and ')}` : ''), est: est.scan[s.idx]!, rows: sc.stats.rowsOut, ms, notes, children: [] }
  }

  let tree: PlanNode | null = null
  const joinNodes: PlanNode[] = []
  const reached = new Set([route.probe])
  const steps = route.builds.map((b) => {
    const t0 = now()
    const src = sources[b]!
    const on = q.joins.flatMap((j) => {
      const a = only(j.a), c = only(j.b)
      if (c === b && reached.has(a)) return [{ outer: j.a, inner: j.b }]
      if (a === b && reached.has(c)) return [{ outer: j.b, inner: j.a }]
      return []
    })
    reached.add(b)
    const sc = new Scanner(src.table, b, src.filter)
    const build = new Build(src, colsFor(b), on.map((o) => o.inner), sc)
    const ms = now() - t0
    const node: PlanNode = {
      op: src.join === 'left' ? 'Left join' : 'Join', est: null, rows: 0, ms: 0, children: [scanNode(src, sc, ms)],
      detail: on.map((o) => `${describe(o.outer)} = ${describe(o.inner)}`).join(' and '),
      notes: [`${src.table.name} held in memory, ${build.direct ? 'found by position' : 'found by hash'}`],
    }
    joinNodes.push(node)
    return { b, build, on, outer: src.join === 'left', node }
  })

  const scanner = new Scanner(probe.table, probe.idx, probe.filter)
  let scanMs = 0
  const eachChunk = (use: (c: Chunk) => boolean | void) => {
    let produced = 0
    for (let i = 0; i < probe.table.segments; i++) {
      let t0 = now()
      const s = scanner.select(i)
      scanMs += now() - t0
      if (!s || !s.n) continue
      let chunk = segChunk(probe.table, i, s.sel, s.n, probe.idx)
      for (const st of steps) {
        t0 = now()
        const keys = st.on.map((o) => evaluate(o.outer, chunk))
        const r = st.build.probe(keys, chunk.n, st.outer)
        const left = r.left.subarray(0, r.n), right = r.right.subarray(0, r.n)
        const prev = chunk, same = r.n === prev.n && st.build.unique && identity(left)
        const memo = new Map<string, Vec>()
        const mine = `${st.b}.`
        chunk = {
          n: r.n,
          get(key) {
            let v = memo.get(key)
            if (!v) {
              if (key.startsWith(mine)) v = takeOuter(st.build.cols.get(key)!.vec(), right, st.outer)
              else v = same ? prev.get(key) : take(prev.get(key), left)
              memo.set(key, v)
            }
            return v
          },
        }
        st.node.rows += r.n
        produced += r.n
        if (produced > MAX_JOIN_ROWS) throw new SqlError('This join produces too many rows. Add a filter or check the join condition.')
        st.node.ms += now() - t0
      }
      if (q.post.length) {
        const keep = keepTrue(chunk, q.post)!
        chunk = pickRows(chunk, keep)
      }
      if (chunk.n && use(chunk) === false) break
    }
  }
  const finishTree = () => {
    tree = scanNode(probe, scanner, scanMs)
    for (const n of joinNodes) {
      n.children.unshift(tree)
      tree = n
    }
    if (joinNodes.length) tree.est = est.joined
  }

  let flat: Chunk
  if (q.grouped) {
    const ranges = directRanges(q)
    const table = new GroupTable(q.keys.length, ranges)
    const recode = q.keys.map((k) => (k.e.type === 'text' ? new Recoder(k.e.k === 'col') : null))
    const scales = q.keys.map(() => 1)
    const states = q.aggs.map((a) => new AggState(a))
    let ms = 0
    eachChunk((c) => {
      const t0 = now()
      const g = new Int32Array(c.n)
      if (q.keys.length) {
        const vs = q.keys.map((k) => evaluate(k.e, c))
        vs.forEach((v, i) => (scales[i] = v.scale))
        table.assign(vs.map((v, i) => recode[i]?.codes(v) ?? v.d), vs.map((v) => v.nul), c.n, g)
      } else table.count = 1
      for (const s of states) s.update(c, g, table.count)
      ms += now() - t0
    })
    if (!q.keys.length) table.count = 1
    const n = table.count, cols = new Map<string, Vec>()
    q.keys.forEach((k, i) => {
      const d = table.keys[i]!.slice(0, n)
      let nul: Uint8Array | null = null
      for (let j = 0; j < n; j++) if (d[j] === NULL_KEY) {
        ;(nul ??= new Uint8Array(n))[j] = 1
        d[j] = 0
      }
      cols.set(k.key, { n, type: k.e.type, d, nul, dict: recode[i]?.dict ?? null, scale: scales[i]! })
    })
    states.forEach((s, i) => cols.set(q.aggs[i]!.key, s.finish(n)))
    flat = chunkOf(n, cols)
    finishTree()
    tree = {
      op: q.keys.length ? 'Group' : 'Total', est: est.groups, rows: n, ms, children: [tree!],
      detail: [q.keys.map((k) => describe(k.e)).join(', '), q.aggs.map(describeAgg(describe)).join(', ')].filter(Boolean).join(' → '),
      notes: q.keys.length ? [ranges ? 'groups found by position (few possible values)' : 'groups found by hash'] : [],
    }
    if (q.having) {
      const t0 = now()
      flat = pickRows(flat, keepTrue(flat, [q.having])!)
      tree = { op: 'Filter groups', detail: '', est: null, rows: flat.n, ms: now() - t0, notes: [], children: [tree] }
    }
  } else {
    // Keep raw rows. With ORDER BY and LIMIT, drop rows that can no longer make the cut as we go.
    const want = q.limit !== null && !q.wins.length && !q.distinct ? q.limit + q.offset : null
    const need = [...new Set([...q.items.map((i) => i.e), ...q.order.map((o) => o.e), ...q.wins.flatMap((w) => [w.arg, w.fallback, ...w.partition, ...w.order.map((o) => o.e)])].flatMap((e) => (e ? colKeys(e) : [])))]
    let bufs = new Map<string, GrowVec>()
    const types = new Map<string, ColType>()
    let n = 0, ms = 0, prunes = 0
    // The first sort key of the last row still in. Anything past it is turned away before it is copied.
    let bar: number | null = null
    const cut = () => {
      const c = chunkOf(n, new Map([...bufs].map(([k, g]) => [k, g.vec()])))
      const by = q.order.map((o) => { const v = evaluate(o.e, c); return { d: sortKey(v), desc: o.desc, text: v.dict !== null } })
      const ix = sorted(n, by).slice(0, want!)
      if (want! > 0 && ix.length === want && !by[0]!.text) bar = by[0]!.d[ix[want - 1]!]!
      ix.sort()
      const next = new Map<string, GrowVec>()
      for (const [k, g] of bufs) {
        const ng = new GrowVec(types.get(k)!)
        ng.push(take(g.vec(), ix))
        next.set(k, ng)
      }
      bufs = next
      n = ix.length
      prunes++
    }
    eachChunk((all) => {
      const t0 = now()
      let c = all
      if (bar !== null) {
        const d = sortKey(evaluate(q.order[0]!.e, all)), desc = q.order[0]!.desc, ix = new Int32Array(all.n)
        let m = 0
        for (let i = 0; i < all.n; i++) if (desc ? d[i]! >= bar : d[i]! <= bar) ix[m++] = i
        if (m < all.n) c = pickRows(all, ix.subarray(0, m))
      }
      for (const k of need) {
        const v = c.get(k)
        let g = bufs.get(k)
        if (!g) {
          bufs.set(k, (g = new GrowVec(v.type)))
          types.set(k, v.type)
        }
        g.push(v)
      }
      n += c.n
      if (want !== null && q.order.length && n > Math.max(2048, want * 4)) cut()
      ms += now() - t0
      if (n > MAX_JOIN_ROWS) throw new SqlError('That returns too many rows. Add a LIMIT.')
      return !(want !== null && !q.order.length && n >= want)
    })
    for (const k of need) if (!bufs.has(k)) {
      const [src, name] = [k.slice(0, k.indexOf('.')), k.slice(k.indexOf('.') + 1)]
      bufs.set(k, new GrowVec(sources[+src]!.table.col(name)!.type))
    }
    flat = chunkOf(n, new Map([...bufs].map(([k, g]) => [k, g.vec()])))
    finishTree()
    if (prunes) tree = { op: 'Keep top', detail: `${want} rows`, est: want, rows: n, ms, children: [tree!], notes: [`cut down ${prunes} time${prunes > 1 ? 's' : ''} while reading`] }
  }

  if (q.wins.length) {
    const t0 = now(), cols = new Map<string, Vec>(), base = flat
    for (const w of q.wins) cols.set(w.key, window(w, base))
    flat = { n: base.n, get: (k) => cols.get(k) ?? base.get(k) }
    tree = { op: 'Window', detail: q.wins.map((w) => `${w.fn.toLowerCase()} per ${w.partition.map(describe).join(', ') || 'whole result'}`).join(', '), est: null, rows: base.n, ms: now() - t0, notes: [], children: [tree!] }
  }

  const t0 = now()
  let vecs = q.items.map((i) => evaluate(i.e, flat))
  let n = flat.n
  let orders = q.order.map((o) => ({ d: sortKey(evaluate(o.e, flat)), desc: o.desc }))
  if (q.distinct) {
    const g = new GroupTable(vecs.length, null), out = new Int32Array(n)
    g.assign(vecs.map((v) => (v.dict ? new Recoder(false).codes(v) : v.d)), vecs.map((v) => v.nul), n, out)
    const first = new Int32Array(g.count).fill(-1)
    for (let i = n - 1; i >= 0; i--) first[out[i]!] = i
    vecs = vecs.map((v) => take(v, first))
    orders = orders.map((o) => ({ ...o, d: Float64Array.from(first, (i) => o.d[i]!) }))
    n = g.count
    tree = { op: 'Distinct', detail: '', est: null, rows: n, ms: 0, notes: [], children: [tree!] }
  }
  let ix: Int32Array | null = orders.length ? sorted(n, orders) : null
  if (q.offset || (q.limit !== null && q.limit < n)) {
    ix ??= Int32Array.from({ length: n }, (_, i) => i)
    ix = ix.subarray(q.offset, q.limit === null ? n : q.offset + q.limit)
  }
  if (ix) {
    vecs = vecs.map((v) => take(v, ix!))
    n = ix.length
    tree = { op: orders.length ? 'Sort' : 'Limit', detail: [q.order.map((o) => describe(o.e) + (o.desc ? ' down' : ' up')).join(', '), q.limit !== null ? `first ${q.limit}` : ''].filter(Boolean).join(', '), est: null, rows: n, ms: now() - t0, notes: [], children: [tree!] }
  }
  return { result: { columns: q.items.map((i) => ({ name: i.name, type: i.e.type })), vecs, rows: n }, info: { ...info, plan: tree! } }
}

const describeAgg = (d: (e: BExpr) => string) => (a: Agg) => (a.fn === 'count*' ? 'count' : a.fn === 'distinct' ? `distinct ${d(a.arg!)}` : a.fn === 'ratio' ? `average from ${d(a.arg!)}` : `${a.fn === 'sum0' ? 'sum' : a.fn} ${d(a.arg!)}`)

function rewriteVisit(e: BExpr, f: (e: BExpr) => void): void {
  switch (e.k) {
    case 'arith': case 'cmp': case 'and': case 'or': f(e.a); f(e.b); break
    case 'not': case 'isnull': case 'in': case 'like': f(e.e); break
    case 'case': e.whens.forEach((w) => (f(w.when), f(w.then))); if (e.other) f(e.other); break
    case 'call': e.args.forEach(f)
  }
}
function colKeys(e: BExpr): string[] {
  if (e.k === 'col') return e.src >= 0 ? [e.key] : []
  const out: string[] = []
  rewriteVisit(e, (x) => out.push(...colKeys(x)))
  return out
}
export function only(e: BExpr): number {
  let s = -1
  const f = (x: BExpr) => (x.k === 'col' ? (s = x.src) : rewriteVisit(x, f))
  f(e)
  return s
}
const identity = (a: Int32Array) => a.length === 0 || (a[0] === 0 && a[a.length - 1] === a.length - 1)

function takeOuter(v: Vec, ix: Int32Array, outer: boolean): Vec {
  if (!outer) return take(v, ix)
  const n = ix.length, d = new Float64Array(n), nul = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const j = ix[i]!
    if (j < 0 || v.nul?.[j]) nul[i] = 1
    else d[i] = v.d[j]!
  }
  return { ...v, n, d, nul }
}

function pickRows(c: Chunk, ix: Int32Array): Chunk {
  if (ix.length === c.n) return c
  const memo = new Map<string, Vec>()
  return {
    n: ix.length,
    get(key) {
      let v = memo.get(key)
      if (!v) memo.set(key, (v = take(c.get(key), ix)))
      return v
    },
  }
}

function window(w: Win, c: Chunk): Vec {
  const n = c.n
  const parts = w.partition.map((p) => sortKey(evaluate(p, c)))
  const ords = w.order.map((o) => ({ d: sortKey(evaluate(o.e, c)), desc: o.desc }))
  const ix = sorted(n, [...parts.map((d) => ({ d, desc: false })), ...ords])
  const arg = w.arg ? evaluate(w.arg, c) : null
  const fall = w.fallback ? evaluate(w.fallback, c) : null
  const d = new Float64Array(n), nul = new Uint8Array(n)
  const scale = !arg || w.type === 'int' || w.fn === 'AVG' ? 1 : arg.scale
  const textRank = arg?.dict && (w.fn === 'MIN' || w.fn === 'MAX') ? sortKey(arg) : null
  const samePart = (a: number, b: number) => parts.every((p) => p[a] === p[b])
  const samePeer = (a: number, b: number) => ords.every((o) => o.d[a] === o.d[b])
  for (let s = 0; s < n; ) {
    let e = s + 1
    while (e < n && samePart(ix[s]!, ix[e]!)) e++
    let rank = 1, dense = 1, peerEnd = s
    for (let i = s; i < e; i++) {
      const row = ix[i]!
      if (i > s && !samePeer(ix[i - 1]!, row)) {
        rank = i - s + 1
        dense++
      }
      if (w.fn === 'ROW_NUMBER') d[row] = i - s + 1
      else if (w.fn === 'RANK') d[row] = rank
      else if (w.fn === 'DENSE_RANK') d[row] = dense
      else if (w.fn === 'LAG' || w.fn === 'LEAD') {
        const j = w.fn === 'LAG' ? i - w.offset : i + w.offset
        if (j >= s && j < e) {
          if (arg!.nul?.[ix[j]!]) nul[row] = 1
          else d[row] = arg!.d[ix[j]!]!
        } else if (fall && !fall.nul?.[row] && !fall.dict && !arg!.dict) d[row] = (fall.d[row]! / fall.scale) * scale
        else nul[row] = 1
      } else {
        // Default frame: from the start of the partition to the last row that ties with this one.
        let lo = s, hi: number
        if (w.frame) {
          lo = Math.max(s, edge(w.frame.from, i, s, e))
          hi = Math.min(e - 1, edge(w.frame.to, i, s, e))
        } else if (!ords.length) hi = e - 1
        else {
          if (peerEnd <= i) {
            peerEnd = i + 1
            while (peerEnd < e && samePeer(row, ix[peerEnd]!)) peerEnd++
          }
          hi = peerEnd - 1
        }
        frame(w, arg, textRank, ix, lo, hi, row, d, nul, i > s && lo === s)
      }
    }
    s = e
  }
  if (w.fn === 'AVG' && arg) for (let i = 0; i < n; i++) d[i] = d[i]! / arg.scale
  const dict = arg?.dict && !['COUNT', 'ROW_NUMBER', 'RANK', 'DENSE_RANK'].includes(w.fn) ? arg.dict : null
  return { n, type: w.type, d, nul: nul.some((x) => x) ? nul : null, dict, scale }
}

// State of the previous row's frame. While a frame keeps the same start, its answer only needs the new rows.
let lastHi = -1, runSum = 0, runCnt = 0, runBest = -1
function frame(w: Win, arg: Vec | null, rank: Float64Array | null, ix: Int32Array, lo: number, hi: number, row: number, d: Float64Array, nul: Uint8Array, more: boolean): void {
  if (w.fn === 'COUNT' && !arg) {
    d[row] = Math.max(0, hi - lo + 1)
    return
  }
  if (w.fn === 'FIRST_VALUE') {
    if (lo > hi || arg!.nul?.[ix[lo]!]) nul[row] = 1
    else d[row] = arg!.d[ix[lo]!]!
    return
  }
  if (w.fn === 'MIN' || w.fn === 'MAX') {
    let best = more ? runBest : -1
    for (let j = more ? Math.max(lo, lastHi + 1) : lo; j <= hi; j++) {
      const r = ix[j]!
      if (arg!.nul?.[r]) continue
      const k = rank ?? arg!.d
      if (best < 0 || (w.fn === 'MIN' ? k[r]! < k[best]! : k[r]! > k[best]!)) best = r
    }
    runBest = best
    lastHi = more ? Math.max(hi, lastHi) : hi
    if (best < 0) nul[row] = 1
    else d[row] = arg!.d[best]!
    return
  }
  let sum = 0, cnt = 0, j = lo
  if (more) {
    sum = runSum
    cnt = runCnt
    j = Math.max(lo, lastHi + 1)
  }
  for (; j <= hi; j++) {
    const r = ix[j]!
    if (arg!.nul?.[r]) continue
    sum += arg!.d[r]!
    cnt++
  }
  lastHi = more ? Math.max(hi, lastHi) : hi
  runSum = sum
  runCnt = cnt
  if (w.fn === 'COUNT') d[row] = cnt
  else if (!cnt) nul[row] = 1
  else d[row] = w.fn === 'SUM' ? sum : sum / cnt
}

function edge(b: { kind: string; n?: number; dir?: string }, i: number, s: number, e: number): number {
  if (b.kind === 'current') return i
  if (b.kind === 'unbounded') return b.dir === 'preceding' ? s : e - 1
  return b.dir === 'preceding' ? i - b.n! : i + b.n!
}

export function valueAt(v: Vec, i: number): Value {
  if (v.nul?.[i]) return null
  const x = v.d[i]!
  if (v.dict) return v.dict[x]!
  if (v.type === 'date') return iso(x)
  if (v.type === 'bool') return x !== 0
  return v.scale === 1 ? x : x / v.scale
}
