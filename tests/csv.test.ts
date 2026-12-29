import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importCsv, parseCsv, tableName } from '../core/data/csv.ts'
import { rng } from '../core/data/rng.ts'
import { messyCsv } from '../core/data/sample-csv.ts'
import { Database } from '../core/engine/db.ts'
import { importModel } from '../core/semantic/model.ts'
import { parseQuestion } from '../core/semantic/parse.ts'
import { compile } from '../core/semantic/compile.ts'

const opts = { dateOrder: 'dmy', dedupe: true, tidy: true } as const
const col = (csv: string, name: string, o: Partial<typeof opts> | { dateOrder: 'mdy' } = {}) => {
  const { table, report } = importCsv(csv, 'x.csv', { ...opts, ...o })
  const c = table.col(name)!
  return { type: c.type, values: Array.from({ length: table.rows }, (_, i) => { const r = c.getRaw(i); return r === null ? null : c.external(r) }), report }
}

test('quoting round-trips for random content', () => {
  const r = rng(3), bits = ['a', '"', ',', ';', '\n', '\r\n', ' ', 'é', '1', '\t']
  for (let k = 0; k < 300; k++) {
    const w = 2 + Math.floor(r() * 4)
    const rows = Array.from({ length: 1 + Math.floor(r() * 6) }, () => Array.from({ length: w }, () => Array.from({ length: Math.floor(r() * 6) }, () => bits[Math.floor(r() * bits.length)]).join('')))
    const text = rows.map((x) => x.map((c) => `"${c.replaceAll('"', '""')}"`).join(',')).join(r() < 0.5 ? '\n' : '\r\n')
    assert.deepEqual(parseCsv(text, ','), rows)
  }
  assert.deepEqual(parseCsv('\ufeffa;b\n1;2\n\n'), [['a', 'b'], ['1', '2']])
})

test('types are read from the values', () => {
  assert.deepEqual(col('n,x\n"1,234.50",a\n12,b', 'n').values, [1234.5, 12])
  assert.deepEqual(col('n;x\n1.234,50;a\n€ 12,25;b', 'n').values, [1234.5, 12.25])
  assert.equal(col('zip,x\n01234,a\n04109,b', 'zip').type, 'text')
  assert.deepEqual(col('d,x\n31/01/2026,a\n02/03/2026,b', 'd').values, ['2026-01-31', '2026-03-02'])
  assert.deepEqual(col('d,x\n01/31/2026,a\n02/03/2026,b', 'd').values, ['2026-01-31', '2026-02-03'])
  const either = 'd,x\n01/02/2026,a\n02/03/2026,b'
  assert.equal(col(either, 'd').report.askDates, true)
  assert.deepEqual(col(either, 'd', { dateOrder: 'mdy' }).values, ['2026-01-02', '2026-02-03'])
  assert.deepEqual(col('ok,x\nyes,1\nno,2\n,3', 'ok').values, [true, false, null])
  assert.throws(() => importCsv('a,b', 'x.csv', opts), /at least one row/)
  assert.equal(tableName('2024 Sales (final).csv'), 'file_2024_sales_final')
})

test('the messy sample is reported honestly and can be asked about', () => {
  const { table, report } = importCsv(messyCsv(), 'Support tickets.csv', opts)
  assert.deepEqual(Object.fromEntries(report.columns.map((c) => [c.name, c.type])), { ticket_id: 'text', opened: 'date', city: 'text', plan: 'text', minutes_to_reply: 'int', value: 'decimal', solved: 'bool' })
  assert.deepEqual([...new Set(report.issues.map((i) => i.kind))].sort(), ['duplicates', 'missing', 'outliers', 'spelling', 'unreadable'])
  assert.equal(report.rows - report.kept, 24)
  assert.equal(table.col('city')!.dict!.values.length, 6)
  const db = new Database()
  db.add(table)
  const m = importModel(db, table.name, 'Support tickets')
  for (const q of ['average minutes to reply by plan', 'value by month', 'rows by city', 'top 3 cities by value', 'total value in Porto']) {
    const p = parseQuestion(q, m)
    assert.ok(p.ok, q)
    assert.ok(db.run(compile(p.ask, m).q).rows.length > 0, q)
  }
})
