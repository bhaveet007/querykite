import { showExpr, SqlError, splitAnd, type BinOp, type Expr, type OrderItem, type Over, type Select } from '../sql/ast.ts'
import type { ColType } from './column.ts'
import { parseIso, UNITS, type Unit } from './dates.ts'
import { columnsOf, isNumeric, type BExpr } from './expr.ts'
import type { Table } from './table.ts'

export interface Source {
  idx: number
  alias: string
  table: Table
  base: boolean
  join: 'from' | 'inner' | 'left'
  /** Tests on this table alone, applied while scanning it. */
  filter: BExpr[]
  /** Which of `filter` came from the access rule, for display. */
  guard: BExpr | null
  denied: ReadonlySet<string>
}
export interface JoinKey {
  a: BExpr
  b: BExpr
}
export type AggFn = 'count*' | 'count' | 'sum' | 'sum0' | 'avg' | 'min' | 'max' | 'distinct' | 'ratio'
export interface Agg {
  fn: AggFn
  arg: BExpr | null
  arg2?: BExpr
  key: string
  type: ColType
}
export interface Win {
  fn: string
  arg: BExpr | null
  offset: number
  fallback: BExpr | null
  partition: BExpr[]
  order: { e: BExpr; desc: boolean }[]
  frame: Over['frame']
  key: string
  type: ColType
}
export interface Logical {
  sources: Source[]
  /** Equality conditions between tables. Each side belongs to a single table. */
  joins: JoinKey[]
  /** Tests that need several tables, applied after the joins. */
  post: BExpr[]
  grouped: boolean
  keys: { e: BExpr; key: string }[]
  aggs: Agg[]
  wins: Win[]
  having: BExpr | null
  items: { e: BExpr; name: string }[]
  order: { e: BExpr; desc: boolean }[]
  distinct: boolean
  limit: number | null
  offset: number
}

const AGG = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])
const WIN = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'FIRST_VALUE'])
const DATE_PARTS = new Set(['YEAR', 'QUARTER', 'MONTH', 'DAY', 'WEEKDAY'])

const isAgg = (e: Expr) => e.k === 'fn' && AGG.has(e.name) && !e.over
function has(e: Expr | null, f: (e: Expr) => boolean): boolean {
  if (!e) return false
  if (f(e)) return true
  switch (e.k) {
    case 'unary':
    case 'cast':
    case 'isnull':
      return has(e.e, f)
    case 'bin':
      return has(e.a, f) || has(e.b, f)
    case 'in':
      return has(e.e, f) || e.list.some((x) => has(x, f))
    case 'between':
      return has(e.e, f) || has(e.lo, f) || has(e.hi, f)
    case 'like':
      return has(e.e, f) || has(e.p, f)
    case 'case':
      return e.whens.some((w) => has(w.when, f) || has(w.then, f)) || has(e.other, f)
    case 'fn':
      return e.args.some((x) => has(x, f)) || (!!e.over && (e.over.partition.some((x) => has(x, f)) || e.over.order.some((o) => has(o.e, f))))
    default:
      return false
  }
}

type Hook = (e: Expr) => BExpr | null

