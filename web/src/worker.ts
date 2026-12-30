import { nameFor } from '../../core/region.ts'
import { ApiError, Service, type Event, type Store } from '../../core/service.ts'

/** The backend, running in the visitor's browser. Same Service class as the Node server. */
type In = { id: number; method: string; input: unknown; token: string | null }
export type Out = { kind: 'progress'; share: number } | { kind: 'ready' } | { kind: 'failed'; message: string } | { kind: 'event'; event: Event } | { kind: 'reply'; id: number; ok: true; data: unknown } | { kind: 'reply'; id: number; ok: false; code: string; message: string; at: number | null }

const post = (m: Out) => postMessage(m)

/** IndexedDB, falling back to memory where the browser blocks it (some private windows do). */
class IdbStore implements Store {
  private readonly memory = new Map<string, unknown>()
  private readonly db = new Promise<IDBDatabase | null>((ok) => {
    try {
      const r = indexedDB.open(nameFor('querykite'), 1)
      r.onupgradeneeded = () => r.result.createObjectStore('kv')
      r.onsuccess = () => ok(r.result)
      r.onerror = () => ok(null)
      r.onblocked = () => ok(null)
    } catch {
      ok(null)
    }
  })
  private async run<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest, other: () => T): Promise<T> {
    const db = await this.db
    if (!db) return other()
    return new Promise((ok, no) => {
      const t = db.transaction('kv', mode), r = f(t.objectStore('kv'))
      t.oncomplete = () => ok(r.result as T)
      t.onerror = () => no(new Error('This browser would not save that. Its storage may be full.'))
      t.onabort = () => no(new Error('This browser would not save that. Its storage may be full.'))
    })
  }
  get = (k: string) => this.run<unknown>('readonly', (s) => s.get(k), () => this.memory.get(k))
  set = async (k: string, v: unknown) => void (await this.run<unknown>('readwrite', (s) => s.put(v, k), () => this.memory.set(k, v)))
  delete = async (k: string) => void (await this.run<unknown>('readwrite', (s) => s.delete(k), () => this.memory.delete(k)))
  clear = async () => void (await this.run<unknown>('readwrite', (s) => s.clear(), () => this.memory.clear()))
}

let n = 0
const service = new Service({ store: new IdbStore(), token: () => `local-${++n}`, emit: (event) => post({ kind: 'event', event }) })
const ready = service.boot((share) => post({ kind: 'progress', share })).then(
  () => post({ kind: 'ready' }),
  (e: unknown) => post({ kind: 'failed', message: e instanceof Error ? e.message : 'The demo could not start.' }),
)

// One request at a time, in order, as they were sent.
let queue: Promise<unknown> = ready
onmessage = (m: MessageEvent<In>) => {
  const { id, method, input, token } = m.data
  queue = queue.then(async () => {
    try {
      post({ kind: 'reply', id, ok: true, data: await service.call(method, input, token) })
    } catch (e) {
      const x = e instanceof ApiError ? e : null
      post({ kind: 'reply', id, ok: false, code: x?.code ?? 'server', message: e instanceof Error ? e.message : 'Something went wrong.', at: x?.at ?? null })
    }
  })
}

let last = performance.now()
setInterval(() => {
  const now = performance.now()
  service.tick(now - last)
  last = now
}, 100)
