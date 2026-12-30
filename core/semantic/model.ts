import type { Database } from '../engine/db.ts'
import { BRANDS, CATEGORIES, CHANNELS, COUNTRIES, MATERIALS, REGIONS, SEGMENTS, TOP } from '../data/world.ts'
import { region as home } from '../region.ts'

export type Format = 'money' | 'count' | 'percent' | 'number' | 'days' | 'points'
export interface Metric {
  id: string
  label: string
  /** How it is worked out, in words. */
  about: string
  /** SQL with full table.column names. */
  sql: string
  format: Format
  /** Parts add up to the whole, so shares and drivers make sense. */
  additive: boolean
  /** Whether more is better, worse or neither. */
  good: 1 | -1 | 0
  words: string[]
}
export interface Dimension {
  id: string
  label: string
  plural: string
  sql: string
  words: string[]
  /** Values in their natural order, where they have one; `names` turns stored values into words. */
  ordered?: boolean
  names?: Record<string, string>
  values: string[]
  /** Next level down when someone wants more detail. */
  drill?: string
}
export interface Model {
  dataset: string
  title: string
  table: string
  date: string | null
  joins: Record<string, string>
  metrics: Metric[]
  dims: Dimension[]
  /** Words that mean more than one thing here, with the readings to choose from. */
  /** Measures this role may not see, so a question about them gets a straight answer. */
  locked?: { words: string[]; label: string }[]
  unclear: { words: string[]; ask: string; options: string[] }[]
  /** Metrics offered when a question names none. */
  usual: string[]
  first: number
  today: number
  money: string | null
  examples: string[]
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export function shopModel(db: Database, hidden: readonly string[], region: string | null): Model {
  const o = db.tables.get('orders')!, range = o.col('ordered_on')!.range()
  const mine = COUNTRIES.filter((c) => !region || c.region === region)
  const products = db.tables.get('products')!.col('product')!.dict!.values
  const metrics: Metric[] = [
    { id: 'revenue', label: 'Revenue', about: 'What customers paid, before refunds.', sql: 'SUM(orders.revenue)', format: 'money', additive: true, good: 1, words: ['revenue', 'turnover', 'takings', 'gmv', 'money made', 'income', 'sales revenue', 'sales value', 'earnings'] },
    { id: 'orders', label: 'Orders', about: 'Number of orders.', sql: 'COUNT(*)', format: 'count', additive: true, good: 1, words: ['orders', 'order', 'number of orders', 'order count', 'order volume', 'purchases', 'transactions'] },
    { id: 'units', label: 'Units sold', about: 'Number of items across all orders.', sql: 'SUM(orders.quantity)', format: 'count', additive: true, good: 1, words: ['units', 'units sold', 'items', 'items sold', 'pieces', 'quantity', 'quantity sold'] },
    { id: 'aov', label: 'Average order value', about: 'Revenue divided by number of orders.', sql: 'AVG(orders.revenue)', format: 'money', additive: false, good: 1, words: ['average order value', 'average order', 'aov', 'order value', 'basket size', 'average basket', 'order size', 'average order size', 'average spend'] },
    { id: 'net', label: 'Net revenue', about: 'Revenue minus money refunded.', sql: 'SUM(orders.revenue) - SUM(orders.refund_amount)', format: 'money', additive: true, good: 1, words: ['net revenue', 'net sales', 'revenue after refunds'] },
    { id: 'profit', label: 'Gross profit', about: 'Revenue minus what the goods cost.', sql: 'SUM(orders.revenue) - SUM(orders.cost)', format: 'money', additive: true, good: 1, words: ['profit', 'gross profit', 'profits'] },
    { id: 'margin', label: 'Margin', about: 'Gross profit as a share of revenue.', sql: '(SUM(orders.revenue) - SUM(orders.cost)) / SUM(orders.revenue)', format: 'percent', additive: false, good: 1, words: ['margin', 'margins', 'gross margin', 'profit margin', 'profitability', 'profitable'] },
    { id: 'refund_rate', label: 'Refund rate', about: 'Share of orders that were refunded.', sql: 'AVG(orders.refunded)', format: 'percent', additive: false, good: -1, words: ['refund rate', 'return rate', 'refund percentage', 'share refunded', 'refunded share'] },
    { id: 'refunds', label: 'Refunds', about: 'Number of orders refunded.', sql: 'SUM(orders.refunded)', format: 'count', additive: true, good: -1, words: ['refunds', 'returns', 'refunded orders', 'refund', 'refunded', 'number of refunds'] },
    { id: 'refund_amount', label: 'Money refunded', about: 'Total paid back to customers.', sql: 'SUM(orders.refund_amount)', format: 'money', additive: true, good: -1, words: ['money refunded', 'refund amount', 'refund value', 'refund cost', 'cost of refunds', 'amount refunded'] },
    { id: 'customers', label: 'Customers', about: 'Different customers who ordered. One person counts once.', sql: 'COUNT(DISTINCT orders.customer_id)', format: 'count', additive: false, good: 1, words: ['customers', 'customer', 'buyers', 'shoppers', 'number of customers', 'people', 'unique customers'] },
    { id: 'rating', label: 'Average rating', about: 'Mean of the ratings customers left, out of 5.', sql: 'AVG(orders.rating)', format: 'points', additive: false, good: 1, words: ['rating', 'ratings', 'average rating', 'review score', 'satisfaction', 'reviews', 'stars'] },
    { id: 'delivery', label: 'Delivery time', about: 'Mean days from order to door.', sql: 'AVG(orders.delivery_days)', format: 'days', additive: false, good: -1, words: ['delivery time', 'delivery times', 'delivery days', 'delivery', 'shipping time', 'days to deliver', 'delivery speed'] },
    { id: 'discount', label: 'Average discount', about: 'Mean discount given, in percent of the price.', sql: 'AVG(orders.discount_pct) / 100', format: 'percent', additive: false, good: 0, words: ['discount', 'discounts', 'average discount', 'discount rate', 'discounting'] },
  ]
  const seen = metrics.filter((m) => !hidden.some((h) => m.sql.includes(`.${h}`)))
  const has = (id: string) => seen.some((m) => m.id === id)
  return {
    dataset: 'shop', title: 'Harbour & Fen', table: 'orders', date: 'ordered_on',
    joins: { products: 'products.product_id = orders.product_id', customers: 'customers.customer_id = orders.customer_id' },
    metrics: seen,
    locked: metrics.filter((x) => !seen.includes(x)).map((x) => ({ words: x.words, label: x.label })),
    dims: [
      { id: 'region', label: 'Region', plural: 'regions', sql: 'orders.region', words: ['region', 'regions', 'area', 'areas'], values: region ? [region] : [...REGIONS], drill: 'country' },
      { id: 'country', label: 'Country', plural: 'countries', sql: 'orders.country', words: ['country', 'countries', 'market', 'markets', 'where'], values: mine.map((c) => c.name), drill: 'city' },
      { id: 'city', label: 'City', plural: 'cities', sql: 'orders.city', words: ['city', 'cities', 'town', 'towns'], values: mine.flatMap((c) => c.cities.map((x) => x[0])), drill: 'category' },
      { id: 'category', label: 'Category', plural: 'categories', sql: 'orders.category', words: ['category', 'categories', 'department', 'departments', 'product type', 'product types', 'type of product'], values: CATEGORIES.map((c) => c.name), drill: 'product' },
      { id: 'product', label: 'Product', plural: 'products', sql: 'products.product', words: ['product', 'products', 'item name', 'best seller', 'best sellers', 'bestsellers', 'sku', 'skus'], values: [...products], drill: 'channel' },
      { id: 'brand', label: 'Brand', plural: 'brands', sql: 'products.brand', words: ['brand', 'brands', 'maker', 'makers', 'supplier', 'suppliers', 'label', 'labels'], values: BRANDS, drill: 'product' },
      { id: 'material', label: 'Material', plural: 'materials', sql: 'products.material', words: ['material', 'materials'], values: MATERIALS, drill: 'product' },
      { id: 'channel', label: 'Channel', plural: 'channels', sql: 'orders.channel', words: ['channel', 'channels', 'sales channel', 'sales channels', 'platform', 'platforms'], values: [...CHANNELS], drill: 'country' },
      { id: 'segment', label: 'Customer type', plural: 'customer types', sql: 'customers.segment', words: ['segment', 'segments', 'customer type', 'customer types', 'customer segment', 'customer segments', 'type of customer', 'kind of customer'], values: [...SEGMENTS], drill: 'category' },
      { id: 'weekday', label: 'Day of the week', plural: 'days of the week', sql: 'WEEKDAY(orders.ordered_on)', words: ['weekday', 'weekdays', 'day of the week', 'day of week', 'days of the week', 'which day'], ordered: true, names: Object.fromEntries(WEEKDAYS.map((w, i) => [String(i), w])), values: ['1', '2', '3', '4', '5', '6', '0'], drill: 'hour' },
      { id: 'hour', label: 'Hour of day', plural: 'hours', sql: 'orders.ordered_hour', words: ['hour', 'hours', 'time of day', 'hour of day', 'hour of the day', 'what time'], ordered: true, names: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i), `${String(i).padStart(2, '0')}:00`])), values: Array.from({ length: 24 }, (_, i) => String(i)), drill: 'channel' },
      { id: 'discount_step', label: 'Discount', plural: 'discount levels', sql: 'orders.discount_pct', words: ['discount level', 'discount levels', 'discount step'], ordered: true, names: Object.fromEntries([0, 5, 10, 15, 20].map((d) => [String(d), d ? `${d}% off` : 'Full price'])), values: ['0', '5', '10', '15', '20'], drill: 'category' },
    ],
    unclear: [
      { words: ['sales', 'sold', 'selling', 'sell'], ask: 'Sales can mean money or volume. Which one?', options: ['revenue', 'orders', 'units'] },
      { words: ['best', 'worst', 'strongest', 'weakest', 'performance', 'performing', 'doing', 'biggest', 'smallest', 'largest', 'popular', 'most popular', 'top performing'], ask: 'Judged by what?', options: ['revenue', 'units', has('profit') ? 'profit' : 'orders', 'rating'] },
    ],
    usual: ['revenue', 'orders', has('profit') ? 'profit' : 'units', 'customers'],
    first: range.min, today: range.max, money: home.symbol,
    examples: region
      ? ['Revenue by country this month', 'Top 5 products by units last 90 days', 'Refund rate by brand in November', 'Orders by hour and weekday', 'Best cities']
      : ['Revenue by country this year', `Why did orders in ${TOP.name} fall on 17 November?`, 'Top 3 products in each region by profit', 'Refund rate by brand in November', 'Orders by weekday and hour', 'Garden vs Lighting revenue by month', 'Fastest growing countries by revenue vs last year', 'Best products'],
  }
}

