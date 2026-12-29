import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PLANTED, Shop } from '../core/data/shop.ts'
import { Database } from '../core/engine/db.ts'
import { findAlerts, alertDrivers, whyFor } from '../core/insight.ts'
import { checkAsk, compareRange, niceRange, resolveTime, type Ask } from '../core/semantic/ask.ts'
import { compile, shape } from '../core/semantic/compile.ts'
import { shopModel } from '../core/semantic/model.ts'
import { parseQuestion, type Choices } from '../core/semantic/parse.ts'
import { showSelect } from '../core/sql/ast.ts'
import { rng } from '../core/data/rng.ts'
import { diff, lite, liteRows, mirror } from './sqlite.ts'
import { VIEWS } from '../core/data/views.ts'

const db = new Database()
new Shop(7, PLANTED, 30_000).load(db)
VIEWS.forEach((v) => db.addView(v))
const m = shopModel(db, [], null)

function ask(q: string, c: Choices = {}): Ask {
  const p = parseQuestion(q, m, c)
  assert.ok(p.ok, `${q}: ${p.ok ? '' : p.message}`)
  return p.ask
}
const like = (q: string, want: Partial<Ask>, c: Choices = {}) => {
  const got = ask(q, c)
  for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k as keyof Ask], v, `${q}: ${k}`)
}
const only = (dim: string, ...values: string[]) => [{ dim, values, not: false }]

test('questions become the right typed query', () => {
  like('Revenue by country this year', { metrics: ['revenue'], dims: ['country'], time: { k: 'this', unit: 'year' } })
  like('how many orders did we get yesterday', { metrics: ['orders'], dims: [], time: { k: 'prev', unit: 'day' } })
  like('Top 5 products by units last 90 days', { metrics: ['units'], dims: ['product'], limit: 5, sort: 'most', time: { k: 'last', n: 90, unit: 'day' } })
  like('Top 3 products in each region by profit', { metrics: ['profit'], dims: ['region', 'product'], per: 'region', limit: 3 })
  like('Garden vs Lighting revenue by month', { dims: ['category', 'time'], grain: 'month', filters: only('category', 'Garden', 'Lighting') })
  like('refund rate in Germany excluding the app', { metrics: ['refund_rate'], filters: [{ dim: 'country', values: ['Germany'], not: false }, { dim: 'channel', values: ['App'], not: true }] })
  like('countries with more than 500 orders', { metrics: ['orders'], dims: ['country'], having: { op: '>', value: 500 }, each: null })
  like('orders over €200 in the UK', { metrics: ['orders'], each: { op: '>', value: 200 }, filters: only('country', 'United Kingdom') })
  like('orders by weekday and hour', { dims: ['weekday', 'hour'] })
  like('revenue this month vs last month', { compare: 'previous', time: { k: 'this', unit: 'month' }, dims: [] })
  like('total revenue last month vs month before', { compare: 'previous', time: { k: 'prev', unit: 'month' }, dims: [] })
  like('average order value vs last year', { metrics: ['aov'], compare: 'year' })
  like('fastest growing countries by revenue vs last year', { sort: 'grew', compare: 'year', dims: ['country'] })
  like('why did orders in Germany fall on 17 November', { why: true, metrics: ['orders'], filters: only('country', 'Germany'), compare: 'previous', time: { k: 'abs', from: '2026-11-17', to: '2026-11-18' } })
  like('share of revenue by channel', { calc: 'share', dims: ['channel'] })
  like('revenue between March and June 2026 by week', { grain: 'week', time: { k: 'abs', from: '2026-03-01', to: '2026-07-01' } })
  like('revenue in Q1 2025', { time: { k: 'abs', from: '2025-01-01', to: '2025-04-01' } })
  like('orders since June', { time: { k: 'abs', from: '2026-06-01', to: null } })
  like('cumulative profit this year', { calc: 'running', dims: ['time'] })
  like('busiest hour', { metrics: ['orders'], dims: ['hour'], sort: 'most' })
  like('revenue on weekends', { filters: only('weekday', '6', '0') })
  like('Luxembourg city orders', { filters: only('city', 'Luxembourg') })
})

