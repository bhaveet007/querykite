import { region } from '../../core/region.ts'
import type { Format } from '../../core/semantic/model.ts'
import type { ViewModel } from './api.ts'
import type { Unit } from '../../core/engine/dates.ts'

const nf = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat(region.locale, o)
const whole = nf({ maximumFractionDigits: 0 }), one = nf({ maximumFractionDigits: 1 }), two = nf({ maximumFractionDigits: 2 })
const fixed2 = nf({ minimumFractionDigits: region.digits, maximumFractionDigits: region.digits })
export const count = (n: number) => whole.format(n)

export function compact(n: number): string {
  const a = Math.abs(n)
  const put = (x: number, s: string) => (Math.abs(x) >= 100 ? whole.format(x) : Math.abs(x) >= 10 ? one.format(x) : two.format(x)) + s
  return a >= 999_500_000_000 ? put(n / 1e12, 'T') : a >= 999_500_000 ? put(n / 1e9, 'B') : a >= 999_500 ? put(n / 1e6, 'M') : a >= 9_995 ? put(n / 1e3, 'K') : a >= 100 || Number.isInteger(n) ? whole.format(n) : two.format(n)
}
/** Short form for marks and axes. */
export function short(v: number | null, f: Format): string {
  if (v === null) return '–'
  switch (f) {
    case 'money': return `${v < 0 ? '−' : ''}${region.symbol}${compact(Math.abs(v))}`
    case 'percent': return `${Math.abs(v) < 0.1 ? one.format(v * 100) : one.format(v * 100)}%`
    case 'days': return `${one.format(v)} d`
    case 'points': return two.format(v)
    default: return compact(v)
  }
}
/** Full precision, for tooltips and tables. */
export function full(v: number | null, f: Format): string {
  if (v === null) return 'No data'
  switch (f) {
    case 'money': return `${v < 0 ? '−' : ''}${region.symbol}${Math.abs(v) >= 1000 || !region.digits ? whole.format(Math.abs(v)) : fixed2.format(Math.abs(v))}`
    case 'percent': return `${two.format(v * 100)}%`
    case 'days': return `${two.format(v)} days`
    case 'points': return `${two.format(v)} of 5`
    case 'count': return whole.format(v)
    default: return two.format(v)
  }
}
export function change(now: number | null, was: number | null): string | null {
  if (now === null || was === null || was === 0) return null
  const c = (now - was) / Math.abs(was)
  if (Math.abs(c) >= 2) return `${one.format(1 + c)}×`
  return `${c > 0 ? '+' : c < 0 ? '−' : ''}${one.format(Math.abs(c * 100))}%`
}
export const ms = (n: number) => (n < 0.1 ? 'under 0.1 ms' : n < 10 ? `${n.toFixed(1)} ms` : `${Math.round(n)} ms`)
export const bytes = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export function dateLabel(iso: string, grain: Unit, long = false): string {
  const [y, m, d] = iso.split('-') as [string, string, string]
  const mon = MONTHS[+m - 1]
  if (grain === 'year') return y
  if (grain === 'quarter') return `Q${Math.floor((+m - 1) / 3) + 1} ${y}`
  if (grain === 'month') return long ? `${mon} ${y}` : `${mon} ${y.slice(2)}`
  if (grain === 'week') return `${long ? 'Week of ' : ''}${+d} ${mon}${long ? ` ${y}` : ''}`
  if (long) return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${iso}T00:00:00Z`).getUTCDay()]} ${+d} ${mon} ${y}`
  return `${+d} ${mon}`
}
export function keyLabel(m: ViewModel, dim: string, key: string, grain: Unit, long = false): string {
  if (dim === 'time') return dateLabel(key, grain, long)
  return m.dims.find((d) => d.id === dim)?.names?.[key] ?? key
}
