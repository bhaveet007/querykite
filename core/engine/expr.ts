import type { ColType } from './column.ts'
import { civil, iso, trunc, weekday, type Unit } from './dates.ts'

/** A batch of values. Text is always a code into `dict`; decimals are whole cents with scale 100. */
export interface Vec {
  n: number
  type: ColType
  d: Float64Array
  nul: Uint8Array | null
  dict: readonly string[] | null
  scale: number
}

export type BOp = '+' | '-' | '*' | '/' | '%' | '=' | '<>' | '<' | '<=' | '>' | '>='

/** An expression after names have been resolved and types checked. `key` names a column of the batch. */
export type BExpr =
  | { k: 'col'; key: string; src: number; name: string; type: ColType }
  | { k: 'lit'; v: number | string | null; type: ColType }
  | { k: 'arith'; op: BOp; a: BExpr; b: BExpr; type: ColType }
  | { k: 'cmp'; op: BOp; a: BExpr; b: BExpr; type: 'bool' }
  | { k: 'and' | 'or'; a: BExpr; b: BExpr; type: 'bool' }
  | { k: 'not'; e: BExpr; type: 'bool' }
  | { k: 'isnull'; e: BExpr; not: boolean; type: 'bool' }
  | { k: 'in'; e: BExpr; list: (number | string | null)[]; type: 'bool' }
  | { k: 'like'; e: BExpr; p: string; type: 'bool' }
  | { k: 'case'; whens: { when: BExpr; then: BExpr }[]; other: BExpr | null; type: ColType }
  | { k: 'call'; fn: string; args: BExpr[]; unit?: Unit; type: ColType }

export interface Chunk {
  n: number
  get(key: string): Vec
}

export const isNumeric = (t: ColType) => t === 'int' || t === 'float' || t === 'decimal' || t === 'bool'

export function children(e: BExpr): BExpr[] {
  switch (e.k) {
    case 'col':
    case 'lit':
      return []
    case 'arith':
    case 'cmp':
    case 'and':
    case 'or':
      return [e.a, e.b]
    case 'not':
    case 'isnull':
    case 'in':
    case 'like':
      return [e.e]
    case 'case':
      return [...e.whens.flatMap((w) => [w.when, w.then]), ...(e.other ? [e.other] : [])]
    case 'call':
      return e.args
  }
}

/** Rebuilds an expression bottom-up. Returning a value from `f` replaces that node. */
export function rewrite(e: BExpr, f: (e: BExpr) => BExpr | null): BExpr {
  const hit = f(e)
  if (hit) return hit
  const go = (x: BExpr) => rewrite(x, f)
  switch (e.k) {
    case 'col':
    case 'lit':
      return e
    case 'arith':
    case 'cmp':
      return { ...e, a: go(e.a), b: go(e.b) }
    case 'and':
    case 'or':
      return { ...e, a: go(e.a), b: go(e.b) }
    case 'not':
    case 'isnull':
    case 'in':
    case 'like':
      return { ...e, e: go(e.e) }
    case 'case':
      return { ...e, whens: e.whens.map((w) => ({ when: go(w.when), then: go(w.then) })), other: e.other ? go(e.other) : null }
    case 'call':
      return { ...e, args: e.args.map(go) }
  }
}

export function columnsOf(e: BExpr, out: Extract<BExpr, { k: 'col' }>[] = []): Extract<BExpr, { k: 'col' }>[] {
  if (e.k === 'col') out.push(e)
  else for (const c of children(e)) columnsOf(c, out)
  return out
}

export const andAll = (es: BExpr[]): BExpr | null => es.reduce<BExpr | null>((a, b) => (a ? { k: 'and', a, b, type: 'bool' } : b), null)

