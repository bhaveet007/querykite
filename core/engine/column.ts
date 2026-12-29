import { iso } from './dates.ts'

export type ColType = 'int' | 'float' | 'decimal' | 'text' | 'date' | 'bool'
export type Value = number | string | boolean | null

/** Rows per segment. Every segment carries its own min/max, so whole segments can be skipped. */
export const SEG = 8192
export const SEG_SHIFT = 13
export const SEG_MASK = SEG - 1

export type Encoding = 'plain' | 'packed8' | 'packed16' | 'packed32' | 'rle'
type Packed = Uint8Array | Uint16Array | Uint32Array | Float64Array

export interface Segment {
  kind: Encoding
  n: number
  /** Added to every packed value (frame of reference). */
  base: number
  data: Packed
  /** Run ends, for run-length encoded segments. */
  ends: Uint16Array | null
  nulls: Uint8Array | null
  min: number
  max: number
}

/** Dictionary shared by a text column and by every view built from it. */
export class Dict {
  readonly values: string[] = []
  private readonly index = new Map<string, number>()
  code(s: string): number {
    let c = this.index.get(s)
    if (c === undefined) {
      c = this.values.length
      this.values.push(s)
      this.index.set(s, c)
    }
    return c
  }
  find(s: string): number {
    return this.index.get(s) ?? -1
  }
}

const SKETCH_BITS = 65536

export class Column {
  readonly name: string
  readonly type: ColType
  readonly dict: Dict | null
  /** Decimals are held as whole cents, so sums are exact however they are ordered. */
  readonly scale: number
  readonly segs: Segment[] = []
  hasNulls = false
  /** Keep segments unpacked: used by views, whose rows change all the time. */
  readonly hot: boolean
  private readonly sketch = new Uint8Array(SKETCH_BITS / 8)

  constructor(name: string, type: ColType, opts: { dict?: Dict | null; hot?: boolean } = {}) {
    this.name = name
    this.type = type
    this.dict = type === 'text' ? (opts.dict ?? new Dict()) : null
    this.scale = type === 'decimal' ? 100 : 1
    this.hot = opts.hot ?? false
  }

  /** Converts an outside value into the stored number; null stays null. */
  encode(v: Value | undefined): number | null {
    if (v === null || v === undefined) return null
    if (this.dict) return this.dict.code(String(v))
    if (typeof v === 'boolean') return v ? 1 : 0
    const n = v as number
    if (typeof n !== 'number' || Number.isNaN(n)) return null
    return this.scale === 1 ? n : Math.round(n * this.scale)
  }

  external(raw: number): Value {
    if (this.dict) return this.dict.values[raw]!
    if (this.type === 'date') return iso(raw)
    if (this.type === 'bool') return raw !== 0
    return this.scale === 1 ? raw : raw / this.scale
  }

  pushRaw(raw: number | null): void {
    let s = this.segs[this.segs.length - 1]
    if (!s || s.n === SEG) {
      if (s && !this.hot) this.segs[this.segs.length - 1] = pack(s)
      s = { kind: 'plain', n: 0, base: 0, data: new Float64Array(SEG), ends: null, nulls: null, min: Infinity, max: -Infinity }
      this.segs.push(s)
    }
    const i = s.n++
    if (raw === null) {
      s.nulls ??= new Uint8Array(SEG)
      s.nulls[i] = 1
      this.hasNulls = true
      return
    }
    s.data[i] = raw
    if (raw < s.min) s.min = raw
    if (raw > s.max) s.max = raw
    this.mark(raw)
  }

  setRaw(row: number, raw: number | null): void {
    let s = this.segs[row >> SEG_SHIFT]!
    if (s.kind !== 'plain') this.segs[row >> SEG_SHIFT] = s = unpack(s)
    const i = row & SEG_MASK
    if (raw === null) {
      s.nulls ??= new Uint8Array(SEG)
      s.nulls[i] = 1
      this.hasNulls = true
      return
    }
    if (s.nulls) s.nulls[i] = 0
    s.data[i] = raw
    // Min/max may only widen here. A loose range skips less, but never skips wrongly.
    if (raw < s.min) s.min = raw
    if (raw > s.max) s.max = raw
    this.mark(raw)
  }

