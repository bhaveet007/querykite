import { COUNTRIES } from '../../../core/data/world.ts'
import { useEffect, useState } from 'react'
import { emptyAsk } from '../../../core/semantic/ask.ts'
import type { Drivers } from '../../../core/insight.ts'
import { call, type SeenAlert } from '../api.ts'
import { useWidth } from '../chart/Chart.tsx'
import { ticks } from '../chart/layout.ts'
import { count, dateLabel } from '../format.ts'
import { HOME, pack } from '../share.ts'
import { Icon, useApp } from '../ui.tsx'
import { DriverView } from './Results.tsx'

export const OUTAGES = ([[10, 'App'], [5, 'Web'], [9, 'Web'], [10, 'Web']] as const).map(([i, channel]) => [COUNTRIES[i]!.name, channel] as const)
const days = (a: SeenAlert) => (a.from === a.to ? dateLabel(a.from, 'day', true) : `${dateLabel(a.from, 'day', true)} to ${dateLabel(a.to, 'day', true)}`)

export function AlertsPage() {
  const app = useApp(), list = app.alerts?.alerts ?? null
  const [id, setId] = useState<string | null>(null), [d, setD] = useState<Drivers | null>(null), [err, setErr] = useState<string | null>(null)
  const cur = list?.find((a) => a.id === id) ?? list?.[0] ?? null
  useEffect(() => {
    if (!cur) return
    let on = true
    setErr(null)
    call('alert', { id: cur.id }).then((r) => on && setD(r.drivers), (e: Error) => on && setErr(e.message))
    return () => void (on = false)
  }, [cur?.id, app.alerts?.checkedTo])
  const breakIt = (country: string, channel: string) => void call('live.break', { country, channel }).then((l) => { app.setLive(l); app.did('break'); app.toast(`${country}’s ${channel.toLowerCase()} checkout goes down on ${dateLabel(l.incident!.from, 'day')}.`) }, (e: Error) => app.toast(e.message, true))
  return (
    <main className="alerts">
      <header className="page-head">
        <h1>Unusual changes</h1>
        <p>Each of the last 14 days is compared with the same weekday in the five weeks before, for every country, channel, category and brand.</p>
      </header>
      {app.can('live') && (
        <section className="break">
          <p><b>Break something and see if it gets noticed.</b> {app.live.incident ? `${app.live.incident.country}’s ${app.live.incident.channel.toLowerCase()} checkout is failing until ${dateLabel(app.live.incident.to, 'day')}. It is now ${dateLabel(app.live.today, 'day')}.` : app.live.settled ? `The outage is over and live orders have paused on ${dateLabel(app.live.today, 'day')}.` : 'Live orders start, a checkout fails for three days, then everything pauses.'}</p>
          <div className="acts">{OUTAGES.map(([c, h]) => <button key={c} type="button" className="second" disabled={app.live.incident !== null || app.live.full} onClick={() => breakIt(c, h)}><Icon name="bolt" size={14} /> {c} {h}</button>)}</div>
        </section>
      )}
      {!list ? <div className="plate wait" aria-busy="true" /> : !cur ? <p className="empty">Nothing unusual up to {dateLabel(app.alerts!.checkedTo, 'day', true)}. {app.session.region ? `Only ${app.session.region} is checked for you.` : ''}</p> : (
        <div className="alert-split">
          <ul className="alert-list" aria-label="Alerts">
            {list.map((a) => (
              <li key={a.id}><button type="button" aria-current={a.id === cur.id} className={a.seen ? 'seen' : ''} onClick={() => setId(a.id)}>
                <span className={`sign ${a.bad ? 'bad' : 'fine'}`} aria-hidden="true">{a.up ? '▲' : '▼'}</span>
                <span><b>{a.title}</b><span>{days(a)}{a.seen ? ', seen' : ''}</span></span>
              </button></li>
            ))}
          </ul>
          <section className="plate" aria-label={cur.title}>
            <header className="plate-head"><h2>{cur.title}</h2></header>
            <p className="alert-sum">{days(cur)}: <b>{count(cur.actual)}</b> {cur.actual === 1 ? cur.metric.replace(/s$/, '') : cur.metric}, where about <b>{count(cur.expected)}</b> would be normal.</p>
            <Band a={cur} />
            {err ? <p className="problem">{err}</p> : d ? <DriverView d={d} model={app.model} /> : <div className="wait" style={{ height: 160 }} />}
            <footer className="plate-foot">
              <span className="acts">
                <button type="button" className="second" onClick={() => app.go('ask', `?r=${HOME}&s=${pack({ q: '', k: null, a: { ...emptyAsk(), metrics: [cur.metric], dims: ['time'], grain: 'day', filters: cur.filters, time: { k: 'last', n: 60, unit: 'day' } } })}`)}>Look closer in Ask</button>
                <button type="button" className="quiet" onClick={() => void call('alert.mark', { id: cur.id, seen: !cur.seen }).then(app.setAlerts)}>{cur.seen ? 'Mark as new' : 'Mark as seen'}</button>
              </span>
            </footer>
          </section>
        </div>
      )}
    </main>
  )
}