export function likeTest(p: string): (s: string) => boolean {
  const lower = p.toLowerCase()
  const body = lower.slice(1, -1)
  if (lower.length >= 2 && lower.startsWith('%') && lower.endsWith('%') && !/[%_]/.test(body)) return (s) => s.toLowerCase().includes(body)
  // Greedy matching with one step back per %: linear in practice, never exponential like a regex can be.
  return (s0) => {
    const s = s0.toLowerCase()
    let i = 0, j = 0, star = -1, mark = 0
    while (i < s.length) {
      if (j < lower.length && lower[j] === '%') {
        star = j++
        mark = i
      } else if (j < lower.length && (lower[j] === '_' || lower[j] === s[i])) {
        i++
        j++
      } else if (star >= 0) {
        j = star + 1
        i = ++mark
      } else return false
    }
    while (lower[j] === '%') j++
    return j === lower.length
  }
}

const bool = (n: number, d: Float64Array, nul: Uint8Array | null): Vec => ({ n, type: 'bool', d, nul, dict: null, scale: 1 })

function eitherNull(n: number, a: Uint8Array | null, b: Uint8Array | null): Uint8Array | null {
  if (!a) return b
  if (!b) return a
  const o = new Uint8Array(n)
  for (let i = 0; i < n; i++) o[i] = a[i]! | b[i]!
  return o
}

export function constant(n: number, v: number | string | null, type: ColType): Vec {
  const d = new Float64Array(n)
  if (v === null) return { n, type, d, nul: new Uint8Array(n).fill(1), dict: type === 'text' ? [''] : null, scale: 1 }
  if (typeof v === 'string') return { n, type: 'text', d, nul: null, dict: [v], scale: 1 }
  return { n, type, d: d.fill(v), nul: null, dict: null, scale: 1 }
}

/** Plain numbers, with decimals turned from cents into units. */
export function plain(v: Vec): Float64Array {
  if (v.scale === 1) return v.d
  const o = new Float64Array(v.n)
  for (let i = 0; i < v.n; i++) o[i] = v.d[i]! / v.scale
  return o
}

/** Moves a literal onto a column's cents scale without leaving 1998.9999999999998 behind. */
export function rescale(v: number, scale: number): number {
  if (scale === 1) return v
  const x = v * scale, r = Math.round(x)
  return Math.abs(x - r) < 1e-6 ? r : x
}

function mapDict<T>(v: Vec, f: (s: string) => T): (code: number) => T {
  const lut = new Array<T | undefined>(v.dict!.length)
  return (c) => {
    const hit = lut[c]
    if (hit !== undefined) return hit
    return (lut[c] = f(v.dict![c]!))
  }
}

function textMap(v: Vec, f: (s: string) => string): Vec {
  const dict: string[] = [], seen = new Map<string, number>(), lut = new Int32Array(v.dict!.length).fill(-1)
  const d = new Float64Array(v.n)
  for (let i = 0; i < v.n; i++) {
    if (v.nul?.[i]) continue
    const c = v.d[i]!
    if (lut[c] === -1) {
      const s = f(v.dict![c]!)
      let k = seen.get(s)
      if (k === undefined) {
        seen.set(s, (k = dict.length))
        dict.push(s)
      }
      lut[c] = k
    }
    d[i] = lut[c]!
  }
  return { n: v.n, type: 'text', d, nul: v.nul, dict, scale: 1 }
}

export class TextOut {
  readonly dict: string[] = []
  private readonly seen = new Map<string, number>()
  code(s: string): number {
    let k = this.seen.get(s)
    if (k === undefined) {
      this.seen.set(s, (k = this.dict.length))
      this.dict.push(s)
    }
    return k
  }
}

export function asText(v: Vec, i: number): string {
  const x = v.d[i]!
  if (v.dict) return v.dict[x]!
  if (v.type === 'date') return iso(x)
  return String(x / v.scale)
}