test('a question the role may not have answered says why, and nonsense is not guessed at', () => {
  const own = shopModel(db, ['cost', 'unit_cost'], 'Central')
  for (const q of ['profit by country', 'margin by brand this year']) {
    const p = parseQuestion(q, own)
    assert.ok(!p.ok && p.unclear === null && /role can’t see/.test(p.message), q)
  }
  assert.ok(!own.metrics.some((x) => /cost/.test(x.sql)))
  const p = parseQuestion('sing me a song about ducks', m)
  assert.ok(!p.ok && p.unclear === null)
})

test('misspellings are read as the nearest word, and said so', () => {
  const p = parseQuestion('revnue in germny by mnth', m)
  // “mnth” is too short to be sure about, so it asks.
  assert.ok(!p.ok && p.unclear?.key === 'word:mnth')
  const q = parseQuestion('revnue in germny by month', m)
  assert.ok(q.ok)
  assert.deepEqual(q.ask.filters, only('country', 'Germany'))
  assert.equal(q.readings.filter((r) => r.kind === 'fixed').length, 2)
})

test('ambiguous questions get a choice, and the answer settles it', () => {
  for (const [q, key, option] of [['sales last month', 'sales', 'orders'], ['best products', 'best', 'profit'], ['Luxembourg revenue', 'value:luxembourg', 'city'], ['recent refunds', 'recent', '7'], ['by country', 'measure', 'orders'], ['revenue and churn', 'word:churn', '']] as const) {
    const p = parseQuestion(q, m)
    assert.ok(!p.ok && p.unclear, q)
    assert.equal(p.unclear.key, key)
    assert.ok(p.unclear.options.some((o) => o.value === option), q)
    assert.ok(parseQuestion(q, m, { [key]: option }).ok, `${q} once answered`)
  }
  assert.equal(parseQuestion('', m).ok, false)
  assert.equal(parseQuestion('?!', m).ok, false)
})

test('periods compare with the right period', () => {
  const at = (q: string) => niceRange(compareRange(ask(q), m)!)
  assert.equal(at('revenue this month vs last month'), 'Oct 2026')
  assert.equal(at('revenue in Q3 2026 vs the year before'), 'Jul to Sep 2025')
  assert.equal(at('revenue on 17 November vs before'), '10 Nov 2026')
  assert.equal(at('revenue last 30 days vs previous period'), 'Oct 2026')
})

test('every kind of question compiles to SQL that SQLite answers the same way', () => {
  const l = mirror(db), r = rng(8), pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
  for (let i = 0; i < 200; i++) {
    const dims = [pick([...m.dims.map((d) => d.id), 'time', 'time']), pick([...m.dims.map((d) => d.id), 'time'])].slice(0, Math.floor(r() * 3))
    const real = dims.filter((d) => d !== 'time')
    const raw = {
      metrics: [pick(m.metrics).id, ...(dims.length < 2 && r() < 0.2 ? ['revenue'] : [])].filter((x, j, a) => a.indexOf(x) === j),
      dims: [...new Set(dims)], grain: pick(['day', 'week', 'month', 'quarter', 'year']),
      time: pick([null, { k: 'this', unit: 'month' }, { k: 'last', n: 45, unit: 'day' }, { k: 'prev', unit: 'quarter' }, { k: 'abs', from: '2026-02-03', to: '2026-09-01' }]),
      filters: r() < 0.5 ? [{ dim: 'country', values: ['Germany', 'Spain'], not: r() < 0.3 }] : r() < 0.3 ? [{ dim: 'brand', values: ['Lumenor'], not: false }] : [],
      compare: pick([null, null, 'previous', 'year']), sort: pick([null, 'most', 'least', 'grew']), limit: r() < 0.3 ? 4 : null,
      per: new Set(real).size === 2 && r() < 0.5 ? real[0] : null, calc: pick([null, null, 'share', 'running', 'smooth']), having: dims.length && r() < 0.2 ? { op: '>', value: 5 } : null,
    }
    const a = checkAsk(raw, m), c = compile(a, m), sql = showSelect(c.q)
    const got = db.run(c.q, { maxRows: 1e6 })
    const want = liteRows(l, lite(c.q))
    // Money ties in SQLite can be broken by the last binary digit, which exact cents don't have.
    if (!c.q.with.length && c.q.limit === null) assert.equal(diff(got.rows, want, false), null, sql)
    else assert.equal(got.rows.length, want.length, sql)
    shape(got, c, a)
  }
})

