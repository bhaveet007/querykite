import { civil, parseIso, weekday } from '../engine/dates.ts'
import type { Database } from '../engine/db.ts'
import { Table, type Row } from '../engine/table.ts'
import { chooser, rng, type Rng } from './rng.ts'
import { BRANDS, BRANDS_BY_CATEGORY, CATEGORIES, CHANNELS, COUNTRIES, MATERIALS, NAMES, SEGMENTS } from './world.ts'

export const FIRST_DAY = parseIso('2024-12-01')!
export const LAST_DAY = parseIso('2026-11-30')!
export const ORDERS = 400_000
const CUSTOMERS = 60_000

/** Something out of the ordinary that changes the orders being made. */
export interface Incident {
  kind: 'outage' | 'refunds' | 'surge'
  from: number
  to: number
  country?: string
  channel?: string
  brand?: string
  category?: string
  /** Outage: share of orders lost. Refunds: refund rate. Surge: times the usual number. */
  strength: number
}

/** Seasons are given by month and blended from one mid-month to the next, so nothing jumps on the 1st. */
function seasonal(byMonth: readonly number[], d: number): number {
  const c = civil(d), x = c.m - 1 + (c.d - 15) / 30.5
  const a = Math.floor(x), t = x - a
  return byMonth[(a + 12) % 12]! * (1 - t) + byMonth[(a + 13) % 12]! * t
}
const YEAR = [1.02, 0.94, 0.95, 0.97, 0.98, 0.93, 0.89, 0.92, 1, 1.06, 1.18, 1.24]

const day = (s: string) => parseIso(s)!
export const PLANTED: Incident[] = [
  { kind: 'outage', from: day('2026-11-17'), to: day('2026-11-18'), country: 'Germany', channel: 'App', strength: 0.96 },
  { kind: 'refunds', from: day('2026-11-21'), to: day('2026-11-23'), brand: 'Lumenor', strength: 0.55 },
  { kind: 'surge', from: day('2026-11-26'), to: day('2026-11-26'), country: 'Spain', category: 'Textiles', strength: 7 },
]

interface Product {
  id: number
  category: number
  brand: number
  /** In cents. */
  price: number
  cost: number
}

const CHANNEL_WEIGHTS: Record<string, number[]> = { Germany: [34, 44, 14, 8], 'United Kingdom': [40, 30, 14, 16], Sweden: [44, 32, 8, 16] }
const HOURS = [2, 1, 1, 1, 1, 2, 4, 8, 14, 20, 24, 26, 28, 25, 22, 21, 22, 26, 32, 38, 40, 34, 20, 8]

export class Shop {
  private readonly r: Rng
  private readonly products: Product[] = []
  private readonly byCategory: number[][] = CATEGORIES.map(() => [])
  private readonly pickProduct: ((r: Rng) => number)[]
  private readonly customers: { id: number; joined: number }[][] = COUNTRIES.map(() => [])
  private readonly pickCity = COUNTRIES.map((c) => chooser(c.cities.map((x) => x[1])))
  private readonly pickChannel = COUNTRIES.map((c) => chooser(CHANNEL_WEIGHTS[c.name] ?? [44, 30, 14, 12]))
  private readonly pickHour = chooser(HOURS)
  readonly incidents: Incident[]
  private nextId = 1
  today = LAST_DAY
  private leftToday = 0
  private readonly perDay: number

  constructor(seed: number, incidents: readonly Incident[], orders: number) {
    this.r = rng(seed)
    this.incidents = [...incidents]
    let sum = 0
    for (let d = FIRST_DAY; d <= LAST_DAY; d++) sum += this.demand(d)
    this.perDay = orders / sum
    const r = this.r
    let id = 1
    CATEGORIES.forEach((c, ci) => {
      const seen = new Set<string>()
      for (let i = 0; i < 30; i++) {
        const [lo, hi] = c.price
        const price = Math.round((lo + (hi - lo) * r() ** 2) * 100 / 50) * 50 - 1
        const p: Product = { id: id++, category: ci, brand: BRANDS_BY_CATEGORY[ci]![i % 3]!, price, cost: Math.round(price * (1 - c.margin) * (0.9 + r() * 0.2)) }
        this.products.push(p)
        this.byCategory[ci]!.push(p.id)
        let name: string
        do name = `${NAMES[Math.floor(r() * NAMES.length)]} ${c.nouns[i % c.nouns.length]}`
        while (seen.has(name))
        seen.add(name)
        this.names.push(name)
      }
    })
    this.pickProduct = CATEGORIES.map(() => chooser(Array.from({ length: 30 }, (_, i) => 1 / (i + 3))))
  }
  private readonly names: string[] = []