const words = (name: string) => name.replaceAll('_', ' ')
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** Builds a vocabulary for an imported file from its column names and types alone. */
export function importModel(db: Database, table: string, title: string): Model {
  const t = db.tables.get(table)!
  const metrics: Metric[] = [{ id: 'rows', label: 'Rows', about: 'Number of rows in the file.', sql: 'COUNT(*)', format: 'count', additive: true, good: 0, words: ['rows', 'row', 'count', 'number', 'how many', 'records', 'entries', words(table)] }]
  const dims: Dimension[] = []
  let date: string | null = null
  for (const c of t.columns) {
    const w = words(c.name), sql = `${table}.${c.name}`
    if (c.type === 'date') date ??= c.name
    const many = /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : /(s|x|ch|sh)$/.test(w) ? `${w}es` : `${w}s`
    if (c.dict && c.dict.values.length <= Math.max(50, t.rows * 0.5)) dims.push({ id: c.name, label: cap(w), plural: many, sql, words: [w, many], values: c.dict.values.slice(0, 500) })
    if (c.type === 'bool') dims.push({ id: c.name, label: cap(w), plural: w, sql, words: [w], values: ['true', 'false'], names: { true: 'Yes', false: 'No' } })
    const idLike = /(^|_)(id|code|no|number|zip|postcode|phone)$/.test(c.name)
    if ((c.type === 'int' || c.type === 'decimal' || c.type === 'float') && !idLike) {
      metrics.push({ id: `sum_${c.name}`, label: `Total ${w}`, about: `Sum of ${w}.`, sql: `SUM(${sql})`, format: 'number', additive: true, good: 0, words: [w, `total ${w}`, `sum of ${w}`] })
      metrics.push({ id: `avg_${c.name}`, label: `Average ${w}`, about: `Mean of ${w}, ignoring blanks.`, sql: `AVG(${sql})`, format: 'number', additive: false, good: 0, words: [`average ${w}`, `mean ${w}`, `avg ${w}`] })
      if (c.type === 'int' && c.distinct() <= 24) dims.push({ id: c.name, label: cap(w), plural: w, sql, words: [`${w} level`], ordered: true, values: [] })
    }
  }
  const range = date ? t.col(date)!.range() : { min: 0, max: 0 }
  const m = metrics[1] ?? metrics[0]!, d = dims[0]
  return {
    dataset: table, title, table, date, joins: {}, metrics, dims,
    unclear: [{ words: ['best', 'worst', 'biggest', 'largest', 'smallest'], ask: 'Judged by what?', options: metrics.slice(0, 5).map((x) => x.id) }],
    usual: metrics.slice(0, 4).map((x) => x.id),
    first: range.min, today: range.max, money: null,
    examples: [d ? `${m.label} by ${words(d.id)}` : m.label, ...(date ? [`${m.label} by month`] : []), ...(dims[1] ? [`Rows by ${words(dims[1].id)}`] : []), ...(d ? [`Top 5 ${d.plural} by rows`] : [])],
  }
}
