/** Colour belongs to a value for the whole visit: filtering never repaints what is left. */
const given = new Map<string, Map<string, number>>()
export function slot(dim: string, value: string, order: readonly string[], together: readonly string[]): number {
  let m = given.get(dim)
  if (!m) given.set(dim, (m = new Map()))
  // Short lists use their own order; long ones take free slots as values first appear.
  if (order.length > 0 && order.length <= 8) return order.indexOf(value) + 1 || 8
  for (const v of together) {
    if (m.has(v)) continue
    const used = new Set(together.map((x) => m.get(x)))
    let s = 1
    while (s < 8 && used.has(s)) s++
    m.set(v, s)
  }
  // Two old values can share a slot when first shown together: move the later one.
  const mine = m.get(value)!
  const clash = together.find((x) => x !== value && m.get(x) === mine)
  if (clash && together.indexOf(clash) < together.indexOf(value)) {
    const used = new Set(together.map((x) => m.get(x)))
    for (let s = 1; s <= 8; s++) if (!used.has(s)) {
      m.set(value, s)
      return s
    }
  }
  return mine
}
export const series = (n: number) => `var(--s${n})`
export const seq = (n: number) => `var(--q${n})`
