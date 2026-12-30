import { useMemo, useState, useSyncExternalStore } from 'react'
import { COUNTRIES, REGIONS } from '../../core/data/world.ts'
import { ROLES, type RoleName } from '../../core/service.ts'
import { getBoot, onBoot } from './api.ts'
import { useWidth } from './chart/Chart.tsx'
import { layout } from './chart/layout.ts'
import { Marks } from './chart/morph.tsx'
import type { ViewModel } from './api.ts'
import { emptyAsk } from '../../core/semantic/ask.ts'
import { series } from './colors.ts'
import { Kite } from './ui.tsx'
import { Where } from './Where.tsx'

const MODEL = { metrics: [{ id: 'x', format: 'count', additive: true, label: '' }], dims: [{ id: 'country', values: [], label: '', plural: '' }] } as unknown as ViewModel
const ASK = { ...emptyAsk(), metrics: ['x'], dims: ['country'] }
const POINTS = COUNTRIES.map((c) => ({ keys: [c.name], values: [1], before: [], share: null, calc: null }))

export function SignIn({ onEnter, busy, error, about }: { onEnter: (r: RoleName, region?: string) => void; busy: boolean; error: string | null; about: () => void }) {
  const boot = useSyncExternalStore(onBoot, getBoot), [region, setRegion] = useState<string>(REGIONS[0])
  const ready = boot.state === 'ready'
  return (
    <div className="signin">
      <div className="signin-main">
        <p className="brand"><Kite size={30} /> QueryKite</p>
        <h1>Ask your shop anything.</h1>
        <p className="intro">Type a question in plain English. Get the chart, the SQL behind it, and how each word was read.</p>
        {boot.state === 'failed' ? <p className="problem" role="alert">{boot.message} <button type="button" className="quiet" onClick={() => location.reload()}>Reload</button></p> : (
          <div className="roles">
            {(['founder', 'analyst'] as const).map((r) => (
              <button key={r} type="button" disabled={!ready || busy} onClick={() => onEnter(r)}><b>Explore as {r === 'founder' ? 'the founder' : 'an analyst'}</b><span>{ROLES[r].about}</span></button>
            ))}
            <button type="button" disabled={!ready || busy} onClick={() => onEnter('manager', region)}><b>Explore as the {region} manager</b><span>{ROLES.manager.about}</span></button>
            <div className="regions" role="group" aria-label="Region for the manager">{REGIONS.map((r, i) => <button key={r} type="button" aria-pressed={r === region} onClick={() => setRegion(r)}><i style={{ background: series(i + 1) }} />{r}</button>)}</div>
          </div>
        )}
        <p className="load" role="status">
          {boot.state === 'loading' ? <><span className="load-bar"><i style={{ width: `${Math.round(boot.share * 100)}%` }} /></span> Making 400,000 sample orders in your browser</> : error ? <span className="problem">{error}</span> : ready ? 'About 400,000 sample orders are ready. No account needed, and nothing you type leaves this device.' : null}
        </p>
        <Where />
        <p className="signin-foot"><button type="button" className="quiet" onClick={about}>How this demo works</button><Credits /></p>
      </div>
      <RegionMap region={region} onPick={setRegion} />
    </div>
  )
}

export function Credits() {
  return <span className="credits"><a href="https://bhaveet007.github.io" target="_blank" rel="noopener">Built by Bhaveet Kumar</a><a href="mailto:bhaveetkumar0@gmail.com?subject=Work%20with%20you">Work with me</a></span>
}

function RegionMap({ region, onPick }: { region: string; onPick: (r: string) => void }) {
  const [box, w] = useWidth<HTMLDivElement>()
  const h = Math.min(760, Math.max(300, w * 1.02))
  const L = useMemo(() => {
    if (!w) return null
    const l = layout({ kind: 'map', points: POINTS, ask: ASK, model: MODEL, width: w, height: h, grow: true, picked: null })
    return { ...l, marks: l.marks.map((m) => ({ ...m, fill: series(REGIONS.indexOf(COUNTRIES.find((c) => c.name === m.id)!.region) + 1) })) }
  }, [w, h])
  const of = (n: string) => COUNTRIES.find((c) => c.name === n)!.region
  return (
    <div className="signin-map" ref={box}>
      {L && (
        <svg width={L.width} height={L.height} aria-hidden="true" onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top
          const m = L.marks.find(({ hit: [a, b, c, d] }) => x >= a && x <= a + c && y >= b && y <= b + d)
          if (m) onPick(of(m.id))
        }}>
          <g className="halo">{L.marks.filter((m) => of(m.id) === region).map((m) => <polygon key={m.id} points={Array.from({ length: 24 }, (_, i) => `${m.pts[i * 2]},${m.pts[i * 2 + 1]}`).join(' ')} />)}</g>
          <Marks marks={L.marks} active={-1} ms={800} />
          <g>{L.labels.filter((l) => l.cls?.startsWith('code')).map((l) => <text key={l.id} x={l.x} y={l.y + 5} textAnchor="middle" className={`code big ${of(l.full!) === REGIONS[3] ? 'on-pale' : 'on-deep'}`}>{l.text}</text>)}</g>
        </svg>
      )}
    </div>
  )
}