function compare(op: BOp, a: Vec, b: Vec): Vec {
  const n = a.n
  const nul = eitherNull(n, a.nul, b.nul)
  const o = new Float64Array(n)
  if (a.dict && b.dict) {
    if (b.dict.length === 1 && op === '=') {
      const eq = mapDict(a, (s) => (s === b.dict![0] ? 1 : 0))
      for (let i = 0; i < n; i++) if (!nul?.[i]) o[i] = eq(a.d[i]!)
      return bool(n, o, nul)
    }
    for (let i = 0; i < n; i++) {
      if (nul?.[i]) continue
      const x = a.dict[a.d[i]!]!, y = b.dict[b.d[i]!]!
      o[i] = (op === '=' ? x === y : op === '<>' ? x !== y : op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y) ? 1 : 0
    }
    return bool(n, o, nul)
  }
  const same = a.scale === b.scale
  const x = same ? a.d : plain(a), y = same ? b.d : plain(b)
  switch (op) {
    case '=': for (let i = 0; i < n; i++) o[i] = x[i]! === y[i]! ? 1 : 0; break
    case '<>': for (let i = 0; i < n; i++) o[i] = x[i]! !== y[i]! ? 1 : 0; break
    case '<': for (let i = 0; i < n; i++) o[i] = x[i]! < y[i]! ? 1 : 0; break
    case '<=': for (let i = 0; i < n; i++) o[i] = x[i]! <= y[i]! ? 1 : 0; break
    case '>': for (let i = 0; i < n; i++) o[i] = x[i]! > y[i]! ? 1 : 0; break
    default: for (let i = 0; i < n; i++) o[i] = x[i]! >= y[i]! ? 1 : 0
  }
  return bool(n, o, nul)
}

function compareLit(op: BOp, a: Vec, lit: number): Vec {
  const n = a.n, x = a.d, y = rescale(lit, a.scale), o = new Float64Array(n)
  switch (op) {
    case '=': for (let i = 0; i < n; i++) o[i] = x[i]! === y ? 1 : 0; break
    case '<>': for (let i = 0; i < n; i++) o[i] = x[i]! !== y ? 1 : 0; break
    case '<': for (let i = 0; i < n; i++) o[i] = x[i]! < y ? 1 : 0; break
    case '<=': for (let i = 0; i < n; i++) o[i] = x[i]! <= y ? 1 : 0; break
    case '>': for (let i = 0; i < n; i++) o[i] = x[i]! > y ? 1 : 0; break
    default: for (let i = 0; i < n; i++) o[i] = x[i]! >= y ? 1 : 0
  }
  return bool(n, o, a.nul)
}

function arith(op: BOp, type: ColType, a: Vec, b: Vec): Vec {
  const n = a.n
  let nul = eitherNull(n, a.nul, b.nul)
  const o = new Float64Array(n)
  // Cents stay cents for + and - on decimals, and for whole number times decimal.
  if (type === 'decimal') {
    const s = 100
    if (op === '*') for (let i = 0; i < n; i++) o[i] = a.d[i]! * b.d[i]!
    else {
      const fa = s / a.scale, fb = (s / b.scale) * (op === '-' ? -1 : 1)
      for (let i = 0; i < n; i++) o[i] = a.d[i]! * fa + b.d[i]! * fb
    }
    return { n, type, d: o, nul, dict: null, scale: s }
  }
  const x = plain(a), y = plain(b)
  if (op === '+') for (let i = 0; i < n; i++) o[i] = x[i]! + y[i]!
  else if (op === '-') for (let i = 0; i < n; i++) o[i] = x[i]! - y[i]!
  else if (op === '*') for (let i = 0; i < n; i++) o[i] = x[i]! * y[i]!
  else {
    // Dividing by zero gives NULL, as in SQLite.
    const out = new Uint8Array(n)
    let any = false
    for (let i = 0; i < n; i++) {
      if (nul?.[i] || y[i] === 0) {
        out[i] = 1
        any = true
      } else o[i] = op === '/' ? x[i]! / y[i]! : x[i]! % y[i]!
    }
    nul = any ? out : null
  }
  return { n, type, d: o, nul, dict: null, scale: 1 }
}

