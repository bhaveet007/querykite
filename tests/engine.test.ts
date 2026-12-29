import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rng } from '../core/data/rng.ts'
import { PLANTED, Shop } from '../core/data/shop.ts'
import { Column, pack, SEG } from '../core/engine/column.ts'
import { Database, type Scope } from '../core/engine/db.ts'
import type { Row, Table } from '../core/engine/table.ts'
import { showSelect } from '../core/sql/ast.ts'
import { parseSql } from '../core/sql/parser.ts'
import { copyRows, diff, lite, liteRows, mirror } from './sqlite.ts'
import { randomSelect } from './randomquery.ts'
import { VIEWS } from '../core/data/views.ts'

const SIZE = 20_000
function shop(seed: number, size = SIZE) {
  const db = new Database(), s = new Shop(seed, PLANTED, size)
  s.load(db)
  for (const v of VIEWS) db.addView(v)
  return { db, s }
}
const orders = (db: Database): Table => db.tables.get('orders')!
const live = (db: Database, s: Shop, n: number) => s.live(n, orders(db).columns.map((c) => c.name), orders(db).columns.map((c) => c.type))

test('every encoding gives back exactly what went in', () => {
  const r = rng(1)
  const makers: (() => number)[] = [() => 7, () => Math.floor(r() * 200), () => Math.floor(r() * 60000) - 30000, () => Math.floor(r() * 4e9), () => r() * 1e6 - 5e5, () => Math.floor(r() * 2 ** 45)]
  const kinds = new Set<string>()
  for (const make of [...makers, (() => { let v = 5; return () => (r() < 0.01 ? (v = Math.floor(r() * 9)) : v) })()])
    for (const nulls of [0, 0.1, 1]) {
      const c = new Column('x', 'float'), want: (number | null)[] = []
      for (let i = 0; i < SEG * 2 + 100; i++) {
        const v = r() < nulls ? null : make()
        want.push(v)
        c.pushRaw(v)
      }
      c.segs.forEach((s) => kinds.add(s.kind))
      for (let i = 0; i < 300; i++) {
        const at = Math.floor(r() * want.length), v = r() < 0.2 ? null : make()
        want[at] = v
        c.setRaw(at, v)
      }
      c.compact()
      want.forEach((v, i) => c.getRaw(i) === v || assert.fail(`row ${i}: ${c.getRaw(i)} is not ${v}`))
      for (const s of c.segs) if (s.kind === 'plain' && s.n === SEG) assert.deepEqual(pack(s).kind, 'plain')
    }
  assert.deepEqual([...kinds].sort(), ['packed16', 'packed32', 'packed8', 'plain', 'rle'])
})

test('1,500 random queries match SQLite, whichever way they are run', () => {
  const { db } = shop(11), l = mirror(db), r = rng(2024)
  let viewRuns = 0
  for (let i = 0; i < 1500; i++) {
    const q = randomSelect(r, i % 3 === 0)
    const sql = showSelect(q)
    const want = liteRows(l, lite(q))
    const got = db.run(q, { useCache: false, maxRows: 1e6 })
    const d = diff(got.rows, want, q.order.length > 0)
    assert.equal(d, null, `${sql}\n${lite(q)}\n${d}`)
    // The printed form must read back as the same query.
    assert.equal(showSelect(parseSql(sql).q), sql)
    for (const c of got.candidates) {
      if (c.cost === null || c.chosen) continue
      if (c.kind === 'view') viewRuns++
      const other = db.run(q, { force: c.name, maxRows: 1e6 })
      assert.equal(diff(other.rows, want, q.order.length > 0), null, `${c.name}: ${sql}`)
    }
    if (got.candidates.some((c) => c.chosen && c.kind === 'view')) viewRuns++
  }
  assert.ok(viewRuns > 100, `views were used ${viewRuns} times`)
})