/** Resolves names and checks types. `resolve` gives the table and access rule behind each name. */
export function bind(q: Select, sources: Source[]): Logical {
  const byAlias = new Map<string, Source>()
  for (const s of sources) {
    if (byAlias.has(s.alias)) throw new SqlError(`Two tables are both called ${s.alias}. Give one of them another name.`)
    byAlias.set(s.alias, s)
  }

  const findCol = (e: Extract<Expr, { k: 'col' }>, quiet = false): BExpr | null => {
    const look = e.table ? [byAlias.get(e.table)] : sources
    if (e.table && !look[0]) throw new SqlError(`There is no table called ${e.table} in this query.`, e.at ?? null)
    const hits = look.filter((s) => s!.table.col(e.name)) as Source[]
    if (hits.length > 1) throw new SqlError(`${e.name} is in more than one table (${hits.map((h) => h.alias).join(', ')}). Say which, like ${hits[0]!.alias}.${e.name}.`, e.at ?? null)
    const s = hits[0]
    if (!s) {
      if (quiet) return null
      const all = look.flatMap((x) => x!.table.columns.map((c) => c.name)).filter((c) => !look.some((x) => x!.denied.has(c)))
      const near = nearest(e.name, all)
      throw new SqlError(`There is no column called ${e.name}.${near ? ` Did you mean ${near}?` : ''}`, e.at ?? null)
    }
    if (s.denied.has(e.name)) throw new SqlError(`Your role can’t see ${e.name}.`, e.at ?? null)
    return { k: 'col', key: `${s.idx}.${e.name}`, src: s.idx, name: e.name, type: s.table.col(e.name)!.type }
  }

  const go = (e: Expr, hook: Hook | null): BExpr => {
    const hit = hook?.(e)
    if (hit) return hit
    const sub = (x: Expr) => go(x, hook)
    switch (e.k) {
      case 'col':
        return findCol(e)!
      case 'num':
        return { k: 'lit', v: e.v, type: Number.isInteger(e.v) ? 'int' : 'float' }
      case 'str':
        return { k: 'lit', v: e.v, type: 'text' }
      case 'date': {
        const d = parseIso(e.v)
        if (d === null) throw new SqlError(`“${e.v}” is not a date. Use YYYY-MM-DD.`)
        return { k: 'lit', v: d, type: 'date' }
      }
      case 'null':
        return { k: 'lit', v: null, type: 'int' }
      case 'bool':
        return { k: 'lit', v: e.v ? 1 : 0, type: 'bool' }
      case 'star':
        throw new SqlError('* only works on its own or in COUNT(*).')
      case 'unary': {
        const a = sub(e.e)
        if (e.op === 'NOT') return { k: 'not', e: truth(a), type: 'bool' }
        needNum(a, '-')
        return { k: 'arith', op: '-', a: { k: 'lit', v: 0, type: 'int' }, b: a, type: a.type === 'bool' ? 'int' : a.type }
      }
      case 'bin':
        return binary(e.op, sub(e.a), sub(e.b))
      case 'in': {
        const a = sub(e.e)
        const list = e.list.map((x) => {
          const b = coerce(sub(x), a)
          if (b.k !== 'lit') throw new SqlError('IN needs a list of plain values.')
          if (b.v !== null) sameKind(a, b, 'IN')
          return b.v
        })
        const r: BExpr = { k: 'in', e: a, list, type: 'bool' }
        return e.not ? { k: 'not', e: r, type: 'bool' } : r
      }
      case 'between': {
        const a = sub(e.e)
        const r: BExpr = { k: 'and', a: binary('>=', a, sub(e.lo)), b: binary('<=', a, sub(e.hi)), type: 'bool' }
        return e.not ? { k: 'not', e: r, type: 'bool' } : r
      }
      case 'like': {
        if (e.p.k !== 'str') throw new SqlError('LIKE needs a text pattern, such as ‘%lamp%’.')
        const r: BExpr = { k: 'like', e: sub(e.e), p: e.p.v, type: 'bool' }
        return e.not ? { k: 'not', e: r, type: 'bool' } : r
      }
      case 'isnull':
        return { k: 'isnull', e: sub(e.e), not: e.not, type: 'bool' }
      case 'case': {
        const whens = e.whens.map((w) => ({ when: truth(sub(w.when)), then: sub(w.then) }))
        const other = e.other ? sub(e.other) : null
        return { k: 'case', whens, other, type: common([...whens.map((w) => w.then), ...(other ? [other] : [])], 'CASE') }
      }
      case 'cast': {
        const a = sub(e.e)
        if (a.type === 'date' && e.to !== 'text') throw new SqlError('A date can only be cast to TEXT.')
        return { k: 'call', fn: e.to.toUpperCase(), args: [a], type: e.to }
      }
      case 'fn':
        return func(e, sub)
    }
  }

  const func = (e: Extract<Expr, { k: 'fn' }>, sub: (e: Expr) => BExpr): BExpr => {
    const at = e.at ?? null
    if (AGG.has(e.name) || WIN.has(e.name)) throw new SqlError(e.over || WIN.has(e.name) ? `${e.name} with OVER can’t be used here.` : `${e.name} can’t be used here. Totals belong in SELECT, HAVING or ORDER BY.`, at)
    if (e.distinct || e.over) throw new SqlError(`${e.name} is not a total.`, at)
    const want = (lo: number, hi = lo) => {
      if (e.args.length < lo || e.args.length > hi) throw new SqlError(`${e.name} takes ${lo === hi ? lo : `${lo} to ${hi}`} value${hi === 1 ? '' : 's'}.`, at)
    }
    if (e.name === 'DATE_TRUNC') {
      want(2)
      const u = e.args[0]!
      if (u.k !== 'str' || !UNITS.includes(u.v.toLowerCase() as Unit)) throw new SqlError(`DATE_TRUNC needs one of ${UNITS.join(', ')}.`, at)
      const a = coerce(sub(e.args[1]!), 'date')
      if (a.type !== 'date') throw new SqlError('DATE_TRUNC needs a date.', at)
      return { k: 'call', fn: 'DATE_TRUNC', args: [a], unit: u.v.toLowerCase() as Unit, type: 'date' }
    }
    const args = e.args.map(sub)
    if (DATE_PARTS.has(e.name)) {
      want(1)
      const a = coerce(args[0]!, 'date')
      if (a.type !== 'date') throw new SqlError(`${e.name} needs a date.`, at)
      return { k: 'call', fn: e.name, args: [a], type: 'int' }
    }
    switch (e.name) {
      case 'ABS':
      case 'FLOOR':
      case 'CEIL':
        want(1)
        needNum(args[0]!, e.name)
        return { k: 'call', fn: e.name, args, type: e.name === 'ABS' && args[0]!.type === 'int' ? 'int' : 'float' }
      case 'ROUND':
        want(1, 2)
        needNum(args[0]!, e.name)
        if (args[1] && (args[1].k !== 'lit' || typeof args[1].v !== 'number' || args[1].v < 0 || args[1].v > 10)) throw new SqlError('ROUND takes 0 to 10 decimal places.', at)
        return { k: 'call', fn: 'ROUND', args, type: 'float' }
      case 'LOWER':
      case 'UPPER':
      case 'LENGTH':
        want(1)
        if (args[0]!.type !== 'text') throw new SqlError(`${e.name} needs text.`, at)
        return { k: 'call', fn: e.name, args, type: e.name === 'LENGTH' ? 'int' : 'text' }
      case 'COALESCE':
        want(2, 8)
        return { k: 'call', fn: 'COALESCE', args, type: common(args, 'COALESCE') }
      case 'NULLIF':
        want(2)
        args[1] = coerce(args[1]!, args[0]!)
        sameKind(args[0]!, args[1], 'NULLIF')
        return { k: 'call', fn: 'NULLIF', args, type: args[0]!.type }
      default:
        throw new SqlError(`There is no function called ${e.name}.`, at)
    }
  }

  const base = (e: Expr) => go(e, null)

  // SELECT * and default names
  const items = q.items.flatMap((it) => {
    if (it.e.k !== 'star') return [it]
    return sources.flatMap((s) => s.table.columns.filter((c) => !s.denied.has(c.name)).map((c) => ({ e: { k: 'col', table: s.alias, name: c.name } as Expr, alias: null })))
  })
  const taken = new Set<string>()
  const names = items.map((it) => {
    let n = it.alias ?? (it.e.k === 'col' ? it.e.name : showExpr(it.e).toLowerCase())
    for (let i = 2; taken.has(n); i++) n = `${n.replace(/_\d+$/, '')}_${i}`
    taken.add(n)
    return n
  })
  const aliased = (e: Expr): Expr | null => {
    if (e.k === 'num' && Number.isInteger(e.v)) {
      const it = items[e.v - 1]
      if (!it) throw new SqlError(`There is no column number ${e.v} in SELECT.`)
      return it.e
    }
    if (e.k !== 'col' || e.table) return null
    const i = items.findIndex((it) => (it.alias ?? (it.e.k === 'col' ? it.e.name : null)) === e.name)
    return i < 0 ? null : items[i]!.e
  }

  // Conditions: sort each one to where it can be tested earliest.
  const nullable = new Set(sources.filter((s) => s.join === 'left').map((s) => s.idx))
  const joins: JoinKey[] = [], post: BExpr[] = []
  const srcs = (e: BExpr) => [...new Set(columnsOf(e).map((c) => c.src))]
  const place = (c: BExpr, on: Source | null) => {
    const used = srcs(c)
    const left = on?.join === 'left'
    if (used.length === 1) {
      const s = sources[used[0]!]!
      if (left ? s === on : !nullable.has(s.idx)) {
        s.filter.push(c)
        return
      }
    }
    if (on && used.length === 2 && c.k === 'cmp' && c.op === '=') {
      const a = srcs(c.a), b = srcs(c.b)
      if (a.length === 1 && b.length === 1 && a[0] !== b[0] && Math.max(a[0]!, b[0]!) === on.idx) {
        joins.push(a[0] === on.idx ? { a: c.b, b: c.a } : { a: c.a, b: c.b })
        return
      }
    }
    if (left) throw new SqlError('LEFT JOIN … ON can only match columns with = and test the joined table.')
    post.push(c)
  }
  for (const s of sources) {
    const f = q.from[s.idx]!
    if (!f.on) continue
    for (const c of splitAnd(f.on)) place(truth(base(c)), s)
    if (!joins.some((j) => srcs(j.b)[0] === s.idx)) throw new SqlError(`The join with ${s.alias} needs a condition like a.id = b.id.`, f.at ?? null)
  }
  if (q.where) {
    if (has(q.where, isAgg)) throw new SqlError('WHERE can’t test totals. Use HAVING.')
    for (const c of splitAnd(q.where)) for (const b of flattenAnd(truth(base(c)))) place(b, null)
  }

  const grouped = q.group.length > 0 || has(q.having, isAgg) || items.some((i) => has(i.e, isAgg)) || q.order.some((o) => has(aliased(o.e) ?? o.e, isAgg))
  if (q.having && !grouped) throw new SqlError('HAVING needs GROUP BY.')
  const aggs: Agg[] = [], wins: Win[] = []
  const keys = q.group.map((g, i) => {
    const e = g.k === 'num' ? aliased(g)! : g.k === 'col' && !g.table && !findCol(g, true) ? (aliased(g) ?? g) : g
    if (has(e, isAgg)) throw new SqlError('GROUP BY can’t contain totals.')
    return { e: base(e), key: `k${i}` }
  })
  const keyText = keys.map((k) => JSON.stringify(k.e))

  const addAgg = (e: Extract<Expr, { k: 'fn' }>): BExpr => {
    if (e.args.length !== 1) throw new SqlError(`${e.name} takes one value.`, e.at ?? null)
    let fn: AggFn, arg: BExpr | null = null, type: ColType
    if (e.args[0]!.k === 'star') {
      if (e.name !== 'COUNT') throw new SqlError(`${e.name}(*) is not possible.`, e.at ?? null)
      fn = 'count*'
      type = 'int'
    } else {
      if (has(e.args[0]!, isAgg)) throw new SqlError('A total can’t contain another total.', e.at ?? null)
      arg = base(e.args[0]!)
      if (e.name === 'COUNT') {
        fn = e.distinct ? 'distinct' : 'count'
        type = 'int'
      } else {
        if (e.distinct && (e.name === 'SUM' || e.name === 'AVG')) throw new SqlError('DISTINCT only works inside COUNT.', e.at ?? null)
        fn = e.name.toLowerCase() as AggFn
        if (fn === 'sum' || fn === 'avg') needNum(arg, e.name)
        type = fn === 'avg' ? 'float' : arg.type === 'bool' ? 'int' : arg.type
      }
    }
    const text = fn + JSON.stringify(arg)
    let a = aggs.find((x) => x.fn + JSON.stringify(x.arg) === text)
    if (!a) aggs.push((a = { fn, arg, key: `a${aggs.length}`, type }))
    return { k: 'col', key: a.key, src: -1, name: a.key, type: a.type }
  }

  const addWin = (e: Extract<Expr, { k: 'fn' }>, inner: (e: Expr) => BExpr): BExpr => {
    const o = e.over!
    if (has({ ...e, over: null, name: '_' }, (x) => x.k === 'fn' && !!x.over)) throw new SqlError('OVER can’t be nested.', e.at ?? null)
    if (e.distinct) throw new SqlError('DISTINCT can’t be combined with OVER.', e.at ?? null)
    if (!AGG.has(e.name) && !WIN.has(e.name)) throw new SqlError(`${e.name} can’t be used with OVER.`, e.at ?? null)
    const star = e.args[0]?.k === 'star'
    const arg = e.args[0] && !star ? inner(e.args[0]) : null
    if (!arg && !['COUNT', 'ROW_NUMBER', 'RANK', 'DENSE_RANK'].includes(e.name)) throw new SqlError(`${e.name} needs a value.`, e.at ?? null)
    if (arg && (e.name === 'SUM' || e.name === 'AVG')) needNum(arg, e.name)
    let offset = 1
    if (e.args[1]) {
      const n = e.args[1]
      if (n.k !== 'num' || !Number.isInteger(n.v) || n.v < 0) throw new SqlError(`${e.name} needs a whole number of rows.`, e.at ?? null)
      offset = n.v
    }
    if (!o.order.length && ['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD'].includes(e.name)) throw new SqlError(`${e.name} needs ORDER BY inside OVER.`, e.at ?? null)
    const type: ColType = ['COUNT', 'ROW_NUMBER', 'RANK', 'DENSE_RANK'].includes(e.name) ? 'int' : e.name === 'AVG' ? 'float' : arg!.type === 'bool' ? 'int' : arg!.type
    const w: Win = {
      fn: e.name, arg, offset, fallback: e.args[2] ? inner(e.args[2]) : null,
      partition: o.partition.map(inner), order: o.order.map((x) => ({ e: inner(x.e), desc: x.desc })),
      frame: o.frame, key: `w${wins.length}`, type,
    }
    wins.push(w)
    return { k: 'col', key: w.key, src: -1, name: w.key, type }
  }

  const post1 = (e: Expr, windows: boolean): BExpr => {
    const hook: Hook = (x) => {
      if (x.k === 'fn' && x.over) {
        if (!windows) throw new SqlError('OVER can’t be used in HAVING.', x.at ?? null)
        return addWin(x, (y) => post1(y, false))
      }
      if (!grouped) return null
      if (isAgg(x)) return addAgg(x as Extract<Expr, { k: 'fn' }>)
      if (has(x, (y) => isAgg(y) || (y.k === 'fn' && !!y.over)) || !has(x, (y) => y.k === 'col')) return null
      if (x.k === 'col' && !x.table && !findCol(x, true)) {
        const al = aliased(x)
        if (al) return post1(al, windows)
      }
      const b = base(x)
      const i = keyText.indexOf(JSON.stringify(b))
      if (i >= 0) return { k: 'col', key: keys[i]!.key, src: -1, name: keys[i]!.key, type: b.type }
      if (x.k === 'col') throw new SqlError(`${x.name} must be in GROUP BY or inside a total such as SUM(${x.name}).`, x.at ?? null)
      return null
    }
    return go(e, hook)
  }

  const outItems = items.map((it, i) => ({ e: post1(it.e, true), name: names[i]! }))
  const having = q.having ? truth(post1(q.having, false)) : null
  const order = q.order.map((o: OrderItem) => {
    const al = aliased(o.e)
    const i = al ? items.findIndex((it) => it.e === al) : -1
    return { e: i >= 0 ? outItems[i]!.e : post1(al ?? o.e, true), desc: o.desc }
  })
  if (q.distinct) {
    const shown = new Set(outItems.map((i) => JSON.stringify(i.e)))
    if (order.some((o) => !shown.has(JSON.stringify(o.e)))) throw new SqlError('With SELECT DISTINCT, ORDER BY can only use columns that are shown.')
  }
  return { sources, joins, post, grouped, keys, aggs, wins, having, items: outItems, order, distinct: q.distinct, limit: q.limit, offset: q.offset }
}