/** Actual days against the range that would have been normal. */
function Band({ a }: { a: SeenAlert }) {
  const [box, W] = useWidth<HTMLDivElement>(), [at, setAt] = useState<number | null>(null)
  const H = 230, left = 40, right = W - 8, top = 12, bottom = H - 24, s = a.series
  const ts = ticks(0, Math.max(...s.map((d) => Math.max(d.value, d.high ?? 0))), 4), max = ts[ts.length - 1]!
  const x = (i: number) => left + 8 + ((right - left - 16) * i) / Math.max(1, s.length - 1), y = (v: number) => bottom - (v / max) * (bottom - top)
  const known = s.map((d, i) => ({ ...d, i })).filter((d) => d.high !== null)
  const band = known.length ? `M${known.map((d) => `${x(d.i)} ${y(d.high!)}`).join('L')}L${[...known].reverse().map((d) => `${x(d.i)} ${y(d.low!)}`).join('L')}Z` : ''
  const every = Math.max(1, Math.ceil(s.length / Math.max(2, Math.floor((right - left) / 70)))), cur = at === null ? null : s[at]!
  return (
    <div ref={box} className="chart band">
      {W > 0 && <div className="stage" style={{ height: H }}>
        <svg width={W} height={H} role="group" tabIndex={0} aria-label={`${a.metric} per day against the normal range`} onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setAt(Math.max(0, Math.min(s.length - 1, Math.round(((e.clientX - r.left - left - 8) / (right - left - 16)) * (s.length - 1))))) }} onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
          onKeyDown={(e) => { const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (d) { e.preventDefault(); setAt((c) => Math.max(0, Math.min(s.length - 1, (c ?? s.length) + d))) } }}>
          {ts.map((t) => <g key={t}><line x1={left} x2={right} y1={y(t)} y2={y(t)} className={t ? 'grid' : 'base'} /><text x={left - 8} y={y(t) + 4} textAnchor="end" className="tick">{count(t)}</text></g>)}
          <path d={band} className="normal" />
          <path d={`M${known.map((d) => `${x(d.i)} ${y(d.expected!)}`).join('L')}`} className="line expected" />
          <path d={`M${s.map((d, i) => `${x(i)} ${y(d.value)}`).join('L')}`} className="line" style={{ stroke: 'var(--s1)', strokeWidth: 2 }} />
          {at !== null && <line className="cross" x1={x(at)} x2={x(at)} y1={top} y2={bottom} />}
          {s.map((d, i) => d.day >= a.from && d.day <= a.to && <circle key={d.day} cx={x(i)} cy={y(d.value)} r={6} className={a.bad ? 'odd bad' : 'odd'} />)}
          {s.map((d, i) => i % every === 0 && <text key={d.day} x={x(i)} y={H - 6} textAnchor="middle" className="tick">{dateLabel(d.day, 'day')}</text>)}
        </svg>
        {cur && <div className="tip" style={{ left: x(at!), top: 0, transform: x(at!) > W * 0.6 ? 'translateX(calc(-100% - 12px))' : 'translateX(12px)' }}><p className="tip-head">{dateLabel(cur.day, 'day', true)}</p><p className="tip-row"><b>{count(cur.value)}</b> <span>{a.metric}</span></p>{cur.high !== null && <p className="tip-row"><b>{count(cur.low!)} to {count(cur.high)}</b> <span>would be normal</span></p>}</div>}
        <p className="sr" aria-live="polite">{cur && `${dateLabel(cur.day, 'day', true)}: ${count(cur.value)}`}</p>
      </div>}
      <div className="legend"><span className="key"><i className="line" style={{ background: 'var(--s1)' }} />{a.metric === 'orders' ? 'Orders' : 'Refunds'} per day</span><span className="key"><i className="rect" style={{ background: 'var(--band)' }} />Normal range</span><span className="key"><i className="dot" style={{ background: a.bad ? 'var(--bad)' : 'var(--ink)' }} />Flagged</span></div>
    </div>
  )
}