test('views and cached answers stay right while orders arrive and change', () => {
  const { db, s } = shop(5), r = rng(77), t = orders(db)
  const queries = Array.from({ length: 60 }, () => randomSelect(r, true))
  for (let round = 0; round < 25; round++) {
    const from = t.rows
    if (r() < 0.8) db.insert('orders', live(db, s, 1 + Math.floor(r() * 700)))
    const edits: { row: number; set: Row }[] = []
    for (let i = 0; i < 40; i++) {
      const row = Math.floor(r() * (r() < 0.5 ? t.rows : from))
      const rev = t.col('revenue')!.getRaw(row)! / 100
      edits.push({ row, set: r() < 0.7 ? { refunded: 1, refund_amount: rev } : { country: 'Spain', region: 'South', city: 'Madrid', rating: r() < 0.5 ? null : 3 } })
    }
    db.update('orders', edits)
    if (round % 5 === 4) t.compact()
    for (const q of queries) {
      const cached = db.run(q, { maxRows: 1e6 })
      const fresh = db.run(q, { force: 'orders', maxRows: 1e6 })
      assert.equal(diff(cached.rows, fresh.rows, true), null, `round ${round}, cached ${cached.cached}: ${showSelect(q)}`)
    }
  }
  const st = db.cacheStats
  assert.ok(st.hits > 50 && st.kept > 50 && st.dropped > 50, JSON.stringify(st))
  // And the end state agrees with SQLite, not only with ourselves.
  const l = mirror(db)
  for (const q of queries) assert.equal(diff(db.run(q, { maxRows: 1e6 }).rows, liteRows(l, lite(q)), q.order.length > 0), null, showSelect(q))
})

test('a maintained view equals one built from nothing', () => {
  const { db, s } = shop(9)
  for (let i = 0; i < 10; i++) db.insert('orders', live(db, s, 500))
  db.update('orders', Array.from({ length: 200 }, (_, i) => ({ row: i * 90, set: { refunded: 1, refund_amount: 5 } })))
  const other = new Database()
  other.add(orders(db))
  for (const v of VIEWS) {
    const a = db.views.get(v.name)!.table, b = other.addView(v).table
    const dump = (t: Table) => Array.from({ length: t.rows }, (_, i) => t.columns.map((c) => c.getRaw(i)).join()).filter((x) => x).sort()
    assert.deepEqual(dump(a), dump(b))
  }
})

test('a regional role gets exactly what a database holding only its region would give', () => {
  const { db } = shop(3)
  const scope: Scope = { region: 'South', hidden: [] }
  const l = mirror(db)
  l.exec("DELETE FROM orders WHERE region <> 'South'; DELETE FROM customers WHERE region <> 'South'")
  const r = rng(4)
  for (let i = 0; i < 500; i++) {
    const q = randomSelect(r)
    const got = db.run(q, { scope, maxRows: 1e6 })
    assert.equal(diff(got.rows, liteRows(l, lite(q)), q.order.length > 0), null, showSelect(q))
  }
})

test('the access rule cannot be written around', () => {
  const { db } = shop(3)
  const scope: Scope = { region: 'South', hidden: ['cost', 'unit_cost'] }
  const all = (sql: string) => db.query(sql, { scope, useCache: false }).rows
  assert.deepEqual(all("select distinct region from orders where region <> 'South' or 1 = 1"), [['South']])
  assert.deepEqual(all('select distinct region from customers'), [['South']])
  assert.deepEqual(all("with x as (select region, revenue from orders) select region, count(*) > 0 from x group by region"), [['South', true]])
  assert.deepEqual(all("select count(*) from (select * from orders) as x where x.region = 'West'"), [[0]])
  assert.deepEqual(all("select count(*) from products p left join orders o on o.product_id = p.product_id and o.region = 'West' where o.order_id is not null"), [[0]])
  assert.throws(() => all('select sum(cost) from orders'), /can’t see cost/)
  assert.throws(() => all('select 1 from orders where cost > 5'), /can’t see cost/)
  assert.throws(() => all('select o.revenue from orders o order by o.cost'), /can’t see cost/)
  assert.throws(() => all('select count(*) from orders o join products p on p.unit_cost = o.quantity'), /can’t see unit_cost/)
  assert.ok(!db.query('select * from orders limit 1', { scope }).columns.some((c) => c.name === 'cost'))
  // Cached answers are never shared between roles.
  const sql = 'select count(*) from orders'
  const open = db.query(sql).rows[0]![0] as number
  assert.ok((db.query(sql, { scope }).rows[0]![0] as number) < open)
  assert.equal(db.query(sql).cached, true)
})

