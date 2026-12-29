import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryStore, Service, type Event, type RunResult, type Session, type TileResult } from '../core/service.ts'
import { defaultBoard } from '../core/boards.ts'
import { serve } from '../server/http.ts'

type Call = (method: string, input?: unknown, token?: string | null) => Promise<any>
const ORDERS = 20_000

/** The same checks run against the core directly and over HTTP. */
async function contract(call: Call) {
  await assert.rejects(call('ask', { q: 'revenue' }), /session has ended/)
  const start = async (role: string, region?: string) => ((await call('session.start', { role, region })) as { session: Session }).session.token
  const founder = await start('founder'), analyst = await start('analyst'), south = await start('manager', 'South')
  const ask = async (q: string, t: string) => (await call('ask', { q }, t)) as { parsed: { ok: boolean }; result: RunResult | null }

  const all = (await ask('revenue by region', founder)).result!, mine = (await ask('revenue by region', south)).result!
  assert.equal(all.points.length, 4)
  assert.deepEqual(mine.points.map((p) => p.keys[0]), ['South'])
  assert.equal(mine.points[0]!.values[0], all.points.find((p) => p.keys[0] === 'South')!.values[0])
  assert.equal((await ask('sales', founder)).parsed.ok, false)

  await assert.rejects(call('sql', { sql: 'select sum(cost) from orders' }, south), /can’t see cost/)
  await assert.rejects(call('run', { ask: { metrics: ['profit'] } }, south), /measure/)
  await assert.rejects(call('sql', { sql: 'select 1 fro orders' }, founder), /Expected FROM/)
  await assert.rejects(call('live.start', { rate: 500 }, south), /regional manager can’t/)
  await assert.rejects(call('view.set', { name: 'daily_country', on: false }, founder), /founder can’t/)
  await assert.rejects(call('nope', {}, founder), /no request called/)
  await assert.rejects(call('session.start', { role: 'constructor' }), /one of the roles/)

  // Turning stored totals off changes the plan, not the answer.
  const sql = 'select country, sum(revenue) from orders group by country order by country'
  const a = await call('sql', { sql }, analyst)
  assert.equal(a.stats.candidates.find((c: any) => c.chosen).kind, 'view')
  for (const v of ['daily_country', 'monthly_mix']) await call('view.set', { name: v, on: false }, analyst)
  const b = await call('sql', { sql }, analyst)
  assert.equal(b.stats.candidates.find((c: any) => c.chosen).name, 'orders')
  assert.deepEqual(a.table.rows, b.table.rows)
  for (const v of ['daily_country', 'monthly_mix']) await call('view.set', { name: v, on: true }, analyst)

  // Cross-filtering: picking a country narrows other tiles but not the country tile itself.
  const tiles = defaultBoard(false).tiles
  const board = async (filters: unknown[]) => Object.fromEntries(((await call('board', { tiles, filters }, founder)).tiles as TileResult[]).map((t) => [t.id, t]))
  const wide = await board([]), narrow = await board([{ dim: 'country', values: ['Spain'], not: false }])
  assert.equal(narrow.where!.points.length, wide.where!.points.length)
  assert.equal(narrow.total!.points[0]!.values[0], wide.where!.points.find((p) => p.keys[0] === 'Spain')!.values[0])
  assert.deepEqual(narrow.trend!.points.map((p) => p.keys[1]).filter((x, i, l) => l.indexOf(x) === i), ['South'])

  // Imports: visible to the founder, invisible to a manager.
  const report = await call('import.preview', { sample: true }, founder)
  assert.equal(report.kept, 1800)
  const { id } = await call('import.save', {}, founder)
  assert.ok((await call('ask', { q: 'rows by city', dataset: id }, founder)).result.points.length === 6)
  await assert.rejects(call('sql', { sql: `select * from ${id}` }, south), /no table called/)
  await assert.rejects(call('ask', { q: 'rows by city', dataset: id }, south), /isn’t loaded/)

  await call('board.save', { board: { tiles: tiles.slice(0, 2) } }, founder)
  assert.equal((await call('board.get', {}, founder)).tiles.length, 2)
  assert.equal((await call('board.get', {}, south)).tiles.length, tiles.length)
  await call('reset', {}, founder)
  assert.equal((await call('board.get', {}, founder)).tiles.length, tiles.length)
}

