/** Prints parsed queries in SQLite's dialect, so the same question can be put to both engines. */
import { DatabaseSync } from 'node:sqlite'
import type { Database } from '../core/engine/db.ts'
import type { Expr, Select } from '../core/sql/ast.ts'

export function mirror(db: Database): DatabaseSync {
  const lite = new DatabaseSync(':memory:')
  for (const t of db.tables.values()) {
    const type = { int: 'INTEGER', float: 'REAL', decimal: 'REAL', text: 'TEXT', date: 'TEXT', bool: 'INTEGER' }
    lite.exec(`CREATE TABLE ${t.name} (${t.columns.map((c) => `"${c.name}" ${type[c.type]}`).join(', ')})`)
    copyRows(db, lite, t.name, 0)
    for (const c of t.columns) if (c.name.endsWith('_id')) lite.exec(`CREATE INDEX ${t.name}_${c.name} ON ${t.name} (${c.name})`)
  }
  lite.exec('ANALYZE')
  return lite
}
export function copyRows(db: Database, lite: DatabaseSync, name: string, from: number): void {
  const t = db.tables.get(name)!
  const ins = lite.prepare(`INSERT INTO ${name} VALUES (${t.columns.map(() => '?').join(',')})`)
  lite.exec('BEGIN')
  for (let i = from; i < t.rows; i++)
    ins.run(...t.columns.map((c) => {
      const raw = c.getRaw(i)
      const v = raw === null ? null : c.external(raw)
      return typeof v === 'boolean' ? Number(v) : v
    }))
  lite.exec('COMMIT')
}

