import { checkBoard, defaultBoard, scoped, type Board } from './boards.ts'
import { importCsv, type ImportOptions, type ImportReport } from './data/csv.ts'
import { messyCsv } from './data/sample-csv.ts'
import { LAST_DAY, ORDERS, PLANTED, Shop, type Incident } from './data/shop.ts'
import { VIEWS } from './data/views.ts'
import { CHANNELS, COUNTRIES, REGIONS } from './data/world.ts'
import type { ColType, Value } from './engine/column.ts'
import { iso, parseIso } from './engine/dates.ts'
import { Database, type Answer, type Scope } from './engine/db.ts'
import { Table } from './engine/table.ts'
import { alertDrivers, findAlerts, whyFor, type Alert, type Drivers } from './insight.ts'
import { checkAsk, resolveTime, type Ask, type Filter } from './semantic/ask.ts'
import { chartsFor, compile, shape, title, type ChartKind, type Point, type Role } from './semantic/compile.ts'
import { importModel, shopModel, type Model } from './semantic/model.ts'
import { parseQuestion, type Choices, type Parsed } from './semantic/parse.ts'
import { SqlError } from './sql/ast.ts'

export type RoleName = 'founder' | 'analyst' | 'manager'
export type Can = 'import' | 'live' | 'board' | 'views' | 'costs'
export const ROLES: Record<RoleName, { label: string; about: string; can: Can[] }> = {
  founder: { label: 'Founder', about: 'Every region, every number. Can import files and run live orders.', can: ['import', 'live', 'board', 'costs'] },
  analyst: { label: 'Analyst', about: 'All that a founder can do, plus switching stored totals on and off.', can: ['import', 'live', 'board', 'costs', 'views'] },
  manager: { label: 'Regional manager', about: 'One region only, without cost prices or profit.', can: ['board'] },
}

export interface Session {
  token: string
  role: RoleName
  region: string | null
  can: Can[]
}

export class ApiError extends Error {
  readonly code: 'bad_request' | 'forbidden' | 'not_found' | 'signed_out'
  /** Position in the SQL text, when the problem has one. */
  readonly at: number | null
  constructor(code: ApiError['code'], message: string, at: number | null = null) {
    super(message)
    this.code = code
    this.at = at
  }
}

/** Where saved boards, imports and answered questions are kept. */
export interface Store {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  clear(): Promise<void>
}
export class MemoryStore implements Store {
  private readonly m = new Map<string, unknown>()
  get = async (k: string) => this.m.get(k)
  set = async (k: string, v: unknown) => void this.m.set(k, v)
  delete = async (k: string) => void this.m.delete(k)
  clear = async () => this.m.clear()
}

export type TableData = { columns: Answer['columns']; rows: Value[][]; total: number }
export interface RunResult {
  ask: Ask
  title: string
  charts: ChartKind[]
  points: Point[]
  roles: Role[]
  notes: string[]
  drivers: Drivers | null
  /** Recent run of the same number, for single figures. */
  spark: { day: string; value: number | null }[] | null
  table: TableData
  stats: Stats
}
export interface Stats {
  sql: string
  ms: number
  cached: boolean
  rowsRead: number
  tableRows: number
  segments: number
  skipped: number
  plan: Answer['plan']
  candidates: Answer['candidates']
}
export interface TileResult {
  id: string
  title: string
  charts: ChartKind[]
  points: Point[]
  notes: string[]
  spark: RunResult['spark']
  ms: number
  cached: boolean
  from: string
  error: string | null
}
export interface LiveStatus {
  running: boolean
  rate: number
  added: number
  changed: number
  rows: number
  today: string
  /** Orders in the last second. */
  perSecond: number
  /** Mean time to bring every stored total up to date with one batch. */
  upkeepMs: number
  batch: number
  rebuildMs: number
  kept: number
  dropped: number
  incident: { country: string; channel: string; from: string; to: string } | null
  full: boolean
  /** The stream stopped itself after an outage, so its effect can be looked at. */
  settled: boolean
}
export type Event = { type: 'live'; live: LiveStatus } | { type: 'data'; version: number } | { type: 'alerts'; count: number }