test('the core keeps the API contract', async () => {
  let n = 0
  const s = new Service({ store: new MemoryStore(), token: () => `t${n++}`, orders: ORDERS })
  await s.boot()
  await contract((m, i, t = null) => s.call(m, i, t))
})

test('the HTTP server keeps the same contract and streams live orders', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'querykite-'))
  const api = await serve({ port: 0, file: join(dir, 'state.json'), orders: ORDERS })
  try {
    const call: Call = async (method, input = {}, token = null) => {
      const r = await fetch(`${api.url}/api/${method}`, { method: 'POST', body: JSON.stringify(input), headers: token ? { authorization: `Bearer ${token}` } : {} })
      const j = (await r.json()) as any
      if (!r.ok) throw new Error(j.error.message)
      return j
    }
    await contract(call)
    const bad = await fetch(`${api.url}/api/ask`, { method: 'POST', body: '{' })
    assert.equal(bad.status, 400)
    const { session } = await call('session.start', { role: 'founder' })
    const events = await fetch(`${api.url}/api/events`)
    const reader = events.body!.getReader()
    await call('live.start', { rate: 2500 }, session.token)
    let text = ''
    while (!text.includes('event: live')) text += new TextDecoder().decode((await reader.read()).value)
    await call('live.stop', {}, session.token)
    await reader.cancel()
    assert.match(text, /"running":true/)
  } finally {
    await api.close()
    await rm(dir, { recursive: true })
  }
})

test('every outage the page offers is noticed, however long orders have been running', async () => {
  for (const before of [0, 23, 61]) {
    const s = new Service({ store: new MemoryStore(), token: () => 'x', emit: () => {} })
    await s.boot()
    await s.call('session.start', { role: 'founder' }, null)
    if (before) await s.call('live.start', { rate: 10000 }, 'x')
    for (let i = 0; i < before; i++) s.tick(100)
    for (const [country, channel] of [['Germany', 'App'], ['United Kingdom', 'Web'], ['France', 'Web'], ['Germany', 'Web']]) {
      await s.call('live.break', { country, channel }, 'x')
      for (let i = 0; i < 900 && s.liveRunning; i++) s.tick(100)
      const { alerts } = (await s.call('alerts', {}, 'x')) as { alerts: { title: string }[] }
      assert.ok(alerts.some((a) => a.title.startsWith(`${country} · ${channel}`)), `${country} ${channel} after ${before}: ${alerts.map((a) => a.title).join('; ')}`)
    }
  }
})

test('a live outage is noticed and explained', async () => {
  const events: Event[] = []
  const s = new Service({ store: new MemoryStore(), token: () => 'x', emit: (e) => events.push(e) })
  await s.boot()
  await s.call('session.start', { role: 'founder' }, null)
  await s.call('live.start', { rate: 10000 }, 'x')
  await s.call('live.break', { country: 'France', channel: 'Web' }, 'x')
  // The stream slows down for the outage and stops by itself afterwards.
  for (let i = 0; i < 400 && s.liveRunning; i++) s.tick(100)
  assert.equal(s.liveRunning, false)
  const { alerts } = (await s.call('alerts', {}, 'x')) as { alerts: { id: string; title: string }[] }
  const hit = alerts.find((a) => a.title.startsWith('France · Web'))
  assert.ok(hit, alerts.map((a) => a.title).join('; '))
  assert.ok(((await s.call('alert', { id: hit.id }, 'x')) as any).drivers.story.length > 20)
  const live = (await s.call('live.status', {}, 'x')) as { added: number; changed: number }
  assert.ok(live.added > 1500 && live.changed > 10, JSON.stringify(live))
  // Totals kept up to date through all of it still equal a full count.
  const q = (force: string) => s.call('sql', { sql: 'select country, count(*), sum(revenue), sum(refunded) from orders group by country order by country', force }, 'x') as Promise<any>
  assert.deepEqual((await q('monthly_mix')).table.rows, (await q('orders')).table.rows)
})
