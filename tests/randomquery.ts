import type { Expr, FromItem, Select } from '../core/sql/ast.ts'
import type { Rng } from '../core/data/rng.ts'

/** Writes random but valid queries over the shop's tables. */
const c = (name: string, table = 'o'): Expr => ({ k: 'col', table, name })
const num = (v: number): Expr => ({ k: 'num', v })
const str = (v: string): Expr => ({ k: 'str', v })
const fn = (name: string, ...args: Expr[]): Expr => ({ k: 'fn', name, args })
const bin = (op: Extract<Expr, { k: 'bin' }>['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b })

const TEXT: Record<string, string[]> = {
  region: ['Nordics', 'West', 'South', 'Nowhere'], country: ['Germany', 'Spain', 'France', 'Norway', 'Luxembourg'], category: ['Lighting', 'Garden', 'Bath', 'Kitchen'], channel: ['Web', 'App', 'Store'], city: ['Paris', 'Oslo', 'Luxembourg', 'Kraków'],
}
const INTS = ['quantity', 'discount_pct', 'ordered_hour', 'refunded', 'delivery_days', 'rating']
const MONEY = ['revenue', 'cost', 'refund_amount']

export function randomSelect(r: Rng, small = false): Select {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const chance = (p: number) => r() < p
  const date = () => {
    const y = pick([2024, 2025, 2026]), m = y === 2024 ? 12 : 1 + Math.floor(r() * 12)
    return str(`${y}-${String(m).padStart(2, '0')}-${chance(0.5) ? '01' : String(1 + Math.floor(r() * 28)).padStart(2, '0')}`)
  }
  const from: FromItem[] = [{ table: 'orders', sub: null, alias: 'o', join: 'from', on: null }]
  const p = !small && chance(0.35), u = !small && chance(0.3)
  if (p) {
    let on = bin('=', c('product_id', 'p'), c('product_id'))
    if (chance(0.2)) on = bin('AND', on, bin('<>', c('brand', 'p'), str('Norrvik')))
    from.push({ table: 'products', sub: null, alias: 'p', join: chance(0.3) ? 'left' : 'inner', on })
  }
  if (u) from.push({ table: 'customers', sub: null, alias: 'u', join: chance(0.2) ? 'left' : 'inner', on: bin('=', c('customer_id'), c('customer_id', 'u')) })
  if (chance(0.4) && from.length > 1 && from.every((f) => f.join !== 'left')) {
    // Same join, written the other way round.
    const [a, b] = [from[0]!, from[1]!]
    from[0] = { ...b, join: 'from', on: null }
    from[1] = { ...a, join: 'inner', on: b.on }
  }

  const textCol = (): Expr => {
    const x = r()
    if (p && x < 0.3) return c(pick(['brand', 'material', 'product']), 'p')
    if (u && x < 0.5) return c('segment', 'u')
    return c(pick(Object.keys(TEXT)))
  }
  const dateKey = (): Expr => (chance(0.75) ? fn('DATE_TRUNC', str(pick(['week', 'month', 'quarter', 'year'])), c('ordered_on')) : fn(pick(['YEAR', 'MONTH', 'WEEKDAY', 'QUARTER']), c('ordered_on')))
  const cond = (depth: number): Expr => {
    const x = r()
    if (depth > 0 && x < 0.16) return bin('OR', cond(depth - 1), cond(depth - 1))
    if (depth > 0 && x < 0.22) return bin('AND', cond(depth - 1), cond(depth - 1))
    if (depth > 0 && x < 0.28) return { k: 'unary', op: 'NOT', e: cond(depth - 1) }
    if (x < 0.45) return bin(pick(['>=', '<', '<=', '>', '=']), c('ordered_on'), date())
    if (x < 0.6) {
      const k = pick(Object.keys(TEXT))
      return bin(pick(['=', '=', '<>', '<', '>=']), c(k), str(pick(TEXT[k]!)))
    }
    if (x < 0.7) {
      const k = pick(Object.keys(TEXT))
      return { k: 'in', e: c(k), list: [str(pick(TEXT[k]!)), str(pick(TEXT[k]!)), ...(chance(0.1) ? [{ k: 'null' } as Expr] : [])], not: chance(0.3) }
    }
    if (x < 0.78) return bin(pick(['>', '<=', '=', '<>']), c(pick(INTS)), num(Math.floor(r() * 8)))
    if (x < 0.84) return { k: 'between', e: c(pick(MONEY)), lo: num(Math.floor(r() * 60) + 0.5), hi: num(60 + Math.floor(r() * 300)), not: chance(0.2) }
    if (x < 0.9) return { k: 'isnull', e: c(pick(['rating', 'delivery_days'])), not: chance(0.5) }
    if (x < 0.96) return { k: 'like', e: textCol(), p: str(pick(['%er%', 'L%', '%n', '_a%', '%LAMP%'])), not: chance(0.3) }
    // Half a cent off a round number: SQLite holds money as binary fractions, so 23.10 − 22.10 > 1 is true there.
    return bin('>', bin('-', c('revenue'), c('cost')), num(Math.floor(r() * 80) + 0.005))
  }
  let where: Expr | null = null
  for (let i = Math.floor(r() * 4); i > 0; i--) where = where ? bin('AND', where, cond(2)) : cond(2)

  const agg = (): Expr => {
    const x = r()
    if (x < 0.2) return fn('COUNT', { k: 'star' })
    if (x < 0.5) return fn('SUM', c(pick([...MONEY, 'quantity'])))
    if (x < 0.6) return fn('AVG', c(pick([...MONEY, 'rating', 'delivery_days'])))
    if (x < 0.68) return fn(pick(['MIN', 'MAX']), pick([c('revenue'), c('ordered_on'), textCol(), c('rating')]))
    if (x < 0.76) return { ...(fn('COUNT', c(pick(['customer_id', 'country', 'rating', 'revenue', 'city']))) as Extract<Expr, { k: 'fn' }>), distinct: true }
    if (x < 0.82) return fn('COUNT', c(pick(['rating', 'delivery_days'])))
    if (x < 0.88) return bin('/', bin('-', fn('SUM', c('revenue')), fn('SUM', c('cost'))), fn('SUM', c('revenue')))
    if (x < 0.94) return fn('SUM', { k: 'case', whens: [{ when: cond(0), then: c('revenue') }], other: chance(0.5) ? num(0) : null })
    return fn('SUM', bin('*', c('quantity'), c('revenue')))
  }
  const base = { with: [], distinct: false, from, where, having: null, offset: 0 } satisfies Partial<Select>

  if (chance(0.72)) {
    const group = Array.from({ length: Math.floor(r() * 3) }, () => (chance(0.3) ? dateKey() : chance(0.12) ? c(pick(INTS)) : textCol()))
    const aggs = Array.from({ length: 1 + Math.floor(r() * 3) }, agg)
    const items = [...group.map((e, i) => ({ e, alias: `g${i}` })), ...aggs.map((e, i) => ({ e, alias: `t${i}` }))]
    if (group.length && chance(0.2)) {
      const over = { partition: group.length > 1 ? [group[0]!] : [], order: group.map((e) => ({ e, desc: chance(0.5) })), frame: chance(0.4) ? { from: { kind: 'offset' as const, n: Math.floor(r() * 4), dir: 'preceding' as const }, to: { kind: 'current' as const } } : null }
      items.push({ e: { k: 'fn', name: pick(['SUM', 'ROW_NUMBER', 'RANK', 'AVG', 'MIN', 'MAX', 'COUNT', 'LAG']), args: [fn('SUM', c('revenue'))], over }, alias: 'w' })
      const w = items[items.length - 1]!.e as Extract<Expr, { k: 'fn' }>
      if (w.name === 'ROW_NUMBER' || w.name === 'RANK') w.args = []
      if (w.name === 'ROW_NUMBER' || w.name === 'RANK' || w.name === 'LAG') w.over!.frame = null
    }
    return {
      ...base, items, group,
      having: group.length && chance(0.25) ? bin(pick(['>', '<=']), agg0(), num(Math.floor(r() * 40))) : null,
      // Every group key is in ORDER BY, so ties cannot hide a difference.
      order: group.length ? [...(chance(0.5) ? [{ e: { k: 'col', table: null, name: 'g0' } as Expr, desc: chance(0.5) }] : []), ...group.map((e) => ({ e, desc: chance(0.4) }))] : [],
      limit: group.length && chance(0.4) ? 1 + Math.floor(r() * 12) : null, offset: 0,
    }
  }
  const cols = Array.from({ length: 1 + Math.floor(r() * 3) }, () => (chance(0.5) ? textCol() : c(pick([...INTS, ...MONEY, 'ordered_on']))))
  if (chance(0.25)) return { ...base, distinct: true, items: cols.map((e, i) => ({ e, alias: `d${i}` })), group: [], order: cols.map((e) => ({ e, desc: chance(0.4) })), limit: chance(0.5) ? 20 : null }
  return {
    ...base, items: [{ e: c('order_id'), alias: null }, ...cols.map((e, i) => ({ e, alias: `d${i}` })), { e: fn('COALESCE', c('rating'), num(-1)), alias: 'rated' }], group: [],
    order: [...(chance(0.7) ? [{ e: pick(cols), desc: chance(0.5) }] : []), { e: c('order_id'), desc: chance(0.5) }], limit: chance(0.8) ? 1 + Math.floor(r() * 60) : null, offset: chance(0.2) ? 5 : 0,
  }
  function agg0(): Expr {
    return fn('COUNT', { k: 'star' })
  }
}