export function evaluate(e: BExpr, c: Chunk): Vec {
  const n = c.n
  switch (e.k) {
    case 'col':
      return c.get(e.key)
    case 'lit':
      return constant(n, e.v, e.type)
    case 'arith':
      return arith(e.op, e.type, evaluate(e.a, c), evaluate(e.b, c))
    case 'cmp': {
      const a = evaluate(e.a, c)
      if (e.b.k === 'lit' && typeof e.b.v === 'number' && !a.dict) return compareLit(e.op, a, e.b.v)
      return compare(e.op, a, evaluate(e.b, c))
    }
    case 'and':
    case 'or': {
      const a = evaluate(e.a, c), b = evaluate(e.b, c), o = new Float64Array(n)
      const x = a.d, y = b.d
      if (!a.nul && !b.nul) {
        if (e.k === 'and') for (let i = 0; i < n; i++) o[i] = x[i]! && y[i]! ? 1 : 0
        else for (let i = 0; i < n; i++) o[i] = x[i]! || y[i]! ? 1 : 0
        return bool(n, o, null)
      }
      const nul = new Uint8Array(n)
      const settles = e.k === 'and' ? 0 : 1
      for (let i = 0; i < n; i++) {
        const an = a.nul?.[i], bn = b.nul?.[i]
        const av = x[i] ? 1 : 0, bv = y[i] ? 1 : 0
        if ((!an && av === settles) || (!bn && bv === settles)) o[i] = settles
        else if (an || bn) nul[i] = 1
        else o[i] = 1 - settles
      }
      return bool(n, o, nul)
    }
    case 'not': {
      const a = evaluate(e.e, c), o = new Float64Array(n)
      for (let i = 0; i < n; i++) o[i] = a.d[i] ? 0 : 1
      return bool(n, o, a.nul)
    }
    case 'isnull': {
      const a = evaluate(e.e, c), o = new Float64Array(n)
      for (let i = 0; i < n; i++) o[i] = (a.nul?.[i] === 1) !== e.not ? 1 : 0
      return bool(n, o, null)
    }
    case 'in': {
      const a = evaluate(e.e, c), o = new Float64Array(n)
      const hasNull = e.list.includes(null)
      let test: (x: number) => number
      if (a.dict) {
        const set = new Set(e.list)
        test = mapDict(a, (s) => (set.has(s) ? 1 : 0))
      } else {
        const set = new Set(e.list.map((v) => (typeof v === 'number' ? rescale(v, a.scale) : v)))
        test = (x) => (set.has(x) ? 1 : 0)
      }
      const nul = hasNull ? new Uint8Array(n) : a.nul
      for (let i = 0; i < n; i++) {
        if (a.nul?.[i]) {
          nul![i] = 1
          continue
        }
        o[i] = test(a.d[i]!)
        if (hasNull && !o[i]) nul![i] = 1
      }
      return bool(n, o, nul)
    }
    case 'like': {
      const a = evaluate(e.e, c), o = new Float64Array(n), t = likeTest(e.p)
      if (a.dict) {
        const f = mapDict(a, (s) => (t(s) ? 1 : 0))
        for (let i = 0; i < n; i++) if (!a.nul?.[i]) o[i] = f(a.d[i]!)
      } else for (let i = 0; i < n; i++) if (!a.nul?.[i]) o[i] = t(asText(a, i)) ? 1 : 0
      return bool(n, o, a.nul)
    }
    case 'case':
      return pick(e.whens.map((w) => ({ when: evaluate(w.when, c), then: evaluate(w.then, c) })), e.other ? evaluate(e.other, c) : null, e.type, n)
    case 'call':
      return call(e, c)
  }
}

