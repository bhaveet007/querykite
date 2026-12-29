export type Expr =
  | { k: 'col'; table: string | null; name: string; at?: number }
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'date'; v: string }
  | { k: 'null' }
  | { k: 'bool'; v: boolean }
  | { k: 'star' }
  | { k: 'unary'; op: '-' | 'NOT'; e: Expr }
  | { k: 'bin'; op: BinOp; a: Expr; b: Expr }
  | { k: 'in'; e: Expr; list: Expr[]; not: boolean }
  | { k: 'between'; e: Expr; lo: Expr; hi: Expr; not: boolean }
  | { k: 'like'; e: Expr; p: Expr; not: boolean }
  | { k: 'isnull'; e: Expr; not: boolean }
  | { k: 'case'; whens: { when: Expr; then: Expr }[]; other: Expr | null }
  | { k: 'cast'; e: Expr; to: 'int' | 'float' | 'text' }
  | { k: 'fn'; name: string; args: Expr[]; distinct?: boolean; over?: Over | null; at?: number }

export type BinOp = '+' | '-' | '*' | '/' | '%' | '=' | '<>' | '<' | '<=' | '>' | '>=' | 'AND' | 'OR' | '||'

export interface Bound {
  kind: 'unbounded' | 'offset' | 'current'
  n?: number
  dir?: 'preceding' | 'following'
}
export interface Over {
  partition: Expr[]
  order: OrderItem[]
  frame: { from: Bound; to: Bound } | null
}
export interface OrderItem {
  e: Expr
  desc: boolean
}
export interface SelectItem {
  e: Expr
  alias: string | null
}
export interface FromItem {
  table: string | null
  sub: Select | null
  alias: string
  join: 'from' | 'inner' | 'left'
  on: Expr | null
  at?: number
}
export interface Select {
  with: { name: string; q: Select }[]
  distinct: boolean
  items: SelectItem[]
  from: FromItem[]
  where: Expr | null
  group: Expr[]
  having: Expr | null
  order: OrderItem[]
  limit: number | null
  offset: number
}

export class SqlError extends Error {
  readonly at: number | null
  constructor(message: string, at: number | null = null) {
    super(message)
    this.name = 'SqlError'
    this.at = at
  }
}

const quote = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) && !RESERVED.has(s.toUpperCase()) ? s : `"${s.replaceAll('"', '""')}"`)
const text = (s: string) => `'${s.replaceAll("'", "''")}'`

export const RESERVED = new Set(
  'SELECT DISTINCT FROM WHERE GROUP BY HAVING ORDER LIMIT OFFSET AS AND OR NOT IN BETWEEN LIKE IS NULL CASE WHEN THEN ELSE END CAST JOIN INNER LEFT OUTER ON WITH OVER PARTITION ROWS UNBOUNDED PRECEDING FOLLOWING CURRENT ROW ASC DESC TRUE FALSE DATE EXPLAIN UNION RIGHT FULL CROSS'.split(' '),
)

export const ident = quote

const PREC: Record<string, number> = { OR: 1, AND: 2, '=': 4, '<>': 4, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '||': 5, '*': 6, '/': 6, '%': 6 }

