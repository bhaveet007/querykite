import type { ColType } from './column.ts'
import { TextOut, type Vec } from './expr.ts'

/** Stands for NULL inside hash keys. No stored value can equal it. */
export const NULL_KEY = -Number.MAX_VALUE

const f64 = new Float64Array(1)
const u32 = new Uint32Array(f64.buffer)
export function hash(v: number, seed = 0): number {
  let h: number
  if (v === (v | 0)) h = v | 0
  else {
    f64[0] = v
    h = u32[0]! ^ Math.imul(u32[1]!, 0x9e3779b1)
  }
  h = Math.imul(h ^ (h >>> 16) ^ seed, 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return h ^ (h >>> 16)
}

/** Growable column of values. Text from different dictionaries is recoded onto one. */
export class GrowVec {
  readonly type: ColType
  d = new Float64Array(1024)
  nul: Uint8Array | null = null
  n = 0
  scale = 1
  dict: readonly string[] | null = null
  private own: TextOut | null = null
  private luts = new WeakMap<readonly string[], Int32Array>()

  constructor(type: ColType) {
    this.type = type
  }

  private reserve(extra: number): void {
    const want = this.n + extra
    if (want > this.d.length) {
      const d = new Float64Array(Math.max(want, this.d.length * 2))
      d.set(this.d.subarray(0, this.n))
      this.d = d
    }
    if (this.nul && this.nul.length < this.d.length) {
      const o = new Uint8Array(this.d.length)
      o.set(this.nul.subarray(0, this.n))
      this.nul = o
    }
  }

  push(v: Vec): void {
    this.reserve(v.n)
    this.scale = v.scale
    const src = v.dict ? this.recode(v) : v.d
    this.d.set(v.n === src.length ? src : src.subarray(0, v.n), this.n)
    if (v.nul) {
      this.nul ??= new Uint8Array(this.d.length)
      this.nul.set(v.nul.length === v.n ? v.nul : v.nul.subarray(0, v.n), this.n)
    }
    this.n += v.n
  }

  recode(v: Vec): Float64Array {
    const dict = v.dict!
    if (this.dict === null) this.dict = dict
    if (this.dict === dict) return v.d
    if (!this.own) {
      // First sight of a second dictionary: move what is stored onto a private one.
      this.own = new TextOut()
      const old = this.dict
      for (let i = 0; i < this.n; i++) if (!this.nul?.[i]) this.d[i] = this.own.code(old[this.d[i]!]!)
      this.dict = this.own.dict
      this.remapped?.(old, this.own)
    }
    let lut = this.luts.get(dict)
    if (!lut || lut.length < dict.length) this.luts.set(dict, (lut = new Int32Array(dict.length).fill(-1)))
    const o = new Float64Array(v.n)
    for (let i = 0; i < v.n; i++) {
      if (v.nul?.[i]) continue
      const c = v.d[i]!
      if (lut[c] === -1) lut[c] = this.own.code(dict[c]!)
      o[i] = lut[c]!
    }
    return o
  }
  /** Called when stored codes change meaning, so holders of old codes can follow. */
  remapped: ((old: readonly string[], now: TextOut) => void) | null = null

  vec(): Vec {
    return { n: this.n, type: this.type, d: this.d.subarray(0, this.n), nul: this.nul ? this.nul.subarray(0, this.n) : null, dict: this.type === 'text' ? (this.dict ?? ['']) : null, scale: this.scale }
  }
}

/** Always recodes text onto a private dictionary, so codes from any batch can be compared. */
export class Recoder {
  readonly out = new TextOut()
  private fixed: readonly string[] | null = null
  private readonly luts = new WeakMap<readonly string[], Int32Array>()
  private readonly stable: boolean
  constructor(stable: boolean) {
    this.stable = stable
  }
  get dict(): readonly string[] {
    return this.fixed ?? (this.out.dict.length ? this.out.dict : [''])
  }
  codes(v: Vec): Float64Array {
    if (!v.dict) return v.d
    if (this.stable) {
      this.fixed ??= v.dict
      if (this.fixed === v.dict) return v.d
    }
    let lut = this.luts.get(v.dict)
    if (!lut || lut.length < v.dict.length) this.luts.set(v.dict, (lut = new Int32Array(v.dict.length).fill(-1)))
    const o = new Float64Array(v.n)
    for (let i = 0; i < v.n; i++) {
      if (v.nul?.[i]) continue
      const c = v.d[i]!
      if (lut[c] === -1) lut[c] = this.out.code(v.dict[c]!)
      o[i] = lut[c]!
    }
    return o
  }
}

/** Known bounds of a group key, used to address groups directly instead of hashing. */
export interface KeyRange {
  min: number
  size: number
}

export class GroupTable {
  readonly width: number
  readonly keys: Float64Array[]
  count = 0
  private cap = 1024
  private slots: Int32Array
  private readonly ranges: KeyRange[] | null

  constructor(width: number, ranges: KeyRange[] | null) {
    this.width = width
    this.keys = Array.from({ length: width }, () => new Float64Array(1024))
    this.ranges = ranges
    this.slots = new Int32Array(ranges ? ranges.reduce((a, r) => a * (r.size + 1), 1) : 4096).fill(-1)
  }

  get direct(): boolean {
    return this.ranges !== null
  }

  private add(cols: Float64Array[], nuls: (Uint8Array | null)[], i: number): number {
    if (this.count === this.cap) {
      this.cap *= 2
      for (let k = 0; k < this.width; k++) {
        const d = new Float64Array(this.cap)
        d.set(this.keys[k]!)
        this.keys[k] = d
      }
    }
    for (let k = 0; k < this.width; k++) this.keys[k]![this.count] = nuls[k]?.[i] ? NULL_KEY : cols[k]![i]! + 0
    return this.count++
  }

  /** Gives each row its group number, creating groups as they first appear. */
  assign(cols: Float64Array[], nuls: (Uint8Array | null)[], n: number, out: Int32Array): void {
    const w = this.width
    if (this.ranges) {
      const slots = this.slots
      if (w === 1 && !nuls[0]) {
        const c = cols[0]!, min = this.ranges[0]!.min
        for (let i = 0; i < n; i++) {
          const s = c[i]! - min + 1
          let g = slots[s]!
          if (g < 0) slots[s] = g = this.add(cols, nuls, i)
          out[i] = g
        }
        return
      }
      const at = new Int32Array(n)
      for (let k = 0; k < w; k++) {
        const c = cols[k]!, nul = nuls[k], { min, size } = this.ranges[k]!
        const mul = size + 1
        if (nul) for (let i = 0; i < n; i++) at[i] = at[i]! * mul + (nul[i] ? 0 : c[i]! - min + 1)
        else for (let i = 0; i < n; i++) at[i] = at[i]! * mul + (c[i]! - min + 1)
      }
      for (let i = 0; i < n; i++) {
        const s = at[i]!
        let g = slots[s]!
        if (g < 0) slots[s] = g = this.add(cols, nuls, i)
        out[i] = g
      }
      return
    }
    const h = new Int32Array(n)
    for (let k = 0; k < w; k++) {
      const c = cols[k]!, nul = nuls[k]
      for (let i = 0; i < n; i++) h[i] = hash(nul?.[i] ? NULL_KEY : c[i]!, h[i]! * 31 + k)
    }
    for (let i = 0; i < n; i++) {
      if (this.count * 2 >= this.slots.length) this.grow()
      const mask = this.slots.length - 1
      let s = h[i]! & mask
      for (;;) {
        const g = this.slots[s]!
        if (g < 0) {
          this.slots[s] = out[i] = this.add(cols, nuls, i)
          break
        }
        let same = true
        for (let k = 0; k < w; k++)
          if (this.keys[k]![g] !== (nuls[k]?.[i] ? NULL_KEY : cols[k]![i]!)) {
            same = false
            break
          }
        if (same) {
          out[i] = g
          break
        }
        s = (s + 1) & mask
      }
    }
  }

  private grow(): void {
    const slots = new Int32Array(this.slots.length * 4).fill(-1), mask = slots.length - 1
    for (let g = 0; g < this.count; g++) {
      let h = 0
      for (let k = 0; k < this.width; k++) h = hash(this.keys[k]![g]!, h * 31 + k)
      let s = h & mask
      while (slots[s]! >= 0) s = (s + 1) & mask
      slots[s] = g
    }
    this.slots = slots
  }
}

/** Set of (group, value) pairs, for COUNT(DISTINCT …). */
export class PairSet {
  private slots = new Float64Array(4096).fill(-1)
  private size = 0
  private readonly odd = new Map<number, number>()

  /** True when the pair was not there before. */
  add(group: number, value: number): boolean {
    let v = value
    if (v !== v >>> 0 || v > 0x7fffffff) {
      const id = this.odd.get(v)
      if (id === undefined) this.odd.set(v, (v = 0x80000000 + this.odd.size))
      else v = id
    }
    if (this.size * 2 >= this.slots.length) this.grow()
    const key = group * 4294967296 + v
    const mask = this.slots.length - 1
    let s = hash(v, group) & mask
    for (;;) {
      const k = this.slots[s]!
      if (k === key) return false
      if (k === -1) {
        this.slots[s] = key
        this.size++
        return true
      }
      s = (s + 1) & mask
    }
  }

  private grow(): void {
    const old = this.slots
    this.slots = new Float64Array(old.length * 4).fill(-1)
    const mask = this.slots.length - 1
    for (const key of old) {
      if (key === -1) continue
      const g = Math.floor(key / 4294967296)
      let s = hash(key - g * 4294967296, g) & mask
      while (this.slots[s] !== -1) s = (s + 1) & mask
      this.slots[s] = key
    }
  }
}
