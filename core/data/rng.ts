/** Small seeded random generator (sfc32): the same seed always gives the same data. */
export type Rng = () => number
export function rng(seed: number): Rng {
  let a = 0x9e3779b9 ^ seed, b = 0x243f6a88, c = 0xb7e15162, d = seed | 1
  const next = () => {
    const t = (((a + b) | 0) + d) | 0
    d = (d + 1) | 0
    a = b ^ (b >>> 9)
    b = (c + (c << 3)) | 0
    c = ((c << 21) | (c >>> 11)) + t | 0
    return (t >>> 0) / 4294967296
  }
  for (let i = 0; i < 12; i++) next()
  return next
}
export function chooser(weights: readonly number[]): (r: Rng) => number {
  const cum: number[] = []
  let s = 0
  for (const w of weights) cum.push((s += w))
  return (r) => {
    const x = r() * s
    let lo = 0, hi = cum.length - 1
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (cum[m]! > x) hi = m
      else lo = m + 1
    }
    return lo
  }
}
