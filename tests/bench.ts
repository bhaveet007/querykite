/** Measures the engine on this machine. Run with: npm run bench */
import { cpus } from 'node:os'
import { PLANTED, Shop } from '../core/data/shop.ts'
import { VIEWS } from '../core/data/views.ts'
import { Database } from '../core/engine/db.ts'

const t0 = performance.now()
const db = new Database(), shop = new Shop(7, PLANTED, 400_000)
shop.load(db)
const load = performance.now() - t0
for (const v of VIEWS) db.addView(v)
const t = db.tables.get('orders')!
console.log(`${cpus()[0]!.model}, Node ${process.version}, ${t.rows.toLocaleString('en-GB')} orders, one thread`)
console.log(`Generate and pack: ${load.toFixed(0)} ms. Orders take ${(t.bytes() / 1e6).toFixed(1)} MB packed.`)
const median = (f: () => number) => {
  const xs = Array.from({ length: 31 }, f).sort((a, b) => a - b)
  return xs[15]!.toFixed(2).padStart(7)
}
console.log('\nMedian of 31 runs, result cache off (ms):   from orders | engine’s choice')
for (const [name, sql] of [
  ['Revenue by country', 'SELECT country, SUM(revenue) FROM orders GROUP BY country'],
  ['Revenue by month and category', "SELECT DATE_TRUNC('month', ordered_on) AS m, category, SUM(revenue) FROM orders GROUP BY m, category"],
  ['Last 30 days by channel', "SELECT channel, COUNT(*) FROM orders WHERE ordered_on >= '2026-11-01' GROUP BY channel"],
  ['Refund rate by brand (join)', 'SELECT p.brand, AVG(o.refunded) FROM orders o JOIN products p ON p.product_id = o.product_id GROUP BY p.brand'],
  ['Orders by weekday and hour', 'SELECT WEEKDAY(ordered_on), ordered_hour, COUNT(*) FROM orders GROUP BY 1, 2'],
  ['Distinct customers by region', 'SELECT region, COUNT(DISTINCT customer_id) FROM orders GROUP BY region'],
  ['20 largest orders', 'SELECT order_id, revenue FROM orders ORDER BY revenue DESC, order_id LIMIT 20'],
] as const) {
  const a = median(() => db.query(sql, { force: 'orders' }).ms), b = median(() => db.query(sql, { useCache: false }).ms)
  console.log(`${name.padEnd(32)} ${a} | ${b}  (${db.query(sql, { useCache: false }).candidates.find((c) => c.chosen)!.name})`)
}
const names = t.columns.map((c) => c.name), types = t.columns.map((c) => c.type)
const batches = Array.from({ length: 60 }, () => {
  db.insert('orders', shop.live(1000, names, types))
  return [...db.views.values()].reduce((a, v) => a + v.lastMs, 0)
}).sort((a, b) => a - b)
console.log(`\nBringing three stored totals up to date with 1,000 new orders: ${batches[30]!.toFixed(2)} ms. Building them from nothing: ${[...db.views.values()].reduce((a, v) => a + v.buildMs, 0).toFixed(0)} ms.`)