function flattenAnd(e: BExpr): BExpr[] {
  return e.k === 'and' ? [...flattenAnd(e.a), ...flattenAnd(e.b)] : [e]
}

const KIND: Record<ColType, string> = { int: 'a number', float: 'a number', decimal: 'a number', bool: 'a yes/no value', text: 'text', date: 'a date' }

function needNum(e: BExpr, what: string): void {
  if (!isNumeric(e.type) && !(e.k === 'lit' && e.v === null)) throw new SqlError(`${what} needs a number, but got ${KIND[e.type]}.`)
}
function sameKind(a: BExpr, b: BExpr, what: string): void {
  if ((a.k === 'lit' && a.v === null) || (b.k === 'lit' && b.v === null)) return
  if ((isNumeric(a.type) && isNumeric(b.type)) || a.type === b.type) return
  throw new SqlError(`${what} can’t compare ${KIND[a.type]} with ${KIND[b.type]}.`)
}
function truth(e: BExpr): BExpr {
  if (e.type === 'bool' || (e.k === 'lit' && e.v === null)) return e
  if (isNumeric(e.type)) return { k: 'cmp', op: '<>', a: e, b: { k: 'lit', v: 0, type: 'int' }, type: 'bool' }
  throw new SqlError(`Expected a condition, but got ${KIND[e.type]}.`)
}