const MAX_LIVE = 600_000
const RATES = [500, 2500, 10000]
const OPTIONS: ImportOptions = { dateOrder: 'dmy', dedupe: true, tidy: true }

interface SavedImport {
  name: string
  title: string
  columns: { name: string; type: ColType }[]
  rows: (Value)[][]
  report: ImportReport
}
interface Imported {
  title: string
  report: ImportReport
}

/** Every request the product can make. The browser worker and the HTTP server both sit on top of this. */
export class Service {
  private db = new Database()
  private shop!: Shop
  private readonly sessions = new Map<string, Session>()
  private readonly imports = new Map<string, Imported>()
  private draft: { text: string; file: string } | null = null
  private readonly store: Store
  private readonly emit: (e: Event) => void
  private readonly newToken: () => string
  private readonly orders: number
  private live = { running: false, rate: 500, added: 0, changed: 0, incident: null as LiveStatus['incident'], upkeep: 0, batch: 0, owed: 0, window: [] as { t: number; n: number }[], lastStatus: 0, lastAlerts: 0, alertDay: 0, settled: false }
  private version = 0
  private pick = 0
  loadMs = 0

  constructor(opts: { store: Store; emit?: (e: Event) => void; token: () => string; orders?: number }) {
    this.store = opts.store
    this.emit = opts.emit ?? (() => {})
    this.newToken = opts.token
    this.orders = opts.orders ?? ORDERS
  }

  async boot(progress?: (share: number) => void): Promise<void> {
    const t0 = performance.now()
    this.db = new Database()
    this.shop = new Shop(7, PLANTED, this.orders)
    this.shop.load(this.db, progress)
    for (const v of VIEWS) this.db.addView(v)
    this.loadMs = performance.now() - t0
    this.imports.clear()
    this.live = { ...this.live, running: false, added: 0, changed: 0, incident: null, upkeep: 0, batch: 0, owed: 0, window: [], alertDay: 0, settled: false }
    const saved = (await this.store.get('imports')) as SavedImport[] | undefined
    for (const s of saved ?? []) {
      const t = new Table(s.name, s.columns)
      for (const r of s.rows) t.append(Object.fromEntries(s.columns.map((c, i) => [c.name, c.type === 'date' && typeof r[i] === 'string' ? parseIso(r[i] as string) : r[i]!])))
      this.db.add(t)
      this.imports.set(s.name, { title: s.title, report: s.report })
    }
  }

  /** The single way in: checks the session, then the input, then the role. */
  async call(method: string, input: unknown, token: string | null): Promise<unknown> {
    const p = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
    try {
      if (method === 'session.start') return this.start(p)
      const s = token ? this.sessions.get(token) : undefined
      if (!s) throw new ApiError('signed_out', 'Your session has ended. Choose a role to go back in.')
      return await this.route(method, p, s)
    } catch (e) {
      if (e instanceof ApiError) throw e
      if (e instanceof SqlError) throw new ApiError('bad_request', e.message, e.at)
      if (e instanceof Error) throw new ApiError('bad_request', e.message)
      throw e
    }
  }

  private start(p: Record<string, unknown>) {
    const role = p.role as RoleName
    if (!Object.hasOwn(ROLES, String(role))) throw new ApiError('bad_request', 'Choose one of the roles.')
    let region: string | null = null
    if (role === 'manager') {
      region = String(p.region ?? REGIONS[0])
      if (!(REGIONS as readonly string[]).includes(region)) throw new ApiError('bad_request', 'Choose one of the regions.')
    }
    const s: Session = { token: this.newToken(), role, region, can: ROLES[role].can }
    if (this.sessions.size > 500) this.sessions.delete(this.sessions.keys().next().value!)
    this.sessions.set(s.token, s)
    return { session: s, model: this.publicModel(this.model('shop', s)), datasets: this.datasets(s), live: this.status(), orders: this.db.tables.get('orders')!.rows, loadMs: this.loadMs }
  }

