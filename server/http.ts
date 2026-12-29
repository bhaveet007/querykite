import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ApiError, MemoryStore, Service, type Event, type Store } from '../core/service.ts'

/** Keeps saved state in one JSON file, replaced whole so a crash can't leave half of it. */
class FileStore implements Store {
  private data: Record<string, unknown> | null = null
  private writing: Promise<void> = Promise.resolve()
  private readonly file: string
  constructor(file: string) {
    this.file = file
  }
  private async load() {
    this.data ??= await readFile(this.file, 'utf8').then((s) => JSON.parse(s) as Record<string, unknown>).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return {}
      throw e
    })
    return this.data
  }
  private save(): Promise<void> {
    this.writing = this.writing.catch(() => {}).then(async () => {
      await writeFile(`${this.file}.tmp`, JSON.stringify(this.data))
      await rename(`${this.file}.tmp`, this.file)
    })
    return this.writing
  }
  get = async (k: string) => (await this.load())[k]
  set = async (k: string, v: unknown) => {
    ;(await this.load())[k] = v
    await this.save()
  }
  delete = async (k: string) => {
    delete (await this.load())[k]
    await this.save()
  }
  clear = async () => {
    this.data = {}
    await this.save()
  }
}

const MAX_BODY = 40 * 1024 * 1024
const STATUS: Record<ApiError['code'], number> = { bad_request: 400, signed_out: 401, forbidden: 403, not_found: 404 }

async function body(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = []
  let size = 0
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length
    if (size > MAX_BODY) throw new ApiError('bad_request', 'That is too large to send.')
    parts.push(c)
  }
  if (!size) return {}
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new ApiError('bad_request', 'The request is not valid JSON.')
  }
}

export interface ServeOptions {
  port: number
  file?: string | null
  /** Web origin allowed to call this API from a browser. */
  origin?: string
  orders?: number
}

/** POST /api/<method> with a JSON body, and GET /api/events for a live stream of changes. */
export async function serve(opts: ServeOptions) {
  const listeners = new Set<ServerResponse>()
  const emit = (e: Event) => {
    for (const r of listeners) r.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
  }
  const service = new Service({ store: opts.file ? new FileStore(opts.file) : new MemoryStore(), emit, token: () => randomBytes(24).toString('base64url'), ...(opts.orders ? { orders: opts.orders } : {}) })
  await service.boot()

  const server = createServer((req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      res.end(JSON.stringify(data))
    }
    const go = async () => {
      if (opts.origin) {
        res.setHeader('access-control-allow-origin', opts.origin)
        res.setHeader('access-control-allow-headers', 'authorization, content-type')
        res.setHeader('vary', 'origin')
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/healthz') return send(200, { ok: true })
      if (url.pathname === '/api/events' && req.method === 'GET') {
        // Event streams carry only counts and the clock, never rows, so no session is needed.
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        res.write(': connected\n\n')
        listeners.add(res)
        res.on('close', () => listeners.delete(res))
        return
      }
      const method = /^\/api\/([a-z.]+)$/.exec(url.pathname)?.[1]
      if (!method || req.method !== 'POST') return send(404, { error: { code: 'not_found', message: 'Nothing here. Requests go to POST /api/<method>.' } })
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null
      send(200, await service.call(method, await body(req), token))
    }
    go().catch((e: unknown) => {
      if (e instanceof ApiError) return send(STATUS[e.code], { error: { code: e.code, message: e.message, at: e.at } })
      console.error(e)
      send(500, { error: { code: 'server', message: 'Something went wrong on the server.' } })
    })
  })
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    service.tick(now - last)
    last = now
  }, 100)
  const beat = setInterval(() => listeners.forEach((r) => r.write(': ping\n\n')), 20000)
  await new Promise<void>((ok, no) => server.once('error', no).listen(opts.port, '127.0.0.1', ok))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`, loadMs: service.loadMs, service,
    close: () => {
      clearInterval(timer)
      clearInterval(beat)
      listeners.forEach((r) => r.end())
      return new Promise<void>((ok) => {
        server.close(() => ok())
        server.closeAllConnections()
      })
    },
  }
}
