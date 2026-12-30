import { editDistance } from '../engine/bind.ts'
import { addUnits, civil, fromCivil, iso, parseIso, trunc, type Unit } from '../engine/dates.ts'
import { emptyAsk, niceRange, resolveTime, timeLabel, type Ask, type CmpOp, type TimeSpec } from './ask.ts'
import type { Model } from './model.ts'
import { region } from '../region.ts'

/**
 * Turns English into an Ask with a word list and a small grammar. It is rule-based, not a language
 * model: it knows this data's measures, groupings and values, and it asks when a word could mean
 * two things or nothing.
 */
export interface Reading {
  from: number
  to: number
  text: string
  as: string
  kind: 'measure' | 'group' | 'filter' | 'time' | 'shape' | 'fixed'
}
export interface Unclear {
  /** Remembered under this key once answered. */
  key: string
  from: number
  to: number
  word: string
  ask: string
  options: { value: string; label: string; detail: string }[]
}
export type Parsed = { ok: true; ask: Ask; readings: Reading[]; assumed: string[] } | { ok: false; unclear: Unclear | null; message: string; readings: Reading[] }
/** Answers already given, such as { sales: 'revenue' }. */
export type Choices = Record<string, string>

interface Tok {
  w: string
  from: number
  to: number
}
type Tag =
  | { t: 'metric'; id: string }
  | { t: 'dim'; id: string }
  | { t: 'value'; hits: { dim: string; value: string }[] }
  | { t: 'unclear'; i: number; word: string }
  | { t: 'time'; time: TimeSpec }
  | { t: 'grain'; unit: Unit }
  | { t: 'num'; v: number; money: boolean; pct: boolean }
  | { t: 'cmp'; op: CmpOp }
  | { t: 'top'; dir: 'most' | 'least'; busy?: boolean }
  | { t: 'grow'; dir: 'grew' | 'fell' }
  | { t: 'vs' } | { t: 'by' } | { t: 'per' } | { t: 'not' } | { t: 'why' } | { t: 'share' } | { t: 'running' } | { t: 'smooth' } | { t: 'trend' } | { t: 'yoy' } | { t: 'pop' } | { t: 'and' } | { t: 'recent' }
  | { t: 'word' }
type Item = Tag & { from: number; to: number; text: string; fixed?: string }

const STOP = new Set(
  'a an the of in on at for to from is are was were be been do does did have has had we our us i my me you your it its this that these those there show give tell find get list display plot chart graph draw see look what whats which who how much many can could would please now all total overall data numbers figures amount with by and or as than so just only up over during within through about between into out per each every made make come came coming go went going me between number value values split broken down breakdown break figure report any some more get got compared ordered bought buy sells take took using used across spread'.split(' '),
)
const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, sixty: 60, ninety: 90, hundred: 100 }
const MONTH = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const UNIT: Record<string, Unit> = { day: 'day', days: 'day', week: 'week', weeks: 'week', month: 'month', months: 'month', quarter: 'quarter', quarters: 'quarter', year: 'year', years: 'year' }

