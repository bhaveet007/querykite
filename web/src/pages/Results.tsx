import type { Ask } from '../../../core/semantic/ask.ts'
import type { Drivers } from '../../../core/insight.ts'
import type { Stats, TableData, ViewModel } from '../api.ts'
import { count, full, ms } from '../format.ts'
import { useState } from 'react'

const WORDS = new Set('SELECT DISTINCT FROM WHERE GROUP BY HAVING ORDER LIMIT OFFSET AS AND OR NOT IN BETWEEN LIKE IS NULL CASE WHEN THEN ELSE END CAST JOIN INNER LEFT OUTER ON WITH OVER PARTITION ROWS UNBOUNDED PRECEDING FOLLOWING CURRENT ROW ASC DESC TRUE FALSE DATE'.split(' '))
const FNS = /^(SUM|COUNT|AVG|MIN|MAX|DATE_TRUNC|WEEKDAY|YEAR|MONTH|QUARTER|DAY|ROW_NUMBER|RANK|DENSE_RANK|LAG|LEAD|FIRST_VALUE|COALESCE|ROUND|ABS|LOWER|UPPER|LENGTH|NULLIF|FLOOR|CEIL)$/i
export function Sql({ text, bad }: { text: string; bad?: number | null }) {
  const out: React.ReactNode[] = []
  let last = 0
  for (const t of text.matchAll(/--[^\n]*|'(?:[^']|'')*'?|"[^"]*"?|[A-Za-z_]\w*|\d+(?:\.\d+)?/g)) {
    const w = t[0], cls = w.startsWith('--') ? 'c' : w[0] === "'" ? 's' : /^\d/.test(w) ? 'n' : WORDS.has(w.toUpperCase()) ? 'k' : FNS.test(w) ? 'f' : ''
    out.push(text.slice(last, t.index))
    const err = bad != null && bad >= t.index && bad < t.index + w.length
    out.push(cls || err ? <span key={t.index} className={`${cls}${err ? ' err' : ''}`}>{w}</span> : w)
    last = t.index + w.length
  }
  return <>{out}{text.slice(last)}</>
}

export function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return <button type="button" className="quiet" onClick={() => void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) }, () => {})}>{done ? 'Copied' : label}</button>
}

export function DataTable({ data, limit = 200 }: { data: TableData; limit?: number }) {
  const [n, setN] = useState(limit)
  const num = (t: string) => t === 'int' || t === 'float' || t === 'decimal'
  if (!data.rows.length) return <p className="empty">No rows match.</p>
  return (
    <>
      <div className="scroll" tabIndex={0} role="region" aria-label="Result table">
        <table className="data">
          <thead><tr>{data.columns.map((c, i) => <th key={i} className={num(c.type) ? 'num' : ''} scope="col">{c.name}</th>)}</tr></thead>
          <tbody>{data.rows.slice(0, n).map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} className={num(data.columns[j]!.type) ? 'num' : ''}>{v === null ? <span className="null">null</span> : typeof v === 'number' ? v.toLocaleString('en-GB', { maximumFractionDigits: 4 }) : String(v)}</td>)}</tr>)}</tbody>
        </table>
      </div>
      <p className="fine">{count(data.total)} {data.total === 1 ? 'row' : 'rows'}{data.rows.length < data.total ? `, first ${count(data.rows.length)} sent` : ''}. {n < data.rows.length && <button type="button" className="quiet" onClick={() => setN(n + 400)}>Show more</button>}</p>
    </>
  )
}

export function Cost({ s }: { s: Stats }) {
  const from = s.candidates.find((c) => c.chosen)
  return (
    <p className="cost">
      <b>{s.cached ? 'From cache' : ms(s.ms)}</b>
      <span>{s.cached ? 'nothing it depends on has changed' : `read ${count(s.rowsRead)} ${from?.kind === 'view' ? 'stored totals' : 'rows'}${from?.kind === 'view' ? ` instead of ${count(s.tableRows)} orders` : s.skipped ? `, skipped ${s.skipped} of ${s.segments} blocks` : ''}`}</span>
    </p>
  )
}