  private scope(s: Session): Scope {
    const imported = [...this.imports.keys()]
    return { region: s.region, hidden: s.can.includes('costs') ? [] : ['cost', 'unit_cost'], tables: s.can.includes('import') ? [] : imported }
  }
  private need(s: Session, c: Can): void {
    if (!s.can.includes(c)) throw new ApiError('forbidden', `A ${ROLES[s.role].label.toLowerCase()} can’t do this. Switch role to try it.`)
  }
  private model(dataset: unknown, s: Session): Model {
    if (dataset === undefined || dataset === 'shop') {
      const m = shopModel(this.db, this.scope(s).hidden, s.region)
      return m
    }
    const imp = this.imports.get(String(dataset))
    if (!imp || !s.can.includes('import')) throw new ApiError('not_found', 'That file isn’t loaded any more.')
    return importModel(this.db, String(dataset), imp.title)
  }
  private publicModel(m: Model) {
    return { ...m, metrics: m.metrics.map(({ words: _w, ...x }) => x), dims: m.dims.map(({ words: _w, ...x }) => x) }
  }
  private datasets(s: Session) {
    return [{ id: 'shop', title: 'Harbour & Fen', rows: this.db.tables.get('orders')!.rows }, ...(s.can.includes('import') ? [...this.imports].map(([id, i]) => ({ id, title: i.title, rows: this.db.tables.get(id)!.rows })) : [])]
  }

  private async route(method: string, p: Record<string, unknown>, s: Session): Promise<unknown> {
    const scope = this.scope(s)
    switch (method) {
      case 'model':
        return this.publicModel(this.model(p.dataset, s))
      case 'datasets':
        return this.datasets(s)
      case 'ask': {
        if (typeof p.q !== 'string') throw new ApiError('bad_request', 'Type a question.')
        const m = this.model(p.dataset, s), choices = checkChoices(p.choices)
        const parsed: Parsed = parseQuestion(p.q, m, choices)
        return { parsed, result: parsed.ok ? this.answer(parsed.ask, m, scope) : null }
      }
      case 'run': {
        const m = this.model(p.dataset, s)
        return this.answer(checkAsk(p.ask, m), m, scope)
      }
      case 'sql': {
        if (typeof p.sql !== 'string') throw new ApiError('bad_request', 'Write a query first.')
        const a = this.db.query(p.sql, { scope, maxRows: 1000, useCache: p.fresh !== true, ...(typeof p.force === 'string' ? { force: p.force } : {}) })
        return { table: { columns: a.columns, rows: a.rows, total: a.total }, stats: this.stats(a) }
      }
      case 'board':
        return this.board(p, s)
      case 'board.get': {
        const m = this.model('shop', s), saved = await this.store.get(`board:${s.role}:${s.region ?? ''}`)
        try {
          if (saved) return checkBoard(saved, m)
        } catch {
          // A board saved by an older version: fall back to the standard one.
        }
        return defaultBoard(s.region !== null)
      }
      case 'board.save': {
        this.need(s, 'board')
        const b = checkBoard(p.board, this.model('shop', s))
        await this.store.set(`board:${s.role}:${s.region ?? ''}`, b)
        return b
      }
      case 'board.reset':
        this.need(s, 'board')
        await this.store.delete(`board:${s.role}:${s.region ?? ''}`)
        return defaultBoard(s.region !== null)
      case 'alerts':
        return this.alerts(s)
      case 'alert': {
        const a = this.findAll(s).find((x) => x.id === p.id)
        if (!a) throw new ApiError('not_found', 'That alert has cleared.')
        return { alert: a, drivers: alertDrivers(this.db, scope, this.model('shop', s), a) }
      }
      case 'alert.mark': {
        const key = `seen:${s.role}:${s.region ?? ''}`, seen = new Set(((await this.store.get(key)) as string[] | undefined) ?? [])
        if (typeof p.id !== 'string' || p.id.length > 200) throw new ApiError('bad_request', 'Which alert?')
        if (p.seen === false) seen.delete(p.id)
        else seen.add(p.id)
        await this.store.set(key, [...seen].slice(-200))
        return this.alerts(s)
      }
      case 'overview':
        return this.overview(s)
      case 'view.set': {
        this.need(s, 'views')
        const v = this.db.views.get(String(p.name))
        if (!v) throw new ApiError('not_found', 'There are no stored totals with that name.')
        v.on = p.on === true
        this.db.clearCache()
        return this.overview(s)
      }
      case 'live.start': {
        this.need(s, 'live')
        if (!RATES.includes(p.rate as number)) throw new ApiError('bad_request', 'Choose one of the speeds.')
        this.live.running = this.live.added < MAX_LIVE
        this.live.rate = p.rate as number
        this.live.settled = false
        this.live.window = []
        return this.status()
      }
      case 'live.stop':
        this.need(s, 'live')
        this.live.running = false
        this.live.window = []
        return this.status()
      case 'live.status':
        return this.status()
      case 'live.break': {
        this.need(s, 'live')
        if (!COUNTRIES.some((c) => c.name === p.country) || !(CHANNELS as readonly string[]).includes(String(p.channel))) throw new ApiError('bad_request', 'Choose a country and a channel.')
        const from = this.shop.today + 1, i: Incident = { kind: 'outage', from, to: from + 2, country: String(p.country), channel: String(p.channel), strength: 0.97 }
        this.shop.incidents.push(i)
        this.live.incident = { country: i.country!, channel: i.channel!, from: iso(from), to: iso(i.to) }
        // Slow enough to watch; the stream stops by itself once the outage is over.
        this.live.rate = RATES[0]!
        this.live.running = this.live.added < MAX_LIVE
        this.live.settled = false
        return this.status()
      }
      case 'import.preview': {
        this.need(s, 'import')
        const text = p.sample === true ? messyCsv() : p.text
        const file = p.sample === true ? 'Support tickets (messy sample).csv' : String(p.file ?? 'data.csv').slice(0, 120)
        if (typeof text !== 'string' || !text) throw new ApiError('bad_request', 'That file is empty.')
        this.draft = { text, file }
        return importCsv(text, file, importOptions(p.options), new Set(this.db.tables.keys())).report
      }
      case 'import.save': {
        this.need(s, 'import')
        if (!this.draft) throw new ApiError('bad_request', 'Choose a file first.')
        const { table, report } = importCsv(this.draft.text, this.draft.file, importOptions(p.options), new Set(this.db.tables.keys()))
        this.db.add(table)
        this.imports.set(table.name, { title: this.draft.file.replace(/\.[^.]+$/, ''), report })
        this.draft = null
        await this.saveImports()
        return { id: table.name, datasets: this.datasets(s) }
      }
      case 'import.drop':
        this.need(s, 'import')
        if (this.imports.delete(String(p.id))) this.db.drop(String(p.id))
        await this.saveImports()
        return this.datasets(s)
      case 'reset':
        this.need(s, 'live')
        await this.store.clear()
        await this.boot()
        this.version++
        this.emit({ type: 'live', live: this.status() })
        this.emit({ type: 'data', version: this.version })
        return { ok: true }
      default:
        throw new ApiError('not_found', `There is no request called ${method}.`)
    }
  }