  /** Relative demand on a day: growth, season and day of the week. */
  private demand(d: number): number {
    const t = (d - FIRST_DAY) / 365
    const season = seasonal(YEAR, d)
    const week = [1.18, 1.02, 0.95, 0.94, 0.96, 0.98, 1.12][weekday(d)]!
    return (1 + 0.24 * t) * season * week
  }

  load(db: Database, onProgress?: (share: number) => void): void {
    const r = this.r
    const products = new Table('products', [
      { name: 'product_id', type: 'int' }, { name: 'product', type: 'text' }, { name: 'category', type: 'text' }, { name: 'brand', type: 'text' },
      { name: 'material', type: 'text' }, { name: 'list_price', type: 'decimal' }, { name: 'unit_cost', type: 'decimal' },
    ])
    this.products.forEach((p, i) => products.append({ product_id: p.id, product: this.names[i]!, category: CATEGORIES[p.category]!.name, brand: BRANDS[p.brand]!, material: MATERIALS[Math.floor(r() * MATERIALS.length)]!, list_price: p.price / 100, unit_cost: p.cost / 100 }))
    const customers = new Table('customers', [
      { name: 'customer_id', type: 'int' }, { name: 'segment', type: 'text' }, { name: 'joined_on', type: 'date' }, { name: 'region', type: 'text' }, { name: 'country', type: 'text' },
    ])
    const pickCountry = chooser(COUNTRIES.map((c) => c.weight)), pickSegment = chooser([70, 18, 12])
    const enc = (t: Table, vals: (number | string)[]) => t.appendRaw(vals.map((v, i) => (typeof v === 'string' ? t.columns[i]!.dict!.code(v) : v)))
    for (let i = 1; i <= CUSTOMERS; i++) {
      const c = pickCountry(r)
      // A third were there before the first order; the rest joined steadily.
      const joined = FIRST_DAY - 400 + Math.floor((i / CUSTOMERS) * (LAST_DAY - FIRST_DAY + 400))
      this.customers[c]!.push({ id: i, joined })
      enc(customers, [i, SEGMENTS[pickSegment(r)]!, joined, COUNTRIES[c]!.region, COUNTRIES[c]!.name])
    }
    const orders = new Table('orders', [
      { name: 'order_id', type: 'int' }, { name: 'ordered_on', type: 'date' }, { name: 'ordered_hour', type: 'int' }, { name: 'customer_id', type: 'int' }, { name: 'product_id', type: 'int' },
      { name: 'region', type: 'text' }, { name: 'country', type: 'text' }, { name: 'city', type: 'text' }, { name: 'category', type: 'text' }, { name: 'channel', type: 'text' },
      { name: 'quantity', type: 'int' }, { name: 'discount_pct', type: 'int' }, { name: 'revenue', type: 'decimal' }, { name: 'cost', type: 'decimal' },
      { name: 'refunded', type: 'int' }, { name: 'refund_amount', type: 'decimal' }, { name: 'delivery_days', type: 'int' }, { name: 'rating', type: 'int' },
    ])
    db.add(products)
    db.add(customers)
    for (let d = FIRST_DAY; d <= LAST_DAY; d++) {
      for (const row of this.makeDay(d, Math.max(1, Math.round(this.perDay * this.demand(d) * (0.96 + r() * 0.08))))) enc(orders, row as (number | string)[])
      if (onProgress && (d - FIRST_DAY) % 24 === 0) onProgress((d - FIRST_DAY) / (LAST_DAY - FIRST_DAY))
    }
    db.add(orders)
  }

