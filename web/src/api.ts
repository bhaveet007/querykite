import type { ImportReport, ImportOptions } from '../../core/data/csv.ts'
import type { Alert, Drivers } from '../../core/insight.ts'
import type { Board, Tile } from '../../core/boards.ts'
import type { Can, Event, LiveStatus, RoleName, RunResult, Session, Stats, TableData, TileResult } from '../../core/service.ts'
import type { Ask, Filter } from '../../core/semantic/ask.ts'
import type { Dimension, Metric, Model } from '../../core/semantic/model.ts'
import type { Choices, Parsed } from '../../core/semantic/parse.ts'
import type { Out } from './worker.ts'
import { workerName } from '../../core/region.ts'

export type ViewModel = Omit<Model, 'metrics' | 'dims'> & { metrics: Omit<Metric, 'words'>[]; dims: Omit<Dimension, 'words'>[] }
export interface Dataset {
  id: string
  title: string
  rows: number
}
export interface Overview {
  tables: { name: string; title: string | null; imported: boolean; rows: number; bytes: number; plainBytes: number; report: ImportReport | null; columns: { name: string; type: string; bytes: number; distinct: number; encodings: Record<string, number> }[] }[]
  views: { name: string; on: boolean; rows: number; bytes: number; keys: string[]; sums: string[]; buildMs: number; lastMs: number; lastRows: number }[]
  cache: { size: number; hits: number; misses: number; kept: number; dropped: number }
  loadMs: number
}
export type SeenAlert = Alert & { seen: boolean }
export interface AlertList {
  alerts: SeenAlert[]
  checkedTo: string
  ms: number
}

interface Methods {
  'session.start': [{ role: RoleName; region?: string }, { session: Session; model: ViewModel; datasets: Dataset[]; live: LiveStatus; orders: number; loadMs: number }]
  model: [{ dataset: string }, ViewModel]
  datasets: [Record<string, never>, Dataset[]]
  ask: [{ q: string; dataset: string; choices: Choices }, { parsed: Parsed; result: RunResult | null }]
  run: [{ ask: Ask; dataset: string }, RunResult]
  sql: [{ sql: string; force?: string; fresh?: boolean }, { table: TableData; stats: Stats }]
  board: [{ tiles: Tile[]; filters: Filter[]; range: { from: string; to: string } | null }, { tiles: TileResult[]; ms: number; range: { first: string; last: string } }]
  'board.get': [Record<string, never>, Board]
  'board.save': [{ board: Board }, Board]
  'board.reset': [Record<string, never>, Board]
  alerts: [Record<string, never>, AlertList]
  alert: [{ id: string }, { alert: Alert; drivers: Drivers }]
  'alert.mark': [{ id: string; seen: boolean }, AlertList]
  overview: [Record<string, never>, Overview]
  'view.set': [{ name: string; on: boolean }, Overview]
  'live.start': [{ rate: number }, LiveStatus]
  'live.stop': [Record<string, never>, LiveStatus]
  'live.break': [{ country: string; channel: string }, LiveStatus]
  'import.preview': [{ text?: string; file?: string; sample?: boolean; options?: ImportOptions }, ImportReport]
  'import.save': [{ options: ImportOptions }, { id: string; datasets: Dataset[] }]
  'import.drop': [{ id: string }, Dataset[]]
  reset: [Record<string, never>, { ok: true }]
}
export type { Can, Event, LiveStatus, RoleName, RunResult, Session, Stats, TableData, TileResult }

export class CallError extends Error {
  readonly code: string
  readonly at: number | null
  constructor(code: string, message: string, at: number | null) {
    super(message)
    this.code = code
    this.at = at
  }
}

type Boot = { state: 'loading'; share: number } | { state: 'ready' } | { state: 'failed'; message: string }
interface Transport {
  send(method: string, input: unknown, token: string | null): Promise<unknown>
}

let boot: Boot = { state: 'loading', share: 0 }
const bootSubs = new Set<() => void>(), eventSubs = new Set<(e: Event) => void>()
const setBoot = (b: Boot) => {
  boot = b
  bootSubs.forEach((f) => f())
}
export const getBoot = () => boot
export const onBoot = (f: () => void) => {
  bootSubs.add(f)
  return () => void bootSubs.delete(f)
}
export const onEvent = (f: (e: Event) => void) => {
  eventSubs.add(f)
  return () => void eventSubs.delete(f)
}

function inBrowser(): Transport {
  const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: workerName('querykite') })
  const waiting = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>()
  let next = 1
  w.onmessage = ({ data: m }: MessageEvent<Out>) => {
    if (m.kind === 'progress') setBoot({ state: 'loading', share: m.share })
    else if (m.kind === 'ready') setBoot({ state: 'ready' })
    else if (m.kind === 'failed') setBoot({ state: 'failed', message: m.message })
    else if (m.kind === 'event') eventSubs.forEach((f) => f(m.event))
    else {
      const p = waiting.get(m.id)
      waiting.delete(m.id)
      if (m.ok) p?.ok(m.data)
      else p?.no(new CallError(m.code, m.message, m.at))
    }
  }
  w.onerror = () => {
    setBoot({ state: 'failed', message: 'The query engine could not start in this browser.' })
    waiting.forEach((p) => p.no(new CallError('server', 'The query engine stopped. Reload the page.', null)))
    waiting.clear()
  }
  return { send: (method, input, token) => new Promise((ok, no) => {
    waiting.set(next, { ok, no })
    w.postMessage({ id: next++, method, input, token })
  }) }
}

/** Used when built with VITE_API_URL, to talk to the Node server instead. */
function overHttp(url: string): Transport {
  void fetch(`${url}/healthz`).then((r) => setBoot(r.ok ? { state: 'ready' } : { state: 'failed', message: 'The server is not ready.' }), () => setBoot({ state: 'failed', message: 'The server can’t be reached.' }))
  const es = new EventSource(`${url}/api/events`)
  for (const t of ['live', 'data', 'alerts']) es.addEventListener(t, (m) => eventSubs.forEach((f) => f(JSON.parse((m as MessageEvent<string>).data) as Event)))
  return { async send(method, input, token) {
    const r = await fetch(`${url}/api/${method}`, { method: 'POST', body: JSON.stringify(input), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } }).catch(() => {
      throw new CallError('offline', 'The server can’t be reached. Check your connection.', null)
    })
    const j = (await r.json()) as { error?: { code: string; message: string; at?: number | null } }
    if (j.error) throw new CallError(j.error.code, j.error.message, j.error.at ?? null)
    return j
  } }
}

const remote = import.meta.env.VITE_API_URL as string | undefined
const transport = remote ? overHttp(remote) : inBrowser()
let token: string | null = null
export const setToken = (t: string | null) => void (token = t)
export const call = <M extends keyof Methods>(method: M, input: Methods[M][0]): Promise<Methods[M][1]> => transport.send(method, input, token) as Promise<Methods[M][1]>