  private async saveImports(): Promise<void> {
    const out: SavedImport[] = [...this.imports].map(([name, i]) => {
      const t = this.db.tables.get(name)!
      return { name, title: i.title, report: i.report, columns: t.columns.map((c) => ({ name: c.name, type: c.type })), rows: Array.from({ length: t.rows }, (_, r) => t.columns.map((c) => {
        const raw = c.getRaw(r)
        return raw === null ? null : c.external(raw)
      })) }
    })
    await this.store.set('imports', out)
  }

  private stats(a: Answer): Stats {
    return { sql: a.sql, ms: a.ms, cached: a.cached, rowsRead: a.rowsRead, tableRows: this.db.tables.get('orders')!.rows, segments: a.segments, skipped: a.skipped, plan: a.plan, candidates: a.candidates }
  }

  /** A single figure is shown with its own history. */
  private spark(ask: Ask, m: Model, scope: Scope): RunResult['spark'] {
    if (ask.dims.length || !m.date) return null
    const range = resolveTime(ask.time, m), days = range.to - range.from
    const t: Ask = { ...ask, dims: ['time'], grain: days > 120 ? 'month' : 'day', compare: null, calc: null, why: false }
    const c = compile(t, m), rows = shape(this.db.run(c.q, { scope }), c, t).map((p) => ({ day: p.keys[0]!, value: p.values[0] ?? null }))
    return rows.length < 3 ? null : rows
  }

