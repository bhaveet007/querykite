import { region } from '../../core/region.ts'
import type { Board, Tile } from '../../core/boards.ts'
import type { Ask, Filter } from '../../core/semantic/ask.ts'
import type { ChartKind } from '../../core/semantic/compile.ts'

/** What a link carries. Only questions about the sample shop go in; nothing from an imported file ever does. */
export interface AskLink {
  q?: string
  a?: Ask
  k?: ChartKind | null
}
export interface BoardLink {
  f?: Filter[]
  r?: { from: string; to: string } | null
  t?: Tile[]
}
export function pack(x: AskLink | BoardLink): string {
  const bytes = new TextEncoder().encode(JSON.stringify(x))
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
export function unpack<T extends object>(s: string | null): T | null {
  if (!s || s.length > 12000) return null
  try {
    const raw = atob(s.replaceAll('-', '+').replaceAll('_', '/'))
    const x: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))))
    // Contents are checked field by field by the core before use.
    return typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as T) : null
  } catch {
    return null
  }
}
export const linked = () => new URLSearchParams(location.search).get('s')
export type { Board }

/** Set when the site is served from a subfolder; empty at the root of a domain. */
export const base = import.meta.env.BASE_URL.replace(/\/$/, '')
/** The page address without the subfolder. */
export const here = () => location.pathname.slice(base.length)
/** Links carry the sender's country, because the shop's countries and prices depend on it. */
export const HOME = region.code
