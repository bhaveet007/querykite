import { useEffect, useRef, useState } from 'react'
import { call, CallError, type Overview, type Stats, type TableData } from '../api.ts'
import { useApp } from '../ui.tsx'
import { Copy, Cost, DataTable, Plan, Sql } from './Results.tsx'

const EXAMPLES: [string, string][] = [
  ['Best product per region', `WITH ranked AS (
  SELECT orders.region, products.product, SUM(orders.revenue) AS revenue,
    RANK() OVER (PARTITION BY orders.region ORDER BY SUM(orders.revenue) DESC) AS place
  FROM orders
  JOIN products ON products.product_id = orders.product_id
  GROUP BY orders.region, products.product
)
SELECT region, product, revenue FROM ranked WHERE place = 1 ORDER BY revenue DESC`],
  ['Month-on-month growth', `SELECT DATE_TRUNC('month', ordered_on) AS month,
  SUM(revenue) AS revenue,
  SUM(revenue) / LAG(SUM(revenue)) OVER (ORDER BY DATE_TRUNC('month', ordered_on)) - 1 AS growth
FROM orders
GROUP BY month
ORDER BY month`],
  ['Customers who came back', `SELECT times, COUNT(*) AS customers
FROM (SELECT customer_id, COUNT(*) AS times FROM orders GROUP BY customer_id) AS c
WHERE times <= 12
GROUP BY times
ORDER BY times`],
  ['Late deliveries with bad ratings', `SELECT country, COUNT(*) AS orders, AVG(rating) AS rating
FROM orders
WHERE delivery_days >= 6 AND rating IS NOT NULL
GROUP BY country
HAVING COUNT(*) > 50
ORDER BY rating
LIMIT 8`],
]

export function SqlPage() {
  const app = useApp()
  const [sql, setSql] = useState(() => sessionStorage.getItem('qk-sql') ?? EXAMPLES[0]![1])
  const [res, setRes] = useState<{ table: TableData; stats: Stats } | null>(null), [err, setErr] = useState<{ message: string; at: number | null } | null>(null)
  const [force, setForce] = useState<string | null>(null), [busy, setBusy] = useState(false), [ov, setOv] = useState<Overview | null>(null), [tab, setTab] = useState<'rows' | 'plan'>('rows')
  const area = useRef<HTMLTextAreaElement>(null), under = useRef<HTMLPreElement>(null)
  const run = async (text = sql, f: string | null = null) => {
    setBusy(true)
    setForce(f)
    sessionStorage.setItem('qk-sql', text)
    try {
      setRes(await call('sql', { sql: text, ...(f ? { force: f } : {}) }))
      setErr(null)
    } catch (e) {
      setErr({ message: e instanceof Error ? e.message : 'That did not run.', at: e instanceof CallError ? e.at : null })
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void run()
    void call('overview', {}).then(setOv)
  }, [])
  const insert = (s: string) => {
    const el = area.current!, a = el.selectionStart, b = el.selectionEnd
    setSql(sql.slice(0, a) + s + sql.slice(b))
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + s.length, a + s.length) })
  }
  return (
    <main className="sqlpage">
      <header className="page-head"><h1>SQL</h1><p>Read-only queries on the same engine. {app.session.region ? `Whatever you write, only ${app.session.region} rows come back.` : 'Access rules apply underneath, whatever the query says.'}</p></header>
      <div className="sql-split">
        <div>
          <div className="editor">
            <pre ref={under} aria-hidden="true"><code><Sql text={sql} bad={err?.at ?? null} />{'\n'}</code></pre>
            <textarea ref={area} aria-label="SQL query" spellCheck={false} autoCapitalize="off" autoComplete="off" value={sql} rows={Math.min(22, Math.max(8, sql.split('\n').length + 1))} onChange={(e) => { setSql(e.target.value); setErr(null) }} onScroll={(e) => { under.current!.scrollTop = e.currentTarget.scrollTop; under.current!.scrollLeft = e.currentTarget.scrollLeft }} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void run() } }} />
          </div>
          <div className="acts bar-under">
            <button type="button" className="primary" disabled={busy} onClick={() => void run()}>Run <kbd>Ctrl Enter</kbd></button>
            <Copy text={sql} label="Copy" />
            <label className="choice"><span className="sr">Examples</span><select value="" onChange={(e) => { const x = EXAMPLES[+e.target.value]![1]; setSql(x); void run(x) }}><option value="" disabled>Examples</option>{EXAMPLES.map(([n], i) => <option key={n} value={i}>{n}</option>)}</select></label>
          </div>
          {err && <p className="problem" role="alert">{err.message}</p>}
          {res && !err && (
            <section className={busy ? 'plate busy' : 'plate'}>
              <div className="plate-head"><Cost s={res.stats} />
                <div className="tabs" role="tablist" aria-label="Result"><button type="button" role="tab" aria-selected={tab === 'rows'} onClick={() => setTab('rows')}>Rows</button><button type="button" role="tab" aria-selected={tab === 'plan'} onClick={() => setTab('plan')}>Plan</button></div>
              </div>
              {tab === 'rows' ? <DataTable data={res.table} /> : <Plan s={res.stats} forced={force} onForce={(f) => void run(sql, f)} />}
            </section>
          )}
        </div>
        <aside className="schema" aria-label="Tables">
          {ov && [...ov.tables].sort((a, b) => b.rows - a.rows).map((t) => <details key={t.name} open={t.name === 'orders'}><summary><b>{t.name}</b> <span>{t.rows.toLocaleString('en-GB')}</span></summary><ul>{t.columns.map((c) => <li key={c.name}><button type="button" onClick={() => insert(c.name)}>{c.name}</button><span>{c.type}</span></li>)}</ul></details>)}
          <details><summary><b>What works</b></summary><p>SELECT, DISTINCT, WITH, JOIN, LEFT JOIN, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, OFFSET, queries in FROM, CASE, CAST, IN, BETWEEN, LIKE, and OVER with ROW_NUMBER, RANK, DENSE_RANK, LAG, LEAD, FIRST_VALUE and all totals.</p><p>Not supported: UNION, queries inside WHERE, RIGHT and FULL joins, and anything that writes.</p></details>
        </aside>
      </div>
    </main>
  )
}