/** Prints an expression in canonical form: the same meaning always gives the same text. */
export function showExpr(e: Expr, parent = 0): string {
  const wrap = (p: number, s: string) => (p < parent ? `(${s})` : s)
  switch (e.k) {
    case 'col':
      return e.table ? `${quote(e.table)}.${quote(e.name)}` : quote(e.name)
    case 'num':
      return e.v < 0 ? `(${e.v})` : String(e.v)
    case 'str':
      return text(e.v)
    case 'date':
      return `DATE ${text(e.v)}`
    case 'null':
      return 'NULL'
    case 'bool':
      return e.v ? 'TRUE' : 'FALSE'
    case 'star':
      return '*'
    case 'unary':
      return e.op === '-' ? wrap(7, `-${showExpr(e.e, 8)}`) : wrap(3, `NOT ${showExpr(e.e, 4)}`)
    case 'bin': {
      const p = PREC[e.op]!
      return wrap(p, `${showExpr(e.a, p === 4 ? 5 : p)} ${e.op} ${showExpr(e.b, p + 1)}`)
    }
    case 'in':
      return wrap(4, `${showExpr(e.e, 5)}${e.not ? ' NOT' : ''} IN (${e.list.map((x) => showExpr(x)).join(', ')})`)
    case 'between':
      return wrap(4, `${showExpr(e.e, 5)}${e.not ? ' NOT' : ''} BETWEEN ${showExpr(e.lo, 5)} AND ${showExpr(e.hi, 5)}`)
    case 'like':
      return wrap(4, `${showExpr(e.e, 5)}${e.not ? ' NOT' : ''} LIKE ${showExpr(e.p, 5)}`)
    case 'isnull':
      return wrap(4, `${showExpr(e.e, 5)} IS${e.not ? ' NOT' : ''} NULL`)
    case 'case':
      return `CASE ${e.whens.map((w) => `WHEN ${showExpr(w.when)} THEN ${showExpr(w.then)}`).join(' ')}${e.other ? ` ELSE ${showExpr(e.other)}` : ''} END`
    case 'cast':
      return `CAST(${showExpr(e.e)} AS ${e.to.toUpperCase()})`
    case 'fn': {
      const s = `${e.name}(${e.distinct ? 'DISTINCT ' : ''}${e.args.map((x) => showExpr(x)).join(', ')})`
      if (!e.over) return s
      const b = (x: Bound) => (x.kind === 'current' ? 'CURRENT ROW' : `${x.kind === 'unbounded' ? 'UNBOUNDED' : x.n} ${x.dir!.toUpperCase()}`)
      const parts = [
        e.over.partition.length ? `PARTITION BY ${e.over.partition.map((x) => showExpr(x)).join(', ')}` : '',
        e.over.order.length ? `ORDER BY ${e.over.order.map(showOrder).join(', ')}` : '',
        e.over.frame ? `ROWS BETWEEN ${b(e.over.frame.from)} AND ${b(e.over.frame.to)}` : '',
      ].filter(Boolean)
      return `${s} OVER (${parts.join(' ')})`
    }
  }
}
const showOrder = (o: OrderItem) => `${showExpr(o.e)}${o.desc ? ' DESC' : ''}`

export function showSelect(q: Select, pad = ''): string {
  const nl = `\n${pad}`
  const inner = `${pad}  `
  const list = (xs: string[]) => (xs.join(', ').length <= 64 && !xs.some((x) => x.includes('\n')) ? ` ${xs.join(', ')}` : `${nl}  ${xs.join(`,${nl}  `)}`)
  let s = ''
  if (q.with.length) s += `WITH ${q.with.map((w) => `${quote(w.name)} AS (\n${inner}${showSelect(w.q, inner)}${nl})`).join(', ')}${nl}`
  s += `SELECT${q.distinct ? ' DISTINCT' : ''}${list(q.items.map((i) => showExpr(i.e) + (i.alias ? ` AS ${quote(i.alias)}` : '')))}`
  for (const f of q.from) {
    const src = f.sub ? `(\n${inner}${showSelect(f.sub, inner)}${nl})` : quote(f.table!)
    const al = f.sub || f.alias !== f.table ? ` AS ${quote(f.alias)}` : ''
    s += f.join === 'from' ? `${nl}FROM ${src}${al}` : `${nl}${f.join === 'left' ? 'LEFT JOIN' : 'JOIN'} ${src}${al} ON ${showExpr(f.on!)}`
  }
  if (q.where) s += `${nl}WHERE ${splitAnd(q.where).map((c) => showExpr(c, 2)).join(`${nl}  AND `)}`
  if (q.group.length) s += `${nl}GROUP BY ${q.group.map((g) => showExpr(g)).join(', ')}`
  if (q.having) s += `${nl}HAVING ${showExpr(q.having)}`
  if (q.order.length) s += `${nl}ORDER BY ${q.order.map(showOrder).join(', ')}`
  if (q.limit !== null) s += `${nl}LIMIT ${q.limit}`
  if (q.offset) s += ` OFFSET ${q.offset}`
  return s
}

export function splitAnd(e: Expr | null): Expr[] {
  if (!e) return []
  return e.k === 'bin' && e.op === 'AND' ? [...splitAnd(e.a), ...splitAnd(e.b)] : [e]
}