const part: Record<string, string> = { YEAR: '%Y', MONTH: '%m', DAY: '%d', WEEKDAY: '%w' }
export function ex(e: Expr): string {
  switch (e.k) {
    case 'col': return e.table ? `"${e.table}"."${e.name}"` : `"${e.name}"`
    case 'num': return `(${e.v})`
    case 'str': case 'date': return `'${e.v.replaceAll("'", "''")}'`
    case 'null': return 'NULL'
    case 'bool': return e.v ? '1' : '0'
    case 'star': return '*'
    case 'unary': return e.op === '-' ? `(-${ex(e.e)})` : `(NOT ${ex(e.e)})`
    case 'bin': return e.op === '/' ? `(CAST(${ex(e.a)} AS REAL) / ${ex(e.b)})` : `(${ex(e.a)} ${e.op} ${ex(e.b)})`
    case 'in': return `(${ex(e.e)} ${e.not ? 'NOT ' : ''}IN (${e.list.map(ex).join(',')}))`
    case 'between': return `(${ex(e.e)} ${e.not ? 'NOT ' : ''}BETWEEN ${ex(e.lo)} AND ${ex(e.hi)})`
    case 'like': return `(${ex(e.e)} ${e.not ? 'NOT ' : ''}LIKE ${ex(e.p)})`
    case 'isnull': return `(${ex(e.e)} IS ${e.not ? 'NOT ' : ''}NULL)`
    case 'case': return `(CASE ${e.whens.map((w) => `WHEN ${ex(w.when)} THEN ${ex(w.then)}`).join(' ')} ${e.other ? `ELSE ${ex(e.other)}` : ''} END)`
    case 'cast': return `CAST(${ex(e.e)} AS ${{ int: 'INTEGER', float: 'REAL', text: 'TEXT' }[e.to]})`
    case 'fn': {
      if (part[e.name]) return `CAST(strftime('${part[e.name]}', ${ex(e.args[0]!)}) AS INTEGER)`
      if (e.name === 'QUARTER') return `((CAST(strftime('%m', ${ex(e.args[0]!)}) AS INTEGER) + 2) / 3)`
      if (e.name === 'DATE_TRUNC') {
        const u = (e.args[0] as { v: string }).v, d = ex(e.args[1]!)
        if (u === 'day') return d
        if (u === 'week') return `date(${d}, '-' || ((CAST(strftime('%w', ${d}) AS INTEGER) + 6) % 7) || ' days')`
        if (u === 'quarter') return `(strftime('%Y-', ${d}) || printf('%02d', ((CAST(strftime('%m', ${d}) AS INTEGER) - 1) / 3) * 3 + 1) || '-01')`
        return `strftime('${u === 'month' ? '%Y-%m-01' : '%Y-01-01'}', ${d})`
      }
      const s = `${e.name}(${e.distinct ? 'DISTINCT ' : ''}${e.args.map(ex).join(',')})`
      if (!e.over) return s
      const b = (x: NonNullable<typeof e.over.frame>['from']) => (x.kind === 'current' ? 'CURRENT ROW' : `${x.kind === 'unbounded' ? 'UNBOUNDED' : x.n} ${x.dir}`)
      return `${s} OVER (${e.over.partition.length ? `PARTITION BY ${e.over.partition.map(ex).join(',')}` : ''} ${ord(e.over.order)} ${e.over.frame ? `ROWS BETWEEN ${b(e.over.frame.from)} AND ${b(e.over.frame.to)}` : ''})`
    }
  }
}
const ord = (o: { e: Expr; desc: boolean }[]) => (o.length ? `ORDER BY ${o.map((x) => ex(x.e) + (x.desc ? ' DESC' : '')).join(', ')}` : '')
export function lite(q: Select): string {
  return [
    q.with.length ? `WITH ${q.with.map((w) => `"${w.name}" AS (${lite(w.q)})`).join(',')}` : '',
    `SELECT ${q.distinct ? 'DISTINCT ' : ''}${q.items.map((i) => ex(i.e) + (i.alias ? ` AS "${i.alias}"` : '')).join(', ')}`,
    ...q.from.map((f) => `${f.join === 'from' ? 'FROM' : f.join === 'left' ? 'LEFT JOIN' : 'JOIN'} ${f.sub ? `(${lite(f.sub)})` : `"${f.table}"`} AS "${f.alias}"${f.on ? ` ON ${ex(f.on)}` : ''}`),
    q.where ? `WHERE ${ex(q.where)}` : '',
    q.group.length ? `GROUP BY ${q.group.map(ex).join(', ')}` : '',
    q.having ? `HAVING ${ex(q.having)}` : '',
    q.order.length ? `ORDER BY ${q.order.map((o) => `${ex(o.e)}${o.desc ? ' DESC' : ''}`).join(', ')}` : '',
    q.limit !== null ? `LIMIT ${q.limit}` : q.offset ? "LIMIT -1" : "",
    q.offset ? `OFFSET ${q.offset}` : '',
  ].filter(Boolean).join(' ')
}
export function liteRows(l: DatabaseSync, sql: string): unknown[][] {
  const s = l.prepare(sql)
  s.setReturnArrays(true)
  return s.all() as unknown as unknown[][]
}

const cell = (v: unknown): string | number => (v === null || v === undefined ? '∅' : typeof v === 'boolean' ? Number(v) : typeof v === 'bigint' ? Number(v) : (v as string | number))
const near = (a: string | number, b: string | number) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)))
/** Null when equal; otherwise a short description of the first difference. */
export function diff(a: unknown[][], b: unknown[][], ordered: boolean): string | null {
  if (a.length !== b.length) return `${a.length} rows against ${b.length}`
  const norm = (r: unknown[][]) => {
    const x = r.map((q) => q.map(cell))
    if (!ordered) {
      const key = (q: (string | number)[]) => q.map((v) => (typeof v === 'number' ? v.toPrecision(9) : v)).join('|')
      x.sort((p, q) => (key(p) < key(q) ? -1 : 1))
    }
    return x
  }
  const x = norm(a), y = norm(b)
  for (let i = 0; i < x.length; i++) for (let j = 0; j < x[i]!.length; j++) if (!near(x[i]![j]!, y[i]![j]!)) return `row ${i}, column ${j}: ${x[i]![j]} against ${y[i]![j]}`
  return null
}