  private answer(ask: Ask, m: Model, scope: Scope): RunResult {
    const c = compile(ask, m)
    const a = this.db.run(c.q, { scope })
    const points = shape(a, c, ask)
    const spark = this.spark(ask, m, scope)
    return {
      ask, title: title(ask, m), charts: chartsFor(ask, m, points.length), points, roles: c.roles, notes: c.notes.filter((n) => !n.startsWith('Showing at most') || points.length >= (c.q.limit ?? 0)),
      drivers: ask.why ? whyFor(this.db, scope, m, ask) : null, spark,
      table: { columns: a.columns, rows: a.rows.slice(0, 1000), total: a.total }, stats: this.stats(a),
    }
  }

  private board(p: Record<string, unknown>, s: Session): { tiles: TileResult[]; ms: number; range: { first: string; last: string } } {
    const m = this.model('shop', s), scope = this.scope(s)
    const b: Board = checkBoard({ tiles: p.tiles }, m)
    // Reuse the question checks for the filters.
    const filters: Filter[] = checkAsk({ metrics: [m.metrics[0]!.id], filters: p.filters ?? [] }, m).filters
    const r = p.range as { from?: unknown; to?: unknown } | null | undefined
    const range = r && typeof r.from === 'string' && typeof r.to === 'string' && parseIso(r.from) !== null && parseIso(r.to) !== null ? { from: r.from, to: r.to } : null
    const t0 = performance.now()
    const tiles = b.tiles.map((t): TileResult => {
      const ask = scoped(t.ask, filters, range)
      try {
        const c = compile(ask, m), a = this.db.run(c.q, { scope }), points = shape(a, c, ask)
        return { id: t.id, title: title({ ...t.ask, time: range ? null : t.ask.time }, m), charts: chartsFor(ask, m, points.length), points, notes: c.notes, spark: this.spark(ask, m, scope), ms: a.ms, cached: a.cached, from: a.candidates.find((x) => x.chosen)?.name ?? '', error: null }
      } catch (e) {
        return { id: t.id, title: title(t.ask, m), charts: ['table'], points: [], notes: [], spark: null, ms: 0, cached: false, from: '', error: e instanceof Error ? e.message : 'This tile could not be worked out.' }
      }
    })
    return { tiles, ms: performance.now() - t0, range: { first: iso(m.first), last: iso(m.today) } }
  }

  /** Today is still filling up while orders arrive, so it is not judged yet. */
  private lastFull(): number {
    return this.shop.today === LAST_DAY ? LAST_DAY : this.shop.today - 1
  }
  private findAll(s: Session): Alert[] {
    return findAlerts(this.db, this.scope(s), this.model('shop', s), this.lastFull())
  }
  private async alerts(s: Session) {
    const seen = new Set(((await this.store.get(`seen:${s.role}:${s.region ?? ''}`)) as string[] | undefined) ?? [])
    const t0 = performance.now(), list = this.findAll(s).map((a) => ({ ...a, seen: seen.has(a.id) }))
    return { alerts: list, checkedTo: iso(this.lastFull()), ms: performance.now() - t0 }
  }

  private overview(s: Session) {
    const scope = this.scope(s)
    const plain = (t: Table) => t.columns.reduce((a, c) => a + t.rows * (c.dict ? 16 : 8), 0)
    const st = this.db.cacheStats
    return {
      tables: [...this.db.tables.values()].filter((t) => !scope.tables!.includes(t.name)).map((t) => ({
        name: t.name, title: this.imports.get(t.name)?.title ?? null, imported: this.imports.has(t.name), rows: t.rows, bytes: t.bytes(), plainBytes: plain(t), report: this.imports.get(t.name)?.report ?? null,
        columns: t.columns.filter((c) => !scope.hidden.includes(c.name)).map((c) => ({ name: c.name, type: c.type, bytes: c.bytes(), distinct: c.distinct(), encodings: c.encodings() })),
      })),
      views: [...this.db.views.values()].map((v) => ({ name: v.def.name, on: v.on, rows: v.table.rows, bytes: v.table.bytes(), keys: v.keyNames, sums: v.def.sums.filter((x) => !scope.hidden.includes(x)), buildMs: v.buildMs, lastMs: v.lastMs, lastRows: v.lastRows })),
      cache: { size: this.db.cacheSize, ...st },
      loadMs: this.loadMs,
    }
  }

