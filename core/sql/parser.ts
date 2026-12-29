import { RESERVED, SqlError, type BinOp, type Bound, type Expr, type FromItem, type OrderItem, type Over, type Select, type SelectItem } from './ast.ts'

interface Tok {
  t: 'id' | 'qid' | 'num' | 'str' | 'op' | 'end'
  v: string
  up: string
  at: number
}

export function lex(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  const push = (t: Tok['t'], v: string, at: number) => out.push({ t, v, up: t === 'id' ? v.toUpperCase() : v, at })
  while (i < src.length) {
    const c = src[i]!
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '-' && src[i + 1] === '-') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2)
      if (e < 0) throw new SqlError('This comment is never closed.', i)
      i = e + 2
      continue
    }
    const at = i
    if (/[A-Za-z_]/.test(c)) {
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i]!)) i++
      push('id', src.slice(at, i), at)
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))!
      i += m[0].length
      push('num', m[0], at)
    } else if (c === "'" || c === '"') {
      let s = ''
      i++
      for (;;) {
        if (i >= src.length) throw new SqlError(c === "'" ? 'This text is missing its closing quote.' : 'This name is missing its closing quote.', at)
        if (src[i] === c) {
          if (src[i + 1] !== c) break
          i++
        }
        s += src[i++]
      }
      i++
      push(c === "'" ? 'str' : 'qid', s, at)
    } else {
      const two = src.slice(i, i + 2)
      const op = ['<=', '>=', '<>', '!=', '||'].includes(two) ? two : '+-*/%=<>(),.;'.includes(c) ? c : null
      if (!op) throw new SqlError(`Unexpected character “${c}”.`, at)
      i += op.length
      push('op', op === '!=' ? '<>' : op, at)
    }
  }
  push('end', '', src.length)
  return out
}

export function parseSql(src: string): { q: Select; explain: boolean } {
  if (src.length > 20000) throw new SqlError('That query is too long (20,000 characters at most).')
  const p = new Parser(lex(src))
  return p.statement()
}

class Parser {
  private i = 0
  private depth = 0
  private readonly toks: Tok[]
  constructor(toks: Tok[]) {
    this.toks = toks
  }
  private get tok(): Tok {
    return this.toks[this.i]!
  }
  private is(...words: string[]): boolean {
    return words.every((w, n) => {
      const t = this.toks[this.i + n]
      return !!t && t.t === 'id' && t.up === w
    })
  }
  private eat(...words: string[]): boolean {
    if (!this.is(...words)) return false
    this.i += words.length
    return true
  }
  private op(v: string): boolean {
    if (this.tok.t !== 'op' || this.tok.v !== v) return false
    this.i++
    return true
  }
  private fail(want: string): never {
    const t = this.tok
    throw new SqlError(t.t === 'end' ? `The query ends too early: expected ${want}.` : `Expected ${want}, found “${t.v}”.`, t.at)
  }
  private need(word: string): void {
    if (!this.eat(word)) this.fail(word)
  }
  private needOp(v: string): void {
    if (!this.op(v)) this.fail(`“${v}”`)
  }
  private name(what: string): string {
    const t = this.tok
    if (t.t === 'qid') {
      this.i++
      return t.v
    }
    if (t.t === 'id' && (!RESERVED.has(t.up) || (t.up === 'DATE' && this.toks[this.i + 1]?.t !== 'str'))) {
      this.i++
      return t.v.toLowerCase()
    }
    return this.fail(what)
  }

  statement(): { q: Select; explain: boolean } {
    const explain = this.eat('EXPLAIN')
    if (!this.is('SELECT') && !this.is('WITH')) {
      if (this.tok.t === 'id' && /^(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE)$/.test(this.tok.up)) throw new SqlError('Queries here are read-only. Start with SELECT or WITH.', this.tok.at)
      this.fail('SELECT')
    }
    const q = this.select()
    this.op(';')
    if (this.tok.t !== 'end') this.fail('the end of the query')
    return { q, explain }
  }