const FIXED: [string, Tag][] = (
  [
    [['vs', 'versus', 'against', 'compared to', 'compared with', 'compare', 'compare to', 'compare with', 'in comparison to', 'comparing'], { t: 'vs' }],
    [['by', 'split by', 'broken down by', 'grouped by', 'across', 'breakdown by', 'break down by', 'for every', 'according to', 'per'], { t: 'by' }],
    [['in each', 'for each', 'within each', 'in every', 'from each', 'of each', 'each', 'every'], { t: 'per' }],
    [['not', 'except', 'excluding', 'without', 'other than', 'apart from', 'exclude', 'but not', 'not in', 'ignoring'], { t: 'not' }],
    [['why', 'why did', 'why is', 'why are', 'why was', 'why were', 'what caused', 'what drove', 'what changed', 'reason for', 'reasons for', 'explain', 'what happened to', 'what happened in', 'what happened with', 'how come'], { t: 'why' }],
    [['share', 'share of', 'percentage of', 'percent of', 'proportion of', 'proportion', 'split of', 'mix', 'mix of', 'contribution'], { t: 'share' }],
    [['cumulative', 'running total', 'running total of', 'accumulated', 'year to date total'], { t: 'running' }],
    [['smoothed', '7 day average', '7-day average', 'moving average', 'rolling average', 'seven day average'], { t: 'smooth' }],
    [['trend', 'trends', 'over time', 'trending', 'history', 'evolution', 'development', 'when', 'timeline'], { t: 'trend' }],
    [['year over year', 'year on year', 'yoy', 'vs last year', 'versus last year', 'compared to last year', 'compared with last year', 'than last year', 'against last year', 'since last year', 'vs the year before', 'vs year before', 'vs the previous year', 'vs previous year', 'on last year'], { t: 'yoy' }],
    [['vs previous period', 'period over period', 'vs the period before', 'compared to the previous period', 'compared with the previous period', 'vs before', 'month over month', 'month on month', 'week over week', 'week on week', 'than before', 'vs previous', 'vs month before', 'vs the month before', 'vs week before', 'vs the week before', 'vs the previous month', 'vs previous month', 'vs the previous week', 'vs previous week', 'against the month before', 'compared with the month before', 'compared to the month before', 'compared with the week before', 'compared to the week before'], { t: 'pop' }],
    [['and', 'or', '&', 'plus', 'as well as', 'along with'], { t: 'and' }],
    [['top', 'most', 'highest', 'leading', 'max', 'maximum'], { t: 'top', dir: 'most' }],
    [['busiest'], { t: 'top', dir: 'most', busy: true }],
    [['quietest'], { t: 'top', dir: 'least', busy: true }],
    [['bottom', 'least', 'lowest', 'fewest', 'min', 'minimum'], { t: 'top', dir: 'least' }],
    [['fastest growing', 'growing', 'growth', 'grew', 'grew most', 'grew the most', 'increased', 'increase', 'rising', 'biggest increase', 'biggest gain', 'gained', 'improved', 'most improved', 'climbing', 'grow'], { t: 'grow', dir: 'grew' }],
    [['falling', 'fell', 'fall', 'dropped', 'drop', 'declining', 'declined', 'decline', 'shrinking', 'shrank', 'decreased', 'decrease', 'biggest drop', 'lost', 'dip', 'down on'], { t: 'grow', dir: 'fell' }],
    [['more than', 'over', 'above', 'greater than', 'bigger than', 'higher than', '>', 'exceeding'], { t: 'cmp', op: '>' }],
    [['at least', 'no less than', '>=', 'minimum of'], { t: 'cmp', op: '>=' }],
    [['less than', 'under', 'below', 'fewer than', 'smaller than', 'lower than', '<'], { t: 'cmp', op: '<' }],
    [['at most', 'no more than', '<=', 'up to'], { t: 'cmp', op: '<=' }],
    [['daily', 'by day', 'per day', 'each day', 'every day', 'day by day', 'by date'], { t: 'grain', unit: 'day' }],
    [['weekly', 'by week', 'per week', 'each week', 'every week', 'week by week'], { t: 'grain', unit: 'week' }],
    [['monthly', 'by month', 'per month', 'each month', 'every month', 'month by month', 'months', 'which month', 'what month'], { t: 'grain', unit: 'month' }],
    [['quarterly', 'by quarter', 'per quarter', 'each quarter', 'every quarter', 'which quarter'], { t: 'grain', unit: 'quarter' }],
    [['yearly', 'annual', 'annually', 'by year', 'per year', 'each year', 'every year', 'which year'], { t: 'grain', unit: 'year' }],
    [['recent', 'recently', 'lately', 'latest', 'these days'], { t: 'recent' }],
  ] as [string[], Tag][]
).flatMap(([ws, tag]) => ws.map((w): [string, Tag] => [w, tag]))

const own = region.symbol.trim().replace('$', '\\$')
const SIGN = `(?:(?:${own}|[€$£₹¥₩₺₪₦฿₱৳])\\s?)?`
const TOKEN = new RegExp(`\\d{4}-\\d{2}-\\d{2}|${SIGN}\\d[\\d,]*(?:\\.\\d+)?\\s?(?:k|m|%)?(?![\\p{L}\\d])|[\\p{L}\\p{N}]+(?:[-'’][\\p{L}\\p{N}]+)*|[<>]=?|&`, 'giu')
const NUMBER = new RegExp(`^(${SIGN})(\\d[\\d,]*(?:\\.\\d+)?)\\s?(k|m|%)?$`, 'i')
const CURRENCY_WORD = new RegExp(`^(euros?|eur|dollars?|pounds?|rupees?|yen|won|dirhams?|riyals?|rand|naira|francs?|${region.currency.toLowerCase()})$`)

const SYNONYMS: Record<string, string[]> = {
  'United Kingdom': ['uk', 'britain', 'great britain', 'england', 'gb'], Netherlands: ['holland', 'the netherlands'], Czechia: ['czech republic'], Germany: ['german'], France: ['french'], Spain: ['spanish'], Italy: ['italian'], Poland: ['polish'], Sweden: ['swedish'],
  'United States': ['us', 'usa', 'america', 'the states'], 'United Arab Emirates': ['uae', 'emirates'], India: ['indian'], Japan: ['japanese'], Brazil: ['brazilian'], Philippines: ['the philippines'],
  App: ['mobile', 'mobile app', 'the app', 'phone'], Web: ['website', 'online', 'webshop', 'web shop'], Store: ['stores', 'shops', 'in store', 'in-store', 'physical stores'], Marketplace: ['marketplaces'],
  Lighting: ['lights', 'lamps', 'lamp', 'light'], Bath: ['bathroom', 'baths'], Decor: ['decoration', 'decorations', 'decorative'], Garden: ['outdoor', 'gardening', 'gardens'], Kitchen: ['kitchens', 'kitchenware'], Textiles: ['textile', 'fabrics'], Furniture: ['furnishings'],
  Nordics: ['nordic', 'scandinavia', 'north'], Central: ['central europe'], South: ['southern europe', 'southern'], West: ['western europe', 'western'],
  Trade: ['trade customers', 'business customers', 'b2b', 'businesses', 'trade buyers'], Student: ['students'], Household: ['households', 'homes'],
}