  private status(): LiveStatus {
    const l = this.live, now = performance.now()
    const recent = l.window.filter((w) => now - w.t < 1000)
    return {
      running: l.running, rate: l.rate, added: l.added, changed: l.changed, rows: this.db.tables.get('orders')!.rows, today: iso(this.shop.today), perSecond: recent.reduce((a, w) => a + w.n, 0),
      upkeepMs: l.upkeep, batch: l.batch, rebuildMs: [...this.db.views.values()].reduce((a, v) => a + v.buildMs, 0), kept: this.db.cacheStats.kept, dropped: this.db.cacheStats.dropped, incident: l.incident, full: l.added >= MAX_LIVE, settled: l.settled,
    }
  }

  /** Called by the host about ten times a second. `dt` is the time since the last call. */
  tick(dt: number): void {
    const l = this.live
    if (!l.running) return
    const now = performance.now(), t = this.db.tables.get('orders')!
    // After a pause, don't try to catch up in one go.
    l.owed = Math.min(l.owed + (l.rate * dt) / 1000, l.rate / 2)
    const n = Math.min(Math.floor(l.owed), MAX_LIVE - l.added)
    if (n > 0) {
      l.owed -= n
      const rows = this.shop.live(n, t.columns.map((c) => c.name), t.columns.map((c) => c.type))
      const views = [...this.db.views.values()]
      this.db.insert('orders', rows)
      let upkeep = views.reduce((a, v) => a + v.lastMs, 0)
      // A few earlier orders come back as refunds, so stored totals must also take values out.
      const edits: { row: number; set: { refunded: number; refund_amount: number } }[] = []
      for (let i = 0; i < Math.ceil(n * 0.01); i++) {
        const row = t.rows - 1 - (this.pick = (this.pick + 7919) % Math.min(20011, t.rows))
        if (row >= 0 && t.col('refunded')!.getRaw(row) === 0 && !edits.some((e) => e.row === row)) edits.push({ row, set: { refunded: 1, refund_amount: t.col('revenue')!.getRaw(row)! / 100 } })
      }
      if (edits.length) {
        this.db.update('orders', edits)
        upkeep += views.reduce((a, v) => a + v.lastMs, 0)
      }
      l.added += n
      l.changed += edits.length
      l.batch = n
      l.upkeep = l.upkeep ? l.upkeep * 0.8 + upkeep * 0.2 : upkeep
      l.window.push({ t: now, n })
      l.window = l.window.filter((w) => now - w.t < 1500)
      this.version++
    }
    if (l.incident && iso(this.shop.today) > l.incident.to) {
      l.incident = null
      l.running = false
      l.settled = true
      this.emit({ type: 'alerts', count: 0 })
    }
    if (l.added >= MAX_LIVE) l.running = false
    if (now - l.lastStatus > 220 || !l.running) {
      l.lastStatus = now
      this.emit({ type: 'live', live: this.status() })
      this.emit({ type: 'data', version: this.version })
    }
    if (now - l.lastAlerts > 1200 && this.shop.today !== l.alertDay) {
      l.lastAlerts = now
      l.alertDay = this.shop.today
      this.emit({ type: 'alerts', count: 0 })
      t.compact()
    }
  }
  get liveRunning(): boolean {
    return this.live.running
  }
}

function checkChoices(x: unknown): Choices {
  if (typeof x !== 'object' || x === null) return {}
  return Object.fromEntries(Object.entries(x).filter(([k, v]) => k.length <= 80 && typeof v === 'string' && v.length <= 80).slice(0, 30)) as Choices
}
function importOptions(x: unknown): ImportOptions {
  const o = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>
  return { dateOrder: o.dateOrder === 'mdy' ? 'mdy' : OPTIONS.dateOrder, dedupe: o.dedupe !== false, tidy: o.tidy !== false }
}
