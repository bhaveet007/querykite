import { daysInMonth, fromCivil } from '../engine/dates.ts'
import type { ColType, Value } from '../engine/column.ts'
import { Table } from '../engine/table.ts'

/** Reads CSV text into rows. Handles quotes, line breaks inside quotes, and , ; tab or | as separators. */
export function parseCsv(text: string, sep = sniff(text)): string[][] {
  const rows: string[][] = []
  let row: string[] = [], i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const n = text.length
  while (i < n) {
    let cell = ''
    if (text[i] === '"') {
      i++
      for (;;) {
        const q = text.indexOf('"', i)
        if (q < 0) {
          cell += text.slice(i)
          i = n
          break
        }
        cell += text.slice(i, q)
        i = q + 1
        if (text[i] !== '"') break
        cell += '"'
        i++
      }
      // Tolerate stray text after a closing quote.
      while (i < n && text[i] !== sep && text[i] !== '\n' && text[i] !== '\r') cell += text[i++]
    } else {
      const s = i
      while (i < n && text[i] !== sep && text[i] !== '\n' && text[i] !== '\r') i++
      cell = text.slice(s, i)
    }
    row.push(cell)
    if (text[i] === sep) {
      i++
      if (i === n) row.push('')
      continue
    }
    if (text[i] === '\r') i++
    if (text[i] === '\n') i++
    if (row.length > 1 || row[0]!.trim() !== '') rows.push(row)
    row = []
  }
  return rows
}

function sniff(text: string): string {
  const head = text.slice(0, 20000).split(/\r?\n/).slice(0, 12).filter(Boolean)
  let best = ',', score = 0
  for (const s of [',', ';', '\t', '|']) {
    const counts = head.map((l) => l.replace(/"[^"]*"/g, '').split(s).length - 1)
    const lo = Math.min(...counts)
    if (lo > 0 && lo * 10 - (Math.max(...counts) - lo) > score) {
      score = lo * 10 - (Math.max(...counts) - lo)
      best = s
    }
  }
  return best
}

const BLANK = new Set(['', 'na', 'n/a', 'null', 'none', '-', '–', '#n/a', 'nan', 'unknown'])
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
export type DateOrder = 'dmy' | 'mdy'

function readDate(s: string, order: DateOrder): number | null {
  const ok = (y: number, m: number, d: number) => (m >= 1 && m <= 12 && y >= 1900 && y <= 2200 && d >= 1 && d <= daysInMonth(y, m) ? fromCivil(y, m, d) : null)
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ]\d{1,2}:\d{2}.*)?$/.exec(s)
  if (m) return ok(+m[1]!, +m[2]!, +m[3]!)
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?:[T ]\d{1,2}:\d{2}.*)?$/.exec(s)
  if (m) {
    const y = m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!
    return order === 'dmy' ? ok(y, +m[2]!, +m[1]!) : ok(y, +m[1]!, +m[2]!)
  }
  m = /^(\d{1,2})[ -]([A-Za-z]{3})[a-z]*[ -,]+(\d{4})$/.exec(s)
  if (m) return ok(+m[3]!, MONTHS.indexOf(m[2]!.toLowerCase()) + 1, +m[1]!)
  m = /^([A-Za-z]{3})[a-z]* (\d{1,2}),? (\d{4})$/.exec(s)
  if (m) return ok(+m[3]!, MONTHS.indexOf(m[1]!.toLowerCase()) + 1, +m[2]!)
  return null
}