function pick(whens: { when: Vec; then: Vec }[], other: Vec | null, type: ColType, n: number): Vec {
  const d = new Float64Array(n)
  let nul: Uint8Array | null = null
  const out = type === 'text' ? new TextOut() : null
  const scale = type === 'decimal' ? 100 : 1
  for (let i = 0; i < n; i++) {
    let v: Vec | null = other
    for (const w of whens)
      if (w.when.d[i] && !w.when.nul?.[i]) {
        v = w.then
        break
      }
    if (!v || v.nul?.[i]) (nul ??= new Uint8Array(n))[i] = 1
    else if (out) d[i] = out.code(asText(v, i))
    else d[i] = (v.d[i]! * scale) / v.scale
  }
  if (out && !out.dict.length) out.dict.push('')
  return { n, type, d, nul, dict: out?.dict ?? null, scale }
}

function call(e: Extract<BExpr, { k: 'call' }>, c: Chunk): Vec {
  const n = c.n
  const v = e.args.map((a) => evaluate(a, c))
  const a = v[0]!
  const num = (f: (x: number, i: number) => number, type: ColType = e.type): Vec => {
    const x = plain(a), o = new Float64Array(n)
    for (let i = 0; i < n; i++) if (!a.nul?.[i]) o[i] = f(x[i]!, i)
    return { n, type, d: o, nul: a.nul, dict: null, scale: 1 }
  }
  switch (e.fn) {
    case 'DATE_TRUNC':
      return num((x) => trunc(e.unit!, x))
    case 'YEAR':
      return num((x) => civil(x).y)
    case 'QUARTER':
      return num((x) => Math.floor((civil(x).m - 1) / 3) + 1)
    case 'MONTH':
      return num((x) => civil(x).m)
    case 'DAY':
      return num((x) => civil(x).d)
    case 'WEEKDAY':
      return num(weekday)
    case 'ABS':
      return num(Math.abs)
    case 'FLOOR':
      return num(Math.floor)
    case 'CEIL':
      return num(Math.ceil)
    case 'ROUND': {
      const p = e.args[1]?.k === 'lit' ? 10 ** Number(e.args[1].v) : 1
      return num((x) => (Math.sign(x) * Math.round(Math.abs(x) * p * (1 + Number.EPSILON))) / p)
    }
    case 'INT':
      return a.dict ? { ...num((x) => Math.trunc(Number.parseFloat(a.dict![x]!) || 0)) } : num(Math.trunc)
    case 'FLOAT':
      return a.dict ? num((x) => Number.parseFloat(a.dict![x]!) || 0) : num((x) => x)
    case 'TEXT':
      if (a.dict) return a
      return pick([], a, 'text', n)
    case 'LOWER':
      return textMap(a, (s) => s.toLowerCase())
    case 'UPPER':
      return textMap(a, (s) => s.toUpperCase())
    case 'LENGTH': {
      const len = mapDict(a, (s) => s.length)
      return num((x) => len(x))
    }
    case 'COALESCE': {
      const notNull = (x: Vec): Vec => {
        const o = new Float64Array(n)
        for (let i = 0; i < n; i++) o[i] = x.nul?.[i] ? 0 : 1
        return bool(n, o, null)
      }
      return pick(v.slice(0, -1).map((x) => ({ when: notNull(x), then: x })), v[v.length - 1]!, e.type, n)
    }
    case 'NULLIF': {
      const eq = compare('=', a, v[1]!)
      const nul = new Uint8Array(n)
      for (let i = 0; i < n; i++) nul[i] = a.nul?.[i] || (eq.d[i] && !eq.nul?.[i]) ? 1 : 0
      return { ...a, nul }
    }
    case 'CONCAT': {
      const out = new TextOut(), d = new Float64Array(n), nul = eitherNull(n, a.nul, v[1]!.nul)
      for (let i = 0; i < n; i++) if (!nul?.[i]) d[i] = out.code(asText(a, i) + asText(v[1]!, i))
      if (!out.dict.length) out.dict.push('')
      return { n, type: 'text', d, nul, dict: out.dict, scale: 1 }
    }
    default:
      throw new Error(`No such function: ${e.fn}`)
  }
}