  private select(): Select {
    if (++this.depth > 12) throw new SqlError('Too many nested queries.', this.tok.at)
    const ctes: Select['with'] = []
    if (this.eat('WITH'))
      do {
        const name = this.name('a name')
        this.need('AS')
        this.needOp('(')
        ctes.push({ name, q: this.select() })
        this.needOp(')')
      } while (this.op(','))
    this.need('SELECT')
    const distinct = this.eat('DISTINCT')
    const items: SelectItem[] = []
    do items.push(this.item())
    while (this.op(','))
    this.need('FROM')
    const from = [this.source('from')]
    for (;;) {
      if (this.is('RIGHT') || this.is('FULL') || this.is('CROSS')) throw new SqlError('Only JOIN and LEFT JOIN are supported.', this.tok.at)
      if (this.eat('LEFT')) {
        this.eat('OUTER')
        this.need('JOIN')
        from.push(this.source('left'))
      } else if (this.eat('INNER', 'JOIN') || this.eat('JOIN')) from.push(this.source('inner'))
      else break
    }
    if (from.length > 6) throw new SqlError('At most six tables can be joined.')
    const where = this.eat('WHERE') ? this.expr() : null
    const group: Expr[] = []
    if (this.eat('GROUP')) {
      this.need('BY')
      do group.push(this.expr())
      while (this.op(','))
    }
    const having = this.eat('HAVING') ? this.expr() : null
    const order = this.eat('ORDER') ? this.orderList() : []
    let limit: number | null = null, offset = 0
    if (this.eat('LIMIT')) limit = this.whole()
    if (this.eat('OFFSET')) offset = this.whole()
    if (this.is('UNION')) throw new SqlError('UNION is not supported.', this.tok.at)
    this.depth--
    return { with: ctes, distinct, items, from, where, group, having, order, limit, offset }
  }

  private whole(): number {
    const t = this.tok
    if (t.t !== 'num' || !/^\d+$/.test(t.v)) this.fail('a whole number')
    this.i++
    return +t.v
  }

  private orderList(): OrderItem[] {
    this.need('BY')
    const out: OrderItem[] = []
    do {
      const e = this.expr()
      const desc = this.eat('DESC')
      if (!desc) this.eat('ASC')
      out.push({ e, desc })
    } while (this.op(','))
    return out
  }

  private item(): SelectItem {
    if (this.op('*')) return { e: { k: 'star' }, alias: null }
    const e = this.expr()
    if (this.eat('AS')) return { e, alias: this.name('a column name') }
    if (this.tok.t === 'qid' || (this.tok.t === 'id' && !RESERVED.has(this.tok.up))) return { e, alias: this.name('a column name') }
    return { e, alias: null }
  }

  private source(join: FromItem['join']): FromItem {
    const at = this.tok.at
    let table: string | null = null, sub: Select | null = null
    if (this.op('(')) {
      sub = this.select()
      this.needOp(')')
    } else table = this.name('a table name')
    let alias = table
    if (this.eat('AS')) alias = this.name('a name')
    else if (this.tok.t === 'qid' || (this.tok.t === 'id' && !RESERVED.has(this.tok.up))) alias = this.name('a name')
    if (!alias) throw new SqlError('A query in FROM needs a name: (SELECT …) AS name.', at)
    let on: Expr | null = null
    if (join !== 'from') {
      this.need('ON')
      on = this.expr()
    }
    return { table, sub, alias, join, on, at }
  }

  expr(): Expr {
    if (++this.depth > 200) throw new SqlError('That expression is nested too deeply.', this.tok.at)
    let a = this.and()
    while (this.eat('OR')) a = { k: 'bin', op: 'OR', a, b: this.and() }
    this.depth--
    return a
  }
  private and(): Expr {
    let a = this.not()
    while (this.eat('AND')) a = { k: 'bin', op: 'AND', a, b: this.not() }
    return a
  }
  private not(): Expr {
    return this.eat('NOT') ? { k: 'unary', op: 'NOT', e: this.not() } : this.compare()
  }
  private compare(): Expr {
    let a = this.add()
    for (;;) {
      const t = this.tok
      if (t.t === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(t.v)) {
        this.i++
        a = { k: 'bin', op: t.v as BinOp, a, b: this.add() }
        continue
      }
      if (this.eat('IS')) {
        const not = this.eat('NOT')
        this.need('NULL')
        a = { k: 'isnull', e: a, not }
        continue
      }
      const not = this.is('NOT', 'IN') || this.is('NOT', 'BETWEEN') || this.is('NOT', 'LIKE')
      if (not) this.i++
      if (this.eat('IN')) {
        this.needOp('(')
        if (this.is('SELECT')) throw new SqlError('IN (SELECT …) is not supported. Use a JOIN.', this.tok.at)
        const list: Expr[] = []
        do list.push(this.expr())
        while (this.op(','))
        this.needOp(')')
        a = { k: 'in', e: a, list, not }
      } else if (this.eat('BETWEEN')) {
        const lo = this.add()
        this.need('AND')
        a = { k: 'between', e: a, lo, hi: this.add(), not }
      } else if (this.eat('LIKE')) a = { k: 'like', e: a, p: this.add(), not }
      else return a
    }
  }
  private add(): Expr {
    let a = this.mul()
    for (;;) {
      const t = this.tok
      if (t.t !== 'op' || !['+', '-', '||'].includes(t.v)) return a
      this.i++
      a = { k: 'bin', op: t.v as BinOp, a, b: this.mul() }
    }
  }
  private mul(): Expr {
    let a = this.unary()
    for (;;) {
      const t = this.tok
      if (t.t !== 'op' || !['*', '/', '%'].includes(t.v)) return a
      this.i++
      a = { k: 'bin', op: t.v as BinOp, a, b: this.unary() }
    }
  }
  private unary(): Expr {
    if (this.op('-')) {
      const e = this.unary()
      return e.k === 'num' ? { k: 'num', v: -e.v } : { k: 'unary', op: '-', e }
    }
    this.op('+')
    return this.primary()
  }

