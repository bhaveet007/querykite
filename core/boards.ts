import type { ChartKind } from './semantic/compile.ts'
import { checkAsk, emptyAsk, type Ask, type Filter } from './semantic/ask.ts'
import type { Model } from './semantic/model.ts'

export interface Tile {
  id: string
  ask: Ask
  kind: ChartKind | null
  /** Width in twelfths and height in rows. */
  w: number
  h: number
}
export interface Board {
  tiles: Tile[]
}
export const WIDTHS = [3, 4, 5, 6, 7, 8, 12] as const
const KINDS: ChartKind[] = ['stat', 'bars', 'columns', 'line', 'map', 'heat', 'scatter', 'table']

const ask = (x: Partial<Ask>): Ask => ({ ...emptyAsk(), ...x })
export function defaultBoard(regional: boolean): Board {
  return {
    tiles: [
      { id: 'where', ask: ask({ metrics: ['revenue'], dims: ['country'] }), kind: regional ? 'bars' : 'map', w: 5, h: 2 },
      { id: 'trend', ask: ask({ metrics: ['revenue'], dims: ['time', regional ? 'country' : 'region'], grain: 'month' }), kind: 'line', w: 7, h: 1 },
      { id: 'channel', ask: ask({ metrics: ['orders'], dims: ['channel'], calc: 'share' }), kind: 'bars', w: 4, h: 1 },
      { id: 'total', ask: ask({ metrics: ['revenue'], dims: [] }), kind: 'stat', w: 3, h: 1 },
      { id: 'category', ask: ask({ metrics: [regional ? 'net' : 'profit'], dims: ['category'] }), kind: 'bars', w: 4, h: 1 },
      { id: 'week', ask: ask({ metrics: ['orders'], dims: ['weekday'] }), kind: 'columns', w: 4, h: 1 },
      { id: 'refunds', ask: ask({ metrics: ['refund_rate'], dims: ['brand'], limit: 8, sort: 'most' }), kind: 'bars', w: 4, h: 1 },
    ],
  }
}

export function checkBoard(x: unknown, m: Model): Board {
  const tiles = (x as { tiles?: unknown })?.tiles
  if (!Array.isArray(tiles) || tiles.length > 16) throw new Error('That board can’t be read.')
  const ids = new Set<string>()
  return {
    tiles: tiles.map((t: Record<string, unknown>, i) => {
      let id = typeof t?.id === 'string' && /^[a-z0-9-]{1,24}$/.test(t.id) ? t.id : `t${i}`
      while (ids.has(id)) id = `${id}x`.slice(-24)
      ids.add(id)
      return {
        id, ask: checkAsk(t?.ask, m), kind: KINDS.includes(t?.kind as ChartKind) ? (t!.kind as ChartKind) : null,
        w: WIDTHS.includes(t?.w as 3) ? (t!.w as number) : 4, h: t?.h === 2 ? 2 : 1,
      }
    }),
  }
}

/**
 * Applies what is selected on the board to one tile. A tile is not filtered by its own grouping:
 * it keeps showing every bar so another can be picked, and highlights the chosen ones instead.
 */
export function scoped(a: Ask, filters: Filter[], range: { from: string; to: string } | null): Ask {
  const out = { ...a, filters: [...a.filters] }
  for (const f of filters) {
    if (a.dims.includes(f.dim)) continue
    const own = out.filters.findIndex((x) => x.dim === f.dim && !x.not && !f.not)
    if (own >= 0) {
      // The tile already narrows this: keep only what both allow.
      const both = out.filters[own]!.values.filter((v) => f.values.includes(v))
      out.filters[own] = { ...out.filters[own]!, values: both.length ? both : ['(none)'] }
    } else out.filters.push(f)
  }
  if (range) out.time = { k: 'abs', from: range.from, to: range.to }
  return out
}