/** Text written next to a date is read as a date; NULL takes the type of its neighbour. */
function coerce(e: BExpr, to: BExpr | ColType): BExpr {
  const type = typeof to === 'string' ? to : to.type
  if (e.k !== 'lit') return e
  if (e.v === null) return { ...e, type }
  if (type === 'date' && typeof e.v === 'string') {
    const d = parseIso(e.v)
    if (d === null) throw new SqlError(`“${e.v}” is not a date. Use YYYY-MM-DD.`)
    return { k: 'lit', v: d, type: 'date' }
  }
  return e
}

function common(es: BExpr[], what: string): ColType {
  const types = [...new Set(es.filter((e) => !(e.k === 'lit' && e.v === null)).map((e) => e.type))]
  if (types.length <= 1) return types[0] ?? 'int'
  if (types.every(isNumeric)) return types.includes('float') ? 'float' : types.includes('decimal') ? 'decimal' : 'int'
  throw new SqlError(`${what} mixes ${types.map((t) => KIND[t]).join(' and ')}.`)
}

function binary(op: BinOp, a0: BExpr, b0: BExpr): BExpr {
  if (op === 'AND' || op === 'OR') return { k: op === 'AND' ? 'and' : 'or', a: truth(a0), b: truth(b0), type: 'bool' }
  if (op === '||') return { k: 'call', fn: 'CONCAT', args: [a0, b0], type: 'text' }
  const a = coerce(a0, b0), b = coerce(b0, a0)
  if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
    if (a.type === 'date' || b.type === 'date') {
      if (op === '-' && a.type === 'date' && b.type === 'date') return { k: 'arith', op, a, b, type: 'int' }
      if ((op === '+' || op === '-') && a.type === 'date' && b.type === 'int') return { k: 'arith', op, a, b, type: 'date' }
      throw new SqlError('Dates can only have whole days added or taken away.')
    }
    needNum(a, op)
    needNum(b, op)
    const dec = a.type === 'decimal' || b.type === 'decimal'
    const flt = a.type === 'float' || b.type === 'float'
    const type: ColType = op === '/' ? 'float' : op === '%' ? (dec || flt ? 'float' : 'int') : flt || (op === '*' && a.type === 'decimal' && b.type === 'decimal') ? 'float' : dec ? 'decimal' : 'int'
    return { k: 'arith', op, a, b, type }
  }
  sameKind(a, b, op)
  // Keep literals on the right, where the fast paths look for them.
  if (a.k === 'lit' && b.k !== 'lit') {
    const flip: Record<string, '<' | '<=' | '>' | '>=' | '=' | '<>'> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=', '<>': '<>' }
    return { k: 'cmp', op: flip[op]!, a: b, b: a, type: 'bool' }
  }
  return { k: 'cmp', op, a, b, type: 'bool' }
}

export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev2: number[] = [], prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1)
      cur.push(v)
    }
    prev2 = prev
    prev = cur
  }
  return prev[b.length]!
}
export function nearest(word: string, from: readonly string[]): string | null {
  let best: string | null = null, score = Math.max(1, Math.floor(word.length / 3)) + 1
  for (const f of from) {
    const d = editDistance(word, f)
    if (d < score) {
      score = d
      best = f
    }
  }
  return best
}
