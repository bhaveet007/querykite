/** Dates are stored as whole days since 1970-01-01, so comparing and bucketing them is integer work. */
export type Unit = 'day' | 'week' | 'month' | 'quarter' | 'year'
export const UNITS: readonly Unit[] = ['day', 'week', 'month', 'quarter', 'year']

export function civil(day: number): { y: number; m: number; d: number } {
  const z = day + 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1
  const m = mp < 10 ? mp + 3 : mp - 9
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d }
}

export function fromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y
  const era = Math.floor(yy / 400)
  const yoe = yy - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

export function daysInMonth(y: number, m: number): number {
  return (m === 12 ? fromCivil(y + 1, 1, 1) : fromCivil(y, m + 1, 1)) - fromCivil(y, m, 1)
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')
export function iso(day: number): string {
  const c = civil(day)
  return `${pad(c.y, 4)}-${pad(c.m)}-${pad(c.d)}`
}

export function parseIso(s: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return null
  const y = +m[1]!, mo = +m[2]!, d = +m[3]!
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null
  return fromCivil(y, mo, d)
}

/** 0 = Sunday … 6 = Saturday, the same numbering SQLite's strftime('%w') uses. */
export const weekday = (day: number) => (((day + 4) % 7) + 7) % 7

function truncSlow(unit: Unit, day: number): number {
  if (unit === 'day') return day
  if (unit === 'week') return day - ((weekday(day) + 6) % 7)
  const c = civil(day)
  if (unit === 'month') return day - c.d + 1
  if (unit === 'quarter') return fromCivil(c.y, Math.floor((c.m - 1) / 3) * 3 + 1, 1)
  return fromCivil(c.y, 1, 1)
}

const SPAN = 40000
const memo = new Map<Unit, Int32Array>()
export function trunc(unit: Unit, day: number): number {
  if (unit === 'day') return day
  if (day < 0 || day >= SPAN || day !== (day | 0)) return truncSlow(unit, Math.floor(day))
  let t = memo.get(unit)
  if (!t) memo.set(unit, (t = new Int32Array(SPAN).fill(-1)))
  let v = t[day]!
  if (v === -1) t[day] = v = truncSlow(unit, day)
  return v
}

export function addUnits(day: number, unit: Unit, n: number): number {
  if (unit === 'day') return day + n
  if (unit === 'week') return day + 7 * n
  const months = unit === 'month' ? n : unit === 'quarter' ? 3 * n : 12 * n
  const c = civil(day)
  const t = c.y * 12 + (c.m - 1) + months
  const y = Math.floor(t / 12), m = (t % 12 + 12) % 12 + 1
  return fromCivil(y, m, Math.min(c.d, daysInMonth(y, m)))
}