  getRaw(row: number): number | null {
    const s = this.segs[row >> SEG_SHIFT]!
    const i = row & SEG_MASK
    if (s.nulls && s.nulls[i]) return null
    if (s.kind === 'rle') {
      const ends = s.ends!
      let lo = 0, hi = ends.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (ends[mid]! > i) hi = mid
        else lo = mid + 1
      }
      return s.data[lo]! + s.base
    }
    return s.data[i]! + s.base
  }

  /** Re-packs full segments that updates left unpacked. */
  compact(): void {
    if (this.hot) return
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i]!
      if (s.kind === 'plain' && s.n === SEG) this.segs[i] = pack(s)
    }
  }

  private mark(raw: number): void {
    let h = Math.imul((raw | 0) ^ Math.imul(((raw - Math.floor(raw)) * 1e6) | 0, 0x5bd1e995), 0x9e3779b1)
    h ^= h >>> 15
    h = Math.imul(h, 0x85ebca6b)
    h = (h ^ (h >>> 13)) & (SKETCH_BITS - 1)
    this.sketch[h >> 3]! |= 1 << (h & 7)
  }

  /** Approximate number of distinct values (linear counting). */
  distinct(): number {
    if (this.dict) return this.dict.values.length
    let zero = 0
    for (const b of this.sketch) {
      let x = ~b & 255
      while (x) {
        zero++
        x &= x - 1
      }
    }
    return Math.max(1, Math.round(-SKETCH_BITS * Math.log(Math.max(1, zero) / SKETCH_BITS)))
  }

  range(): { min: number; max: number } {
    let min = Infinity, max = -Infinity
    for (const s of this.segs) {
      if (s.min < min) min = s.min
      if (s.max > max) max = s.max
    }
    return { min, max }
  }

  bytes(): number {
    let b = 0
    for (const s of this.segs) b += s.data.byteLength + (s.ends?.byteLength ?? 0) + (s.nulls?.byteLength ?? 0)
    if (this.dict && !this.hot) for (const v of this.dict.values) b += v.length * 2 + 8
    return b
  }

  encodings(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const s of this.segs) out[s.kind] = (out[s.kind] ?? 0) + 1
    return out
  }
}

export function pack(s: Segment): Segment {
  const n = s.n
  const src = s.data as Float64Array
  let runs = 1, whole = true
  for (let i = 0; i < n; i++) {
    const v = src[i]!
    if (i > 0 && v !== src[i - 1]) runs++
    if (whole && v !== Math.floor(v)) whole = false
  }
  // Null slots keep a zero in the data; widen the frame to hold it.
  const lo = Math.min(s.min, s.nulls ? 0 : Infinity), hi = Math.max(s.max, s.nulls ? 0 : -Infinity)
  const span = whole && Number.isFinite(lo) ? hi - lo : s.min === Infinity ? 0 : Infinity
  const base = Number.isFinite(lo) ? lo : 0
  const width = span <= 0xff ? 1 : span <= 0xffff ? 2 : span <= 0xffffffff ? 4 : 8
  const nulls = s.nulls ? s.nulls.slice(0, n) : null
  if (runs * 10 < n * width) {
    const data = new Float64Array(runs), ends = new Uint16Array(runs)
    let r = -1
    for (let i = 0; i < n; i++) {
      if (i === 0 || src[i] !== src[i - 1]) data[++r] = src[i]!
      ends[r] = i + 1
    }
    return { kind: 'rle', n, base: 0, data, ends, nulls, min: s.min, max: s.max }
  }
  if (width === 8) return { ...s, nulls }
  const data = width === 1 ? new Uint8Array(n) : width === 2 ? new Uint16Array(n) : new Uint32Array(n)
  for (let i = 0; i < n; i++) data[i] = src[i]! - base
  return { kind: width === 1 ? 'packed8' : width === 2 ? 'packed16' : 'packed32', n, base, data, ends: null, nulls, min: s.min, max: s.max }
}

export function unpack(s: Segment): Segment {
  const data = new Float64Array(SEG)
  decode(s, data)
  let nulls: Uint8Array | null = null
  if (s.nulls) {
    nulls = new Uint8Array(SEG)
    nulls.set(s.nulls)
  }
  return { kind: 'plain', n: s.n, base: 0, data, ends: null, nulls, min: s.min, max: s.max }
}

export function decode(s: Segment, out: Float64Array): void {
  const { data, base, n } = s
  if (s.kind === 'rle') {
    const ends = s.ends!
    let i = 0
    for (let r = 0; r < ends.length; r++) {
      const e = ends[r]!, v = data[r]!
      while (i < e) out[i++] = v
    }
  } else if (base === 0) for (let i = 0; i < n; i++) out[i] = data[i]!
  else for (let i = 0; i < n; i++) out[i] = data[i]! + base
}

/** Decodes only the wanted positions, which must be in ascending order. */
export function gather(s: Segment, sel: Int32Array, n: number, out: Float64Array): void {
  const { data, base } = s
  if (s.kind === 'rle') {
    const ends = s.ends!
    let r = 0
    for (let i = 0; i < n; i++) {
      const p = sel[i]!
      while (ends[r]! <= p) r++
      out[i] = data[r]!
    }
  } else for (let i = 0; i < n; i++) out[i] = data[sel[i]!]! + base
}