test('window functions and derived tables match SQLite', () => {
  const { db } = shop(21), l = mirror(db)
  for (const sql of [
    'WITH m AS (SELECT region, country, SUM(revenue) AS r FROM orders GROUP BY region, country) SELECT region, country, r, RANK() OVER (PARTITION BY region ORDER BY r DESC) AS k, r / SUM(r) OVER (PARTITION BY region) AS s FROM m ORDER BY region, k',
    "WITH t AS (SELECT region, product_id, SUM(quantity) AS q, ROW_NUMBER() OVER (PARTITION BY region ORDER BY SUM(quantity) DESC, product_id) AS k FROM orders GROUP BY region, product_id) SELECT * FROM t WHERE k <= 3 ORDER BY region, k",
    "SELECT DATE_TRUNC('month', ordered_on) AS m, SUM(SUM(revenue)) OVER (ORDER BY DATE_TRUNC('month', ordered_on)) AS run, LAG(SUM(revenue), 2) OVER (ORDER BY DATE_TRUNC('month', ordered_on)) AS b, AVG(SUM(revenue)) OVER (ORDER BY DATE_TRUNC('month', ordered_on) ROWS BETWEEN 2 PRECEDING AND 1 FOLLOWING) AS a FROM orders GROUP BY m ORDER BY m",
    'SELECT order_id, MAX(revenue) OVER (PARTITION BY country ORDER BY order_id ROWS BETWEEN 5 PRECEDING AND 2 PRECEDING) AS x, DENSE_RANK() OVER (ORDER BY quantity) AS d, FIRST_VALUE(city) OVER (PARTITION BY country ORDER BY order_id) AS f FROM orders ORDER BY order_id LIMIT 500',
    'SELECT p.brand, x.n FROM products p JOIN (SELECT product_id, COUNT(*) AS n FROM orders GROUP BY product_id) AS x ON x.product_id = p.product_id ORDER BY x.n DESC, p.product_id LIMIT 9',
    'SELECT a.order_id, b.order_id FROM orders a JOIN orders b ON a.customer_id = b.customer_id AND a.product_id = b.product_id WHERE a.order_id < b.order_id ORDER BY 1, 2 LIMIT 50',
  ]) {
    const q = parseSql(sql).q
    // SQLite resolves the alias in GROUP BY itself.
    assert.equal(diff(db.run(q).rows, liteRows(l, lite(q)), true), null, sql)
  }
  copyRows(db, l, 'products', 240)
})

test('mistakes get a plain explanation and a position', () => {
  const { db } = shop(1, 9000)
  for (const [sql, want] of [
    ['select revenu from orders', /Did you mean revenue/], ['select * from order_s', /Did you mean orders/], ['select country, sum(revenue) from orders', /must be in GROUP BY/], ['drop table orders', /read-only/],
    ['select sum(country) from orders', /needs a number/], ["select * from orders where ordered_on > 'soon'", /not a date/], ['select * from orders where', /ends too early/], ["select * from orders where country = 'x", /closing quote/],
    ['select product_id from orders join products on orders.product_id = products.product_id', /more than one table/], ['select * from orders where sum(revenue) > 1', /HAVING/], ['select a.order_id from orders a join orders b on a.region = b.region', /too many rows/],
  ] as const) assert.throws(() => db.query(sql), want, sql)
})