  private primary(): Expr {
    const t = this.tok
    if (t.t === 'num') {
      this.i++
      return { k: 'num', v: Number(t.v) }
    }
    if (t.t === 'str') {
      this.i++
      return { k: 'str', v: t.v }
    }
    if (this.op('(')) {
      if (this.is('SELECT')) throw new SqlError('A query used as a value is not supported.', this.tok.at)
      const e = this.expr()
      this.needOp(')')
      return e
    }
    if (this.eat('NULL')) return { k: 'null' }
    if (this.eat('TRUE')) return { k: 'bool', v: true }
    if (this.eat('FALSE')) return { k: 'bool', v: false }
    if (this.is('DATE') && this.toks[this.i + 1]?.t === 'str') {
      this.i += 2
      return { k: 'date', v: this.toks[this.i - 1]!.v }
    }
    if (this.eat('CASE')) {
      const whens: { when: Expr; then: Expr }[] = []
      const subject = this.is('WHEN') ? null : this.expr()
      while (this.eat('WHEN')) {
        const w = this.expr()
        this.need('THEN')
        whens.push({ when: subject ? { k: 'bin', op: '=', a: subject, b: w } : w, then: this.expr() })
      }
      if (!whens.length) this.fail('WHEN')
      const other = this.eat('ELSE') ? this.expr() : null
      this.need('END')
      return { k: 'case', whens, other }
    }
    if (this.eat('CAST')) {
      this.needOp('(')
      const e = this.expr()
      this.need('AS')
      const ty = this.tok.up
      const to = /^(INT|INTEGER|BIGINT)$/.test(ty) ? 'int' : /^(FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC)$/.test(ty) ? 'float' : /^(TEXT|VARCHAR|CHAR)$/.test(ty) ? 'text' : null
      if (!to) this.fail('INT, FLOAT or TEXT')
      this.i++
      this.needOp(')')
      return { k: 'cast', e, to }
    }
    if (t.t === 'id' && this.toks[this.i + 1]?.v === '(' && this.toks[this.i + 1]?.t === 'op') return this.call()
    const first = this.name('a value or column')
    if (this.op('.')) return { k: 'col', table: first, name: this.name('a column name'), at: t.at }
    return { k: 'col', table: null, name: first, at: t.at }
  }

  private call(): Expr {
    const at = this.tok.at
    const name = this.tok.up
    this.i += 2
    const distinct = this.eat('DISTINCT')
    const args: Expr[] = []
    if (!this.op(')')) {
      do args.push(this.op('*') ? { k: 'star' } : this.expr())
      while (this.op(','))
      this.needOp(')')
    }
    let over: Over | null = null
    if (this.eat('OVER')) {
      this.needOp('(')
      over = { partition: [], order: [], frame: null }
      if (this.eat('PARTITION')) {
        this.need('BY')
        do over.partition.push(this.expr())
        while (this.op(','))
      }
      if (this.eat('ORDER')) over.order = this.orderList()
      if (this.eat('ROWS')) {
        if (this.eat('BETWEEN')) {
          const from = this.bound()
          this.need('AND')
          over.frame = { from, to: this.bound() }
        } else over.frame = { from: this.bound(), to: { kind: 'current' } }
      }
      this.needOp(')')
    }
    return { k: 'fn', name, args, distinct, over, at }
  }

  private bound(): Bound {
    if (this.eat('CURRENT')) {
      this.need('ROW')
      return { kind: 'current' }
    }
    const b: Bound = this.eat('UNBOUNDED') ? { kind: 'unbounded' } : { kind: 'offset', n: this.whole() }
    if (this.eat('PRECEDING')) b.dir = 'preceding'
    else {
      this.need('FOLLOWING')
      b.dir = 'following'
    }
    return b
  }
}
