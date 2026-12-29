import { rng } from './rng.ts'

/** A made-up, deliberately messy export for trying the import. */
export function messyCsv(): string {
  const r = rng(42), pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
  const cities = ['Leeds', 'Porto', 'Ghent', 'Lyon', 'Graz', 'Turku'], plans = ['Starter', 'Team', 'Business']
  const out = ['Ticket ID;Opened;City;Plan;Minutes to reply;Value (€);Solved']
  const lines: string[] = []
  for (let i = 0; i < 1800; i++) {
    const d = new Date(Date.UTC(2026, Math.floor(r() * 10), 1 + Math.floor(r() * 28)))
    let city = pick(cities)
    if (r() < 0.05) city = r() < 0.5 ? city.toLowerCase() : `${city.toUpperCase()} `
    const plan = pick(plans)
    const mins = r() < 0.002 ? 99999 : Math.round(8 + r() ** 3 * 400 + (plan === 'Starter' ? 60 : 0))
    const value = (20 + r() ** 2 * 900).toFixed(2).replace('.', ',')
    const day = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`
    lines.push([`T-${10000 + i}`, r() < 0.004 ? 'last week' : day, city, r() < 0.03 ? '' : plan, r() < 0.02 ? 'n/a' : mins, r() < 0.01 ? 'tbc' : value, r() < 0.87 ? 'yes' : 'no'].join(';'))
  }
  for (let i = 0; i < 24; i++) lines.splice(Math.floor(r() * lines.length), 0, lines[Math.floor(r() * lines.length)]!)
  return [...out, ...lines].join('\n')
}