function Node({ n, depth }: { n: Stats['plan']; depth: number }) {
  return (
    <li>
      <div className="node">
        <p><b>{n.op}</b> {n.detail && <span className="mono">{n.detail}</span>}</p>
        <p className="node-n">{count(n.rows)} rows{n.est !== null && Math.round(n.est) !== n.rows ? <span> (expected {count(n.est)})</span> : ''}<span>{ms(n.ms)}</span></p>
        {n.notes.map((x) => <p key={x} className="node-note">{x}</p>)}
      </div>
      {n.children.length > 0 && <ul>{n.children.map((c, i) => <Node key={i} n={c} depth={depth + 1} />)}</ul>}
    </li>
  )
}
const VIEW: Record<string, string> = { daily_country: 'Daily totals by country', monthly_mix: 'Monthly totals by country, category and channel', monthly_product: 'Monthly totals by product' }
export const viewName = (s: string) => VIEW[s] ?? s
export function Plan({ s, onForce, forced }: { s: Stats; onForce?: (name: string | null) => void; forced?: string | null }) {
  const top = Math.max(...s.candidates.map((c) => c.cost ?? 0), 1)
  return (
    <div className="plan">
      <h4>Ways to answer, by estimated cost</h4>
      <ul className="ways">
        {s.candidates.map((c) => (
          <li key={c.name} className={c.chosen ? 'chosen' : c.cost === null ? 'off' : ''}>
            <p><b>{c.kind === 'view' ? viewName(c.name) : `The ${c.name} table`}</b> <span className="mono">{c.name}</span>{c.chosen && <em>{forced ? 'used, as you asked' : 'chosen'}</em>}</p>
            {c.cost !== null ? <p className="way"><i style={{ width: `${Math.max(1, (c.cost / top) * 100)}%` }} /><span>{count(c.cost)} units over {count(c.rows ?? 0)} rows</span></p> : <p className="node-note">Can’t be used: {c.why}.</p>}
            {onForce && c.cost !== null && !c.chosen && <button type="button" className="quiet" onClick={() => onForce(c.name)}>Run it this way</button>}
          </li>
        ))}
      </ul>
      {forced && onForce && <button type="button" className="quiet" onClick={() => onForce(null)}>Let the engine choose again</button>}
      <h4>What it did</h4>
      <ul className="tree"><Node n={s.plan} depth={0} /></ul>
      <p className="fine">One unit is about one value read. Row counts marked “expected” were estimated from a sample before running.</p>
    </div>
  )
}

/** Splits a change over each grouping. Bars grow left for a fall and right for a rise. */
export function DriverView({ d, model, onPick }: { d: Drivers; model: ViewModel; onPick?: (dim: string, value: string) => void }) {
  const m = model.metrics.find((x) => x.id === d.metric)!
  return (
    <div className="drivers">
      <p className="story">{d.story}</p>
      <div className="driver-sets">
        {d.sets.map((s, i) => {
          const top = Math.max(...s.rows.map((r) => Math.abs(r.delta)), 1e-9), both = s.rows.some((r) => r.delta < 0) && s.rows.some((r) => r.delta > 0), dim = model.dims.find((x) => x.id === s.dim)!
          return (
            <section key={s.dim} className={s.focus >= 0.18 && i === 0 ? 'lead' : ''}>
              <h4>By {s.label.toLowerCase()}{s.focus >= 0.18 && i === 0 && <em>stands out most</em>}</h4>
              <ul>
                {s.rows.map((r) => {
                  const raw = Object.entries(dim.names ?? {}).find(([, v]) => v === r.value)?.[0] ?? r.value
                  return (
                    <li key={r.value}>
                      {onPick ? <button type="button" className="link" onClick={() => onPick(s.dim, raw)}>{r.value}</button> : <span>{r.value}</span>}
                      <span className={both ? 'swing both' : 'swing'} title={`${full(r.before, m.format)} to ${full(r.now, m.format)}`}><i className={r.delta < 0 ? 'down' : 'up'} style={{ width: `${(Math.abs(r.delta) / top) * (both ? 50 : 100)}%` }} /></span>
                      <span className="num">{r.delta > 0 ? '+' : r.delta < 0 ? '−' : ''}{full(Math.abs(r.delta), m.format)}</span>
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </div>
    </div>
  )
}
export const whyTitle = (a: Ask) => a.why