function fold(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

interface Lexicon {
  phrases: Map<string, Tag>
  longest: number
  single: string[]
}
const lexicons = new WeakMap<Model, Lexicon>()
function lexicon(m: Model): Lexicon {
  const known = lexicons.get(m)
  if (known) return known
  const phrases = new Map<string, Tag>(FIXED)
  m.unclear.forEach((u, i) => u.words.forEach((w) => phrases.set(w, { t: 'unclear', i, word: w })))
  const addValue = (w: string, dim: string, value: string) => {
    const old = phrases.get(w)
    if (old && old.t === 'value') {
      if (!old.hits.some((h) => h.dim === dim && h.value === value)) old.hits.push({ dim, value })
    } else if (!old) phrases.set(w, { t: 'value', hits: [{ dim, value }] })
  }
  for (const d of m.dims) for (const w of d.words) phrases.set(fold(w), { t: 'dim', id: d.id })
  for (const x of m.metrics) for (const w of x.words) phrases.set(fold(w), { t: 'metric', id: x.id })
  for (const d of m.dims) {
    if (d.id === 'hour' || d.id === 'discount_step') continue
    for (const v of d.values) {
      const w = fold(d.names?.[v] ?? v).replace(/[&,]/g, ' ').replaceAll('’', "'").replace(/\s+/g, ' ').trim()
      if (!w || /^\d+$/.test(w)) continue
      addValue(w, d.id, v)
      if (d.id === 'weekday') addValue(`${w}s`, d.id, v)
      for (const s of (m.dataset === 'shop' && SYNONYMS[v]) || []) addValue(s, d.id, v)
    }
  }
  const longest = Math.max(...[...phrases.keys()].map((p) => p.split(' ').length))
  const lx = { phrases, longest, single: [...phrases.keys()].filter((p) => !p.includes(' ') && p.length >= 4) }
  lexicons.set(m, lx)
  return lx
}

export function tokenize(q: string): Tok[] {
  const out: Tok[] = []
  for (const x of q.matchAll(TOKEN)) {
    out.push({ w: fold(x[0]).replace(/[’']s$/, '').replaceAll('’', "'"), from: x.index, to: x.index + x[0].length })
  }
  return out
}

function number(w: string): { v: number; money: boolean; pct: boolean } | null {
  const m = NUMBER.exec(w)
  if (m) return { v: Number(m[2]!.replaceAll(',', '')) * (m[3] === 'k' ? 1000 : m[3] === 'm' ? 1e6 : 1), money: m[1]!.trim() !== '', pct: m[3] === '%' }
  const n = NUMBERS[w]
  return n === undefined ? null : { v: n, money: false, pct: false }
}

/** Reads a stretch of time starting at token `i`. */
function readTime(ts: Tok[], i: number, m: Model): { time: TimeSpec; n: number } | null {
  if (!m.date) return null
  const w = (k: number) => ts[i + k]?.w ?? ''
  const today = m.today, year = civil(today).y
  const abs = (from: number | null, to: number | null): TimeSpec => ({ k: 'abs', from: from === null ? null : iso(from), to: to === null ? null : iso(to) })
  const lead = ['in', 'on', 'during', 'for', 'from', 'of', 'the', 'over', 'within'].includes(w(0)) ? 1 : 0
  const lead2 = lead && ['the', 'on'].includes(w(1)) ? 2 : lead
  const point = (k: number): { from: number; to: number; n: number } | null => {
    const a = w(k), b = w(k + 1), c = w(k + 2)
    const isYear = (x: string) => /^20\d\d$/.test(x)
    const mon = (x: string) => MONTH.findIndex((q) => q === x || (x.length >= 3 && q.startsWith(x) && x !== 'mar' + 'k') || (x === 'sept' && q === 'september'))
    const d = parseIso(a)
    if (d !== null) return { from: d, to: d + 1, n: 1 }
    if (/^q[1-4]$/.test(a)) {
      const q = +a[1]!, y = isYear(b) ? +b : null
      let from = fromCivil(y ?? year, q * 3 - 2, 1)
      if (y === null && from > today) from = addUnits(from, 'year', -1)
      return { from, to: addUnits(from, 'quarter', 1), n: y === null ? 1 : 2 }
    }
    const recentYear = (mo: number, dd: number) => (fromCivil(year, mo, dd) > today ? year - 1 : year)
    const dayNum = (x: string) => (/^([1-9]|[12]\d|3[01])(st|nd|rd|th)?$/.test(x) ? Number.parseInt(x, 10) : 0)
    const mk = (y: number, mo: number, dd: number, n: number) => {
      const f = parseIso(`${y}-${String(mo).padStart(2, '0')}-${String(dd).padStart(2, '0')}`)
      return f === null ? null : { from: f, to: f + 1, n }
    }
    if (dayNum(a) && b && mon(b) >= 0 && b.length >= 3) return mk(isYear(c) ? +c : recentYear(mon(b) + 1, dayNum(a)), mon(b) + 1, dayNum(a), isYear(c) ? 3 : 2)
    if (a.length >= 3 && mon(a) >= 0) {
      const mo = mon(a) + 1
      if (dayNum(b) && !isYear(b)) return mk(isYear(c) ? +c : recentYear(mo, dayNum(b)), mo, dayNum(b), isYear(c) ? 3 : 2)
      const from = fromCivil(isYear(b) ? +b : recentYear(mo, 1), mo, 1)
      return { from, to: addUnits(from, 'month', 1), n: isYear(b) ? 2 : 1 }
    }
    if (isYear(a)) return { from: fromCivil(+a, 1, 1), to: fromCivil(+a + 1, 1, 1), n: 1 }
    if (a === 'today') return { from: today, to: today + 1, n: 1 }
    if (a === 'yesterday') return { from: today - 1, to: today, n: 1 }
    return null
  }
  const verb = w(0)
  if (verb === 'since' || verb === 'after' || (verb === 'starting' && lead === 0)) {
    const p = point(1)
    if (p) return { time: abs(verb === 'after' ? p.to : p.from, null), n: 1 + p.n }
  }
  if (verb === 'before' || verb === 'until' || verb === 'till') {
    const p = point(1)
    if (p) return { time: abs(null, verb === 'before' ? p.from : p.to), n: 1 + p.n }
  }
  const s = verb === 'between' || verb === 'from' ? 1 : lead2
  const a = point(s)
  if (a) {
    const sep = w(s + a.n)
    if (['and', 'to', 'until', 'till', 'through'].includes(sep) && (verb === 'between' || sep !== 'and')) {
      const b = point(s + a.n + 1)
      if (b) return { time: abs(Math.min(a.from, b.from), Math.max(a.to, b.to)), n: s + a.n + 1 + b.n }
    }
    if (verb !== 'between') return { time: a.n === 1 && w(s) === 'today' ? { k: 'this', unit: 'day' } : w(s) === 'yesterday' ? { k: 'prev', unit: 'day' } : abs(a.from, a.to), n: s + a.n }
  }
  const p = lead2, rel = w(p)
  if (['last', 'past', 'previous', 'prior', 'this', 'current'].includes(rel)) {
    const n = number(w(p + 1))
    const u = UNIT[w(p + 2)]
    if (n && u && Number.isInteger(n.v) && n.v > 0 && n.v < 1000) return { time: n.v === 1 ? { k: 'last', n: 1, unit: u } : { k: 'last', n: n.v, unit: u }, n: p + 3 }
    const u1 = UNIT[w(p + 1)]
    if (u1 && !w(p + 1).endsWith('s')) return { time: rel === 'this' || rel === 'current' ? { k: 'this', unit: u1 } : rel === 'past' ? { k: 'last', n: 1, unit: u1 } : { k: 'prev', unit: u1 }, n: p + 2 }
    const month = MONTH.indexOf(w(p + 1))
    if (month >= 0 && rel === 'last') {
      const from = fromCivil(fromCivil(year, month + 1, 1) >= trunc('month', today) ? year - 1 : year, month + 1, 1)
      return { time: abs(from, addUnits(from, 'month', 1)), n: p + 2 }
    }
  }
  if (w(p) === 'year' && w(p + 1) === 'to' && w(p + 2) === 'date') return { time: { k: 'this', unit: 'year' }, n: p + 3 }
  if (w(p) === 'ytd') return { time: { k: 'this', unit: 'year' }, n: p + 1 }
  return null
}

function tag(q: string, m: Model, choices: Choices): Item[] {
  const ts = tokenize(q), lx = lexicon(m), out: Item[] = []
  for (let i = 0; i < ts.length; ) {
    const put = (t: Tag, n: number, fixed?: string) => {
      const from = ts[i]!.from, to = ts[i + n - 1]!.to
      out.push({ ...t, from, to, text: q.slice(from, to), ...(fixed ? { fixed } : {}) })
      i += n
    }
    // "vs last year" is a comparison, so whole phrases go before dates when they are longer.
    let phrase: { n: number; tag: Tag } | null = null
    for (let n = Math.min(lx.longest, ts.length - i); n >= 1 && !phrase; n--) {
      const hit = lx.phrases.get(ts.slice(i, i + n).map((t) => t.w).join(' '))
      if (hit) phrase = { n, tag: hit }
    }
    const time = readTime(ts, i, m)
    if (time && (!phrase || time.n >= phrase.n)) {
      put({ t: 'time', time: time.time }, time.n)
      continue
    }
    if (ts[i]!.w === 'weekend' || ts[i]!.w === 'weekends') {
      if (m.dims.some((d) => d.id === 'weekday')) {
        out.push({ t: 'value', hits: [{ dim: 'weekday', value: '6' }], from: ts[i]!.from, to: ts[i]!.to, text: 'weekend' }, { t: 'value', hits: [{ dim: 'weekday', value: '0' }], from: ts[i]!.from, to: ts[i]!.to, text: 'weekend' })
        i++
        continue
      }
    }
    const n = number(ts[i]!.w)
    if (n && !phrase) {
      const euro = CURRENCY_WORD.test(ts[i + 1]?.w ?? '')
      put({ t: 'num', v: n.v, money: n.money || euro, pct: n.pct || ts[i + 1]?.w === 'percent' }, euro || ts[i + 1]?.w === 'percent' ? 2 : 1)
      continue
    }
    if (phrase) {
      put(phrase.tag, phrase.n)
      continue
    }
    const word = ts[i]!.w, key = `word:${word}`
    if (key in choices) {
      const c = choices[key]!
      const hit = c ? lx.phrases.get(c) : null
      put(hit ?? { t: 'word' }, 1, hit ? c : 'ignored')
      if (!hit) out.pop()
      continue
    }
    if (STOP.has(word)) {
      i++
      continue
    }
    const limit = word.length >= 8 ? 2 : word.length >= 4 ? 1 : 0
    let best: string | null = null, d = limit + 1, tie = false
    if (limit) for (const s of lx.single) {
      const e = editDistance(word, s, limit)
      if (e < d) {
        d = e
        best = s
        tie = false
      } else if (e === d && e <= limit && JSON.stringify(lx.phrases.get(s)) !== JSON.stringify(lx.phrases.get(best!))) tie = true
    }
    if (best && !tie) put(lx.phrases.get(best)!, 1, best)
    else put({ t: 'word' }, 1)
  }
  return out
}

export function parseQuestion(q: string, m: Model, choices: Choices = {}): Parsed {
  const text = q.slice(0, 400)
  const items = tag(text, m, choices)
  const readings: Reading[] = [], assumed: string[] = []
  const a = emptyAsk()
  const metricOf = (id: string) => m.metrics.find((x) => x.id === id)!
  const dimOf = (id: string) => m.dims.find((x) => x.id === id)!
  const read = (it: { from: number; to: number; text: string; fixed?: string }, as: string, kind: Reading['kind']) => readings.push({ from: it.from, to: it.to, text: it.text, as: it.fixed ? `${as} (read as “${it.fixed}”)` : as, kind: it.fixed ? 'fixed' : kind })
  const stop = (unclear: Unclear | null, message: string): Parsed => ({ ok: false, unclear, message, readings: readings.sort((x, y) => x.from - y.from) })
  const addMetric = (id: string) => {
    if (!a.metrics.includes(id) && a.metrics.length < 3) a.metrics.push(id)
  }
  const addDim = (id: string) => {
    if (!a.dims.includes(id) && a.dims.length < 2) a.dims.push(id)
  }
  const addFilter = (dim: string, value: string, not: boolean) => {
    const f = a.filters.find((x) => x.dim === dim && x.not === not)
    if (!f) a.filters.push({ dim, values: [value], not })
    else if (!f.values.includes(value)) f.values.push(value)
  }
  const askMeasure = (key: string, ask: string, options: string[], it: { from: number; to: number; text: string }): Parsed =>
    stop({ key, from: it.from, to: it.to, word: it.text, ask, options: options.filter((id, i) => options.indexOf(id) === i && m.metrics.some((x) => x.id === id)).map((id) => ({ value: id, label: metricOf(id).label, detail: metricOf(id).about })) }, ask)

  if (!items.length) return stop(null, text.trim() ? 'I couldn’t find anything here I know about. Try naming a measure, such as revenue.' : 'Type a question to start.')

  // 1. Words nothing here explains. Say so before doing anything with the rest.
  for (const it of items) {
    if (it.t !== 'word') continue
    const kept = m.locked?.find((x) => x.words.includes(fold(it.text)))
    if (kept) return stop(null, `Your role can’t see ${kept.label.toLowerCase()}, because it would show cost prices.`)
    if (items.every((x) => x.t === 'word' || ['by', 'per', 'and'].includes(x.t))) return stop(null, 'I couldn’t find anything here I know about. Try naming a measure, such as revenue or orders.')
    const near = lexicon(m).single.map((s) => ({ s, d: editDistance(fold(it.text), s, 3) })).filter((x) => x.d <= Math.max(1, Math.floor(it.text.length / 3))).sort((x, y) => x.d - y.d).slice(0, 3)
    return stop(
      { key: `word:${fold(it.text)}`, from: it.from, to: it.to, word: it.text, ask: `I don’t know what “${it.text}” means in this data.`, options: [...near.map((x) => ({ value: x.s, label: `Did you mean ${x.s}?`, detail: 'Use this word instead.' })), { value: '', label: 'Answer without it', detail: 'Ignore this word and use the rest.' }] },
      `I don’t know what “${it.text}” means in this data.`,
    )
  }

  // 2. Walk the phrases. Each production looks at its neighbours, never at the whole sentence.
  let vsValues = false, sup: Item | null = null, unclearMeasure: Item | null = null, growing: 'grew' | 'fell' | null = null
  const wantsDim: string[] = []
  let share = false, sortedBy: 'most' | 'least' | null = null, negative = false
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!, next = items[i + 1], prev = items[i - 1]
    if (negative && it.t !== 'value' && it.t !== 'and' && it.t !== 'dim') negative = false
    switch (it.t) {
      case 'metric': {
        // “the refund rate and margin”, but “customer type” words are handled as groups.
        if (it.id === 'orders' && next?.t === 'cmp' && items[i + 2]?.t === 'num' && (items[i + 2] as { money: boolean }).money) {
          const n = items[i + 2] as Item & { v: number }
          a.each = { op: next.op, value: n.v }
          addMetric('orders')
          read(it, 'Orders', 'measure')
          read({ from: next.from, to: n.to, text: text.slice(next.from, n.to) }, `Orders worth ${next.op} ${region.symbol}${n.v}`, 'filter')
          i += 2
          break
        }
        if (it.id === 'customers' && next?.t === 'by' && a.metrics.length && items[i + 2]) break
        addMetric(it.id)
        read(it, metricOf(it.id).label, 'measure')
        break
      }
      case 'dim': {
        if (prev?.t === 'per') {
          a.per = it.id
          read({ from: prev.from, to: it.to, text: text.slice(prev.from, it.to), ...(it.fixed ? { fixed: it.fixed } : {}) }, `In each ${dimOf(it.id).label.toLowerCase()}`, 'group')
          break
        }
        // “the Lighting category” and “region South” name a value, not a grouping.
        const beside = (x: Item | undefined) => x?.t === 'value' && x.hits.some((h) => h.dim === it.id)
        const singular = dimOf(it.id).label.toLowerCase() === fold(it.text)
        if (singular && prev?.t !== 'by' && (beside(prev) || beside(next))) break
        wantsDim.push(it.id)
        read(it, `Group by ${dimOf(it.id).label.toLowerCase()}`, 'group')
        break
      }
      case 'value': {
        let hits = it.hits
        const said = [prev, next].find((x) => x?.t === 'dim') as { id: string } | undefined
        if (hits.length > 1 && said && hits.some((h) => h.dim === said.id)) hits = hits.filter((h) => h.dim === said.id)
        if (hits.length > 1) {
          const key = `value:${fold(it.text)}`, c = choices[key]
          if (!c || !hits.some((h) => h.dim === c))
            return stop({ key, from: it.from, to: it.to, word: it.text, ask: `${it.text} is more than one thing here.`, options: hits.map((h) => ({ value: h.dim, label: `${h.value}, the ${dimOf(h.dim).label.toLowerCase()}`, detail: `Only orders where the ${dimOf(h.dim).label.toLowerCase()} is ${h.value}.` })) }, `${it.text} is more than one thing here.`)
          hits = hits.filter((h) => h.dim === c)
        }
        const h = hits[0]!, d = dimOf(h.dim)
        const joined = next && (next.t === 'vs' || (next.t === 'and' && items[i + 2]?.t === 'value')) && items[i + 2]?.t === 'value' && (items[i + 2] as { hits: { dim: string }[] }).hits.some((x) => x.dim === h.dim)
        const opened = items.slice(0, i).some((x) => x.t === 'vs' && /compar/i.test(x.text))
        if (joined && (next!.t === 'vs' || opened)) {
          vsValues = true
          wantsDim.push(h.dim)
        }
        addFilter(h.dim, h.value, negative)
        read(it, `${negative ? 'Not' : 'Only'} ${d.names?.[h.value] ?? h.value}`, 'filter')
        break
      }
      case 'not':
        negative = true
        break
      case 'time':
        if (prev?.t === 'vs' && a.time) {
          const y = it.time.k === 'prev' && it.time.unit === 'year'
          a.compare = y ? 'year' : 'previous'
          read({ from: prev.from, to: it.to, text: text.slice(prev.from, it.to) }, y ? 'Compared with a year earlier' : 'Compared with the period before', 'time')
        } else if (prev?.t === 'vs' && it.time.k === 'prev') {
          a.compare = it.time.unit === 'year' ? 'year' : 'previous'
          if (it.time.unit !== 'year') a.time = { k: 'this', unit: it.time.unit }
          read({ from: prev.from, to: it.to, text: text.slice(prev.from, it.to) }, a.compare === 'year' ? 'Compared with a year earlier' : `This ${it.time.unit} against last`, 'time')
        } else {
          a.time = it.time
          read(it, `${timeLabel(it.time)}: ${niceRange(resolveTime(it.time, m))}`, 'time')
          if (next?.t === 'vs' && items[i + 2]?.t === 'time') vsValues = false
        }
        break
      case 'grain':
        a.grain = it.unit
        wantsDim.push('time')
        read(it, `One point per ${it.unit}`, 'group')
        break
      case 'trend':
        if (!wantsDim.includes('time')) wantsDim.push('time')
        read(it, 'Over time', 'group')
        break
      case 'top': {
        sortedBy = it.dir
        let k = i + 1
        const n = items[k]
        if (n?.t === 'num' && Number.isInteger(n.v) && n.v > 0 && n.v <= 500) {
          a.limit = n.v
          read({ from: it.from, to: n.to, text: text.slice(it.from, n.to) }, `${it.dir === 'most' ? 'Highest' : 'Lowest'} ${n.v}`, 'shape')
          k++
          i++
        } else {
          sup = it
          read(it, it.dir === 'most' ? 'Highest first' : 'Lowest first', 'shape')
        }
        if (items[k]?.t === 'unclear' && m.unclear[(items[k] as { i: number }).i]!.words.includes('best')) i++
        break
      }
      case 'num':
        if (prev?.t !== 'cmp' && next?.t !== 'time') {
          const lead = next?.t === 'dim' || next?.t === 'unclear' || prev?.t === 'unclear'
          if (lead && Number.isInteger(it.v) && it.v > 0 && it.v <= 500) {
            a.limit = it.v
            read(it, `Keep ${it.v}`, 'shape')
          }
        }
        break
      case 'cmp':
        if (next?.t === 'num') {
          a.having = { op: it.op, value: next.v }
          read({ from: it.from, to: next.to, text: text.slice(it.from, next.to) }, `Keep groups ${{ '>': 'above', '>=': 'at or above', '<': 'below', '<=': 'at or below' }[it.op]} ${next.money ? region.symbol : ''}${next.v.toLocaleString('en-GB')}${next.pct ? '%' : ''}`, 'filter')
          const u = items[i + 2]
          if (u?.t === 'metric') {
            a.metrics = [u.id, ...a.metrics.filter((x) => x !== u.id)]
            read(u, metricOf(u.id).label, 'measure')
            i++
          }
          i++
        }
        break
      case 'grow':
        growing = it.dir
        read(it, it.dir === 'grew' ? 'Largest rise first' : 'Largest fall first', 'shape')
        break
      case 'unclear': {
        const u = m.unclear[it.i]!
        const dirWord = /worst|weakest|smallest/.test(it.word) ? 'least' : /best|strongest|biggest|largest|popular/.test(it.word) ? 'most' : null
        if (dirWord) {
          sortedBy = dirWord
          if (!a.limit) sup = it
        }
        // “Best products by profit” already says what best means.
        const named = items.some((x) => x.t === 'metric')
        if (dirWord && named) {
          read(it, dirWord === 'most' ? 'Highest first' : 'Lowest first', 'shape')
          break
        }
        if (!dirWord && named && u.words.includes('performing')) break
        if (!dirWord && named && /selling|sold|sell/.test(it.word)) break
        const c = choices[u.words[0]!]
        if (c && m.metrics.some((x) => x.id === c)) {
          addMetric(c)
          read(it, metricOf(c).label, 'measure')
        } else unclearMeasure ??= it
        break
      }
      case 'recent': {
        const c = choices.recent
        if (!c) {
          return stop({ key: 'recent', from: it.from, to: it.to, word: it.text, ask: 'How far back is recent?', options: [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days']].map(([value, label]) => ({ value: value!, label: label!, detail: niceRange(resolveTime({ k: 'last', n: Number(value), unit: 'day' }, m)) })) }, 'How far back is recent?')
        }
        a.time = { k: 'last', n: Number(c) || 30, unit: 'day' }
        read(it, timeLabel(a.time), 'time')
        break
      }
      case 'why':
        a.why = true
        read(it, 'Look for what changed', 'shape')
        break
      case 'share':
        share = true
        read(it, 'As a share of the whole', 'shape')
        break
      case 'running':
        a.calc = 'running'
        if (!wantsDim.includes('time')) wantsDim.push('time')
        read(it, 'Running total', 'shape')
        break
      case 'smooth':
        a.calc = 'smooth'
        a.grain = 'day'
        if (!wantsDim.includes('time')) wantsDim.push('time')
        read(it, 'Average of 7 steps', 'shape')
        break
      case 'yoy':
        a.compare = 'year'
        read(it, 'Compared with a year earlier', 'time')
        break
      case 'pop': {
        a.compare = 'previous'
        const u = /month/.test(it.text) ? 'month' : /week/.test(it.text) ? 'week' : null
        if (u) a.time ??= { k: 'this', unit: u }
        read(it, 'Compared with the period before', 'time')
        break
      }
    }
  }

  // 3. A word like “sales” is still open: ask rather than pick.
  if (unclearMeasure && !a.metrics.length) {
    const it = unclearMeasure as Item & { i: number; word: string }, u = m.unclear[it.i]!
    return askMeasure(u.words[0]!, u.ask, u.options, it)
  }

  // 4. Fit the pieces together.
  // “which products do customers rate”: a measure word directly after “top” with a grouping named is the ranking.
  if (a.metrics.length > 1 && a.metrics.includes('customers') && wantsDim.includes('segment')) a.metrics = a.metrics.filter((x) => x !== 'customers')
  if (a.metrics.length > 1 && (wantsDim.length > 1 || a.why)) {
    assumed.push(`Shown for ${metricOf(a.metrics[0]!).label.toLowerCase()} only: one measure at a time with two groupings.`)
    a.metrics = a.metrics.slice(0, 1)
  }
  if (a.per && !wantsDim.some((d) => d !== a.per)) {
    wantsDim.push(a.per)
    a.per = null
  }
  if (a.per) {
    addDim(a.per)
    addDim(wantsDim.find((d) => d !== a.per && d !== 'time')!)
    a.limit ??= 3
    a.sort = sortedBy ?? 'most'
    if (a.dims.length < 2) a.per = null
  } else for (const d of wantsDim) addDim(d)
  if (new Set(wantsDim).size > a.dims.length) assumed.push('Only two groupings fit in one chart, so I used the first two.')
  if (vsValues) for (const f of a.filters) if (!a.dims.length && f.values.length > 1) addDim(f.dim)

  if (!a.metrics.length) {
    const busy = items.some((x) => x.t === 'top' && x.busy) && m.metrics.some((x) => x.id === 'orders')
    const only = busy ? 'orders' : m.metrics.length === 1 ? m.metrics[0]!.id : choices.measure
    if (only && m.metrics.some((x) => x.id === only)) addMetric(only)
    else if (a.why) {
      addMetric(m.usual[0]!)
      assumed.push(`You didn’t name a measure, so I looked at ${metricOf(m.usual[0]!).label.toLowerCase()}.`)
    } else return askMeasure('measure', 'What should I measure?', m.usual, { from: 0, to: text.length, text })
  }

  if (sup && !a.limit && !a.dims.length) sup = null
  // “which country has the most orders” wants a ranking; “busiest hour” keeps its natural order but marks the peak.
  if (sortedBy && !a.per) {
    a.sort = sortedBy
    const plural = a.dims.some((d) => d !== 'time' && items.some((x) => x.t === 'dim' && x.id === d && fold(x.text) !== dimOf(d).label.toLowerCase()))
    if (!a.limit && sup && a.dims.length === 1 && a.dims[0] !== 'time' && plural) {
      a.limit = 10
      assumed.push('Showing 10, as you didn’t say how many.')
    }
  }
  if (a.dims.length === 1 && a.dims[0] === 'time' && a.limit) a.limit = null
  if (growing && !a.why) {
    if (a.dims.includes('time') || (!a.dims.length && !a.compare)) {
      if (!a.dims.length) addDim('time')
    } else {
      a.sort = growing
      if (!a.compare) {
        a.compare = 'previous'
        if (!a.time) a.time = { k: 'last', n: 90, unit: 'day' }
        assumed.push('Change is measured against the period before.')
      }
    }
  }
  if (a.compare && !a.time) {
    a.time = a.compare === 'year' ? { k: 'this', unit: 'year' } : { k: 'last', n: 30, unit: 'day' }
    assumed.push(`You didn’t give a period, so I used ${timeLabel(a.time).toLowerCase()}.`)
  }
  if (a.why) {
    a.dims = []
    a.compare ??= 'previous'
    if (!a.time) {
      a.time = { k: 'last', n: 30, unit: 'day' }
      assumed.push('You didn’t give a period, so I used the last 30 days.')
    }
    a.limit = null
    a.sort = null
  }
  if (share) {
    if (metricOf(a.metrics[0]!).additive && a.dims.length) a.calc = 'share'
    else if (!a.dims.length && a.filters.length) {
      // “What share of revenue is Germany”: open the filter up so the whole is visible.
      const f = a.filters.find((x) => !x.not)
      if (f && metricOf(a.metrics[0]!).additive) {
        a.filters = a.filters.filter((x) => x !== f)
        addDim(f.dim)
        a.calc = 'share'
        assumed.push(`Shown next to every ${dimOf(f.dim).label.toLowerCase()} so the share has a whole.`)
      }
    }
  }
  if (a.having && !a.dims.length) {
    if (m.dataset === 'shop' && a.metrics[0] === 'orders') a.each = a.having
    a.having = null
  }
  if (a.dims.includes('time') && a.time) {
    // A month of single months is one point. Step down to something with a shape.
    const r = resolveTime(a.time, m), span = r.to - r.from, size: Record<Unit, number> = { day: 1, week: 7, month: 28, quarter: 90, year: 365 }
    if (span < size[a.grain] * 2 && !items.some((x) => x.t === 'grain')) a.grain = span <= 62 ? 'day' : span <= 200 ? 'week' : 'month'
  }
  if (/\bmay\b/i.test(text) && a.time?.k === 'abs') assumed.push('Read “may” as the month.')
  for (const f of a.filters) if (a.dims.includes(f.dim) && !f.not && f.values.length === 1) a.dims = a.dims.filter((d) => d !== f.dim)
  return { ok: true, ask: a, readings: readings.sort((x, y) => x.from - y.from), assumed }
}