test('questions from a link are checked before use', () => {
  assert.throws(() => checkAsk({ metrics: ['nope'] }, m), /measure/)
  assert.throws(() => checkAsk({ metrics: ['revenue'], dims: ['orders.cost'] }, m), /grouping/)
  assert.throws(() => checkAsk({ metrics: ['revenue'], filters: [{ dim: 'x', values: [] }] }, m), /filter/)
  assert.throws(() => checkAsk({ metrics: ['revenue'], time: { k: 'abs', from: "2026-01-01' OR 1=1", to: null } }, m), /time/)
  assert.throws(() => checkAsk(null, m))
  // A regional manager's vocabulary has no cost-based measures at all.
  assert.throws(() => checkAsk({ metrics: ['profit'] }, shopModel(db, ['cost'], 'South')), /measure/)
  const quoted = compile(checkAsk({ metrics: ['orders'], filters: [{ dim: 'city', values: ["x' OR 'a'='a"], not: false }] }, m), m)
  assert.deepEqual(db.run(quoted.q).rows, [[0]])
})

test('unusual changes are found, named precisely, and nothing else is', () => {
  const big = new Database()
  new Shop(7, PLANTED, 400_000).load(big)
  const bm = shopModel(big, [], null), open = { region: null, hidden: [] }
  const list = findAlerts(big, open, bm, bm.today)
  assert.deepEqual(list.map((a) => a.filters.map((f) => f.values[0]).join('+')).sort(), ['Germany+App', 'Lumenor', 'Spain+Textiles'])
  const de = list.find((a) => a.filters[0]!.values[0] === 'Germany')!
  assert.deepEqual([de.from, de.to, de.up], ['2026-11-17', '2026-11-18', false])
  // Asked about Germany as a whole, the app is what stands out.
  const why = whyFor(big, open, bm, checkAsk({ metrics: ['orders'], filters: only('country', 'Germany'), time: { k: 'abs', from: '2026-11-17', to: '2026-11-18' }, compare: 'previous', why: true }, bm))
  assert.equal(why.sets[0]!.dim, 'channel')
  assert.equal(why.sets[0]!.rows[0]!.value, 'App')
  for (const s of alertDrivers(big, open, bm, de).sets) assert.ok(s.rows.length)
  // A manager elsewhere sees none of it.
  assert.equal(findAlerts(big, { region: 'Nordics', hidden: [] }, shopModel(big, [], 'Nordics'), bm.today).filter((a) => a.filters.some((f) => ['Germany', 'Spain'].includes(f.values[0]!))).length, 0)
  for (const seed of [7, 8, 9, 10, 11, 12]) {
    const calm = new Database()
    new Shop(seed, [], 400_000).load(calm)
    assert.deepEqual(findAlerts(calm, open, shopModel(calm, [], null), bm.today).map((a) => a.title), [], `ordinary weeks, seed ${seed}`)
  }
})

test('resolved time never runs past the data', () => {
  assert.equal(resolveTime({ k: 'this', unit: 'day' }, m).to, m.today + 1)
})