function readNumber(s0: string, comma: boolean): number | null {
  let s = s0.replace(/^[€$£]\s?|\s?[€$£%]$|^(EUR|USD|GBP)\s?|\s?(EUR|USD|GBP)$/g, '').replace(/[\u00a0 ']/g, '')
  if (/^\(.*\)$/.test(s)) s = `-${s.slice(1, -1)}`
  if (comma) s = s.replaceAll('.', '').replace(',', '.')
  else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replaceAll(',', '')
  return /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : null
}
const YES = new Set(['true', 'yes', 'y']), NO = new Set(['false', 'no', 'n'])

export interface Issue {
  column: string | null
  kind: 'missing' | 'unreadable' | 'spelling' | 'duplicates' | 'outliers' | 'constant' | 'ragged' | 'dates'
  count: number
  text: string
  /** Up to four examples: spreadsheet row number and what it holds. */
  examples: { row: number; value: string }[]
}
export interface ImportColumn {
  name: string
  header: string
  type: ColType
  why: string
  blanks: number
  distinct: number
  sample: string[]
}
export interface ImportOptions {
  dateOrder: DateOrder
  dedupe: boolean
  tidy: boolean
}
export interface ImportReport {
  name: string
  rows: number
  kept: number
  columns: ImportColumn[]
  issues: Issue[]
  /** Dates such as 03/04/2025 that could be read either way. */
  askDates: boolean
}

export const MAX_ROWS = 300_000
export const MAX_COLS = 60

export function tableName(file: string): string {
  const s = file.replace(/\.[^.]+$/, '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
  return /^[a-z]/.test(s) ? s : `file_${s || 'data'}`
}

/** Works out types, finds problems and builds a table. Nothing leaves the machine. */
export function importCsv(text: string, file: string, opts: ImportOptions, taken: ReadonlySet<string> = new Set()): { table: Table; report: ImportReport } {
  const all = parseCsv(text)
  if (all.length < 2) throw new Error('This file needs a header row and at least one row of data.')
  const header = all[0]!
  if (header.length > MAX_COLS) throw new Error(`This file has ${header.length} columns. The limit is ${MAX_COLS}.`)
  if (all.length - 1 > MAX_ROWS) throw new Error(`This file has ${(all.length - 1).toLocaleString('en-GB')} rows. The limit is ${MAX_ROWS.toLocaleString('en-GB')}.`)
  const issues: Issue[] = []
  const w = header.length
  let body = all.slice(1).map((cells, i) => ({ cells, row: i + 2 }))

  const ragged = body.filter((r) => r.cells.length !== w)
  if (ragged.length) issues.push({ column: null, kind: 'ragged', count: ragged.length, text: `${rowsWord(ragged.length)} with a different number of cells than the header. Missing cells were left blank and extra ones dropped.`, examples: ragged.slice(0, 4).map((r) => ({ row: r.row, value: `${r.cells.length} cells` })) })

  const seen = new Map<string, number>(), dup: { row: number; value: string }[] = []
  const unique = body.filter((r) => {
    const k = r.cells.map((c) => c.trim()).join('\u0001')
    const first = seen.get(k)
    if (first !== undefined) {
      dup.push({ row: r.row, value: `same as row ${first}` })
      return false
    }
    seen.set(k, r.row)
    return true
  })
  if (dup.length) issues.push({ column: null, kind: 'duplicates', count: dup.length, text: `${rowsWord(dup.length)} that repeat an earlier row exactly. ${opts.dedupe ? 'They were left out.' : 'They were kept.'}`, examples: dup.slice(0, 4) })
  if (opts.dedupe) body = unique

  const names = new Set<string>(), columns: ImportColumn[] = [], data: Value[][] = []
  let askDates = false
  for (let c = 0; c < w; c++) {
    const head = header[c]!.trim() || `column ${c + 1}`
    let name = tableName(`${head}.x`).replace(/^file_(?=\d)/, 'c_')
    for (let i = 2, b = name; names.has(name); i++) name = `${b}_${i}`
    names.add(name)
    const raw = body.map((r) => (r.cells[c] ?? '').trim())
    const filled = raw.map((v) => !BLANK.has(v.toLowerCase()))
    const count = filled.reduce((a, b) => a + Number(b), 0)
    const { type, read, why, ambiguous } = detect(raw.filter((_, i) => filled[i]), opts.dateOrder)
    if (ambiguous) askDates = true
    const bad: { row: number; value: string }[] = []
    const vals = raw.map((v, i): Value => {
      if (!filled[i]) return null
      const x = read(v)
      if (x === null) bad.push({ row: body[i]!.row, value: v.slice(0, 40) })
      return x
    })
    const blanks = body.length - count
    if (blanks) issues.push({ column: name, kind: 'missing', count: blanks, text: `${((blanks / body.length) * 100).toFixed(blanks / body.length < 0.1 ? 1 : 0)}% of ${head} is blank.`, examples: raw.flatMap((v, i) => (filled[i] ? [] : [{ row: body[i]!.row, value: v || 'empty' }])).slice(0, 4) })
    if (bad.length) issues.push({ column: name, kind: 'unreadable', count: bad.length, text: `${bad.length} ${bad.length === 1 ? 'value' : 'values'} in ${head} can’t be read as ${KIND[type]}. ${bad.length === 1 ? 'It was' : 'They were'} left blank.`, examples: bad.slice(0, 4) })
    if (ambiguous) issues.push({ column: name, kind: 'dates', count, text: `Dates in ${head} could be day first or month first. They were read ${opts.dateOrder === 'dmy' ? 'day' : 'month'} first.`, examples: raw.flatMap((v, i) => (filled[i] ? [{ row: body[i]!.row, value: v }] : [])).slice(0, 2) })
    if (type === 'text') tidy(vals as (string | null)[], body, head, name, opts.tidy, issues)
    if (type === 'int' || type === 'decimal' || type === 'float') outliers(vals as (number | null)[], body, head, name, issues)
    const distinct = new Set(vals.filter((v) => v !== null))
    if (distinct.size === 1 && body.length > 1) issues.push({ column: name, kind: 'constant', count: count, text: `Every value in ${head} is the same, so it can’t be used to compare anything.`, examples: [{ row: body[0]!.row, value: String([...distinct][0]) }] })
    columns.push({ name, header: head, type, why, blanks, distinct: distinct.size, sample: raw.filter((_, i) => filled[i]).slice(0, 3) })
    data.push(vals)
  }
  let name = tableName(file)
  for (let i = 2, b = name; taken.has(name); i++) name = `${b}_${i}`
  const table = new Table(name, columns.map((c) => ({ name: c.name, type: c.type })))
  for (let i = 0; i < body.length; i++) table.appendRaw(data.map((col, c) => (table.columns[c]!.type === 'date' ? (col[i] as number | null) : table.columns[c]!.encode(col[i]))))
  const order = ['unreadable', 'dates', 'spelling', 'duplicates', 'ragged', 'missing', 'outliers', 'constant']
  issues.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.count - a.count)
  return { table, report: { name, rows: all.length - 1, kept: body.length, columns, issues, askDates } }
}

const KIND: Record<ColType, string> = { int: 'a whole number', float: 'a number', decimal: 'a number', text: 'text', date: 'a date', bool: 'yes or no' }
const rowsWord = (n: number) => `${n.toLocaleString('en-GB')} ${n === 1 ? 'row' : 'rows'}`

/** A type wins when at least nine in ten filled cells fit it. The rest are reported, not hidden. */
function detect(vals: string[], order: DateOrder): { type: ColType; read: (s: string) => Value; why: string; ambiguous: boolean } {
  const text = { type: 'text' as const, read: (s: string) => s, why: 'Mixed or free text', ambiguous: false }
  if (!vals.length) return { ...text, why: 'Always blank' }
  const need = vals.length * 0.9
  const fits = (f: (s: string) => unknown) => {
    let miss = 0
    const slack = vals.length - need
    for (const v of vals) if (f(v) === null && ++miss > slack) return false
    return true
  }
  const bool = (s: string) => (YES.has(s.toLowerCase()) ? true : NO.has(s.toLowerCase()) ? false : null)
  if (fits(bool)) return { type: 'bool', read: bool, why: 'Only yes and no values', ambiguous: false }
  const parts = vals.flatMap((v) => {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](?:\d{4}|\d{2})\b/.exec(v)
    return m ? [[+m[1]!, +m[2]!] as const] : []
  })
  const dmy = parts.filter(([a]) => a > 12).length, mdy = parts.filter(([, b]) => b > 12).length
  const o: DateOrder = dmy > mdy ? 'dmy' : mdy > dmy ? 'mdy' : order
  if (fits((v) => readDate(v, o))) return { type: 'date', read: (v) => readDate(v, o), why: parts.length ? (o === 'dmy' ? 'Dates, day first' : 'Dates, month first') : 'Dates', ambiguous: parts.length > 0 && dmy === 0 && mdy === 0 }
  // 1.234,50 and 12,5 use a decimal comma; 1,234.50 does not.
  const comma = vals.filter((v) => /\d,\d{1,2}\D*$/.test(v)).length > vals.filter((v) => /\d\.\d{1,2}\D*$/.test(v)).length
  // Codes with leading zeros are labels, not amounts.
  if (vals.filter((v) => /^0\d+$/.test(v)).length > vals.length * 0.02) return { ...text, why: 'Codes with leading zeros' }
  const num = (v: string) => readNumber(v, comma)
  if (fits(num)) {
    let whole = true, cents = true
    for (const v of vals) {
      const x = num(v)
      if (x === null) continue
      if (!Number.isSafeInteger(x)) whole = false
      if (Math.abs(x * 100 - Math.round(x * 100)) > 1e-6 || Math.abs(x) > 1e12) cents = false
    }
    return { type: whole ? 'int' : cents ? 'decimal' : 'float', read: num, why: whole ? 'Whole numbers' : cents ? 'Numbers with up to two decimals, added up exactly' : 'Numbers', ambiguous: false }
  }
  return text
}

function tidy(vals: (string | null)[], body: { row: number }[], head: string, name: string, fix: boolean, issues: Issue[]): void {
  const forms = new Map<string, Map<string, number>>()
  for (const v of vals) {
    if (v === null) continue
    const k = v.toLowerCase().replace(/\s+/g, ' ')
    let f = forms.get(k)
    if (!f) forms.set(k, (f = new Map()))
    f.set(v, (f.get(v) ?? 0) + 1)
  }
  const to = new Map<string, string>()
  for (const f of forms.values()) {
    if (f.size < 2) continue
    const [main] = [...f].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0]!
    for (const v of f.keys()) if (v !== main) to.set(v, main)
  }
  if (!to.size) return
  const hits = vals.flatMap((v, i) => (v !== null && to.has(v) ? [{ row: body[i]!.row, value: `${v} → ${to.get(v)}` }] : []))
  issues.push({ column: name, kind: 'spelling', count: hits.length, text: `${to.size} spelling ${to.size === 1 ? 'variant' : 'variants'} in ${head} that differ only in capitals or spaces. ${fix ? 'They were merged.' : 'They were kept apart.'}`, examples: hits.slice(0, 4) })
  if (fix) vals.forEach((v, i) => v !== null && to.has(v) && (vals[i] = to.get(v)!))
}

function outliers(vals: (number | null)[], body: { row: number }[], head: string, name: string, issues: Issue[]): void {
  const s = vals.filter((v): v is number => v !== null).sort((a, b) => a - b)
  if (s.length < 20) return
  const q = (p: number) => s[Math.floor((s.length - 1) * p)]!
  const spread = q(0.75) - q(0.25)
  if (!spread) return
  const lo = q(0.25) - 6 * spread, hi = q(0.75) + 6 * spread
  const hits = vals.flatMap((v, i) => (v !== null && (v < lo || v > hi) ? [{ row: body[i]!.row, value: v.toLocaleString('en-GB') }] : []))
  if (hits.length && hits.length < s.length * 0.02) issues.push({ column: name, kind: 'outliers', count: hits.length, text: `${hits.length} ${hits.length === 1 ? 'value' : 'values'} in ${head} far outside the usual range of ${q(0.05).toLocaleString('en-GB')} to ${q(0.95).toLocaleString('en-GB')}. Kept as they are; worth a look.`, examples: hits.slice(0, 4) })
}