  private makeDay(d: number, n: number): (number | string | null)[][] {
    const r = this.r
    const live = this.incidents.filter((i) => d >= i.from && d <= i.to)
    const countryW = COUNTRIES.map((c) => c.weight)
    const catW = COUNTRIES.map((c) => CATEGORIES.map((k) => k.weight * seasonal(k.season, d) * (c.region === 'South' && k.name === 'Garden' ? 1.5 : 1) * (c.region === 'Nordics' && k.name === 'Lighting' ? 1.45 : 1)))
    let extra = 0
    for (const s of live) {
      if (s.kind !== 'surge') continue
      const ci = COUNTRIES.findIndex((c) => c.name === s.country), ki = CATEGORIES.findIndex((c) => c.name === s.category)
      const total = countryW.reduce((a, b) => a + b, 0), kt = ci >= 0 ? catW[ci]!.reduce((a, b) => a + b, 0) : 1
      if (ci >= 0 && ki >= 0) extra += Math.round(n * (countryW[ci]! / total) * (catW[ci]![ki]! / kt) * (s.strength - 1))
    }
    const pickCountry = chooser(countryW), pickCat = catW.map((w) => chooser(w))
    const hours = Array.from({ length: n + extra }, () => this.pickHour(r)).sort((a, b) => a - b)
    const out: (number | string | null)[][] = []
    const surge = live.find((i) => i.kind === 'surge')
    const surgeAt = extra ? extra / (n + extra) : 0
    for (const hour of hours) {
      let ci: number, ki: number
      if (surge && r() < surgeAt) {
        ci = COUNTRIES.findIndex((c) => c.name === surge.country)
        ki = CATEGORIES.findIndex((c) => c.name === surge.category)
      } else {
        ci = pickCountry(r)
        ki = pickCat[ci]!(r)
      }
      const c = COUNTRIES[ci]!, channel = CHANNELS[this.pickChannel[ci]!(r)]!
      const pid = this.byCategory[ki]![this.pickProduct[ki]!(r)]!, p = this.products[pid - 1]!, brand = BRANDS[p.brand]!
      const hit = (i: Incident) => (!i.country || i.country === c.name) && (!i.channel || i.channel === channel) && (!i.brand || i.brand === brand) && (!i.category || i.category === CATEGORIES[ki]!.name)
      if (live.some((i) => i.kind === 'outage' && hit(i) && r() < i.strength)) continue
      const pool = this.customers[ci]!
      let known = pool.length
      if (pool[known - 1]!.joined > d) {
        let lo = 1, hi = pool.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (pool[mid]!.joined > d) hi = mid
          else lo = mid + 1
        }
        known = lo
      }
      const cust = pool[Math.floor(r() ** 1.7 * known)]!.id
      const x = r(), qty = x < 0.68 ? 1 : x < 0.88 ? 2 : x < 0.96 ? 3 : 4
      const y = r(), disc = y < 0.6 ? 0 : y < 0.75 ? 5 : y < 0.88 ? 10 : y < 0.96 ? 15 : 20
      const revenue = Math.round((p.price * qty * (100 - disc)) / 100)
      const bad = live.find((i) => i.kind === 'refunds' && hit(i))
      const refunded = r() < (bad ? bad.strength : CATEGORIES[ki]!.refund) ? 1 : 0
      const slow = c.region === 'Nordics' ? 1.4 : c.region === 'South' ? 1 : 0
      const delivery = channel === 'Store' || d > this.today - 2 ? null : Math.max(1, Math.round(1.6 + slow + r() * 2.4 + (ki === 1 ? 2.5 : 0)))
      const rating = r() < 0.32 ? Math.max(1, Math.min(5, Math.round(4.6 - (delivery ?? 2) * 0.16 - refunded * 1.4 + (r() - 0.5) * 2.2))) : null
      out.push([this.nextId++, d, hour, cust, pid, c.region, c.name, c.cities[this.pickCity[ci]!(r)]![0], CATEGORIES[ki]!.name, channel, qty, disc, revenue, p.cost * qty, refunded, refunded ? revenue : 0, delivery, rating])
    }
    return out
  }

  private buffer: (number | string | null)[][] = []
  /** The next `n` live orders. The clock moves on a day whenever a day's usual orders have come in. */
  live(n: number, names: readonly string[], types: readonly string[]): Row[] {
    const out: Row[] = []
    while (out.length < n) {
      if (!this.buffer.length) {
        this.today++
        this.buffer = this.makeDay(this.today, Math.max(1, Math.round(this.perDay * this.demand(this.today) * (0.96 + this.r() * 0.08))))
        this.leftToday = this.buffer.length
        if (!this.leftToday) continue
      }
      for (const raw of this.buffer.splice(0, n - out.length)) {
        const row: Row = {}
        // Dates and cents go in the way any outside caller would send them.
        names.forEach((name, i) => (row[name] = types[i] === 'decimal' ? (raw[i] as number) / 100 : raw[i]!))
        out.push(row)
      }
    }
    return out
  }
}
