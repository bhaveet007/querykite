import { useEffect, useRef, useState } from 'react'
import type { ImportOptions, ImportReport } from '../../../core/data/csv.ts'
import { call, type Overview } from '../api.ts'
import { bytes, count, ms } from '../format.ts'
import { Icon, useApp } from '../ui.tsx'
import { viewName } from './Results.tsx'

const OPTS: ImportOptions = { dateOrder: 'dmy', dedupe: true, tidy: true }
const ENC: Record<string, string> = { rle: 'runs of repeats', packed8: '1 byte each', packed16: '2 bytes each', packed32: '4 bytes each', plain: 'not packed' }
const TYPE: Record<string, string> = { int: 'Whole number', float: 'Number', decimal: 'Amount', text: 'Text', date: 'Date', bool: 'Yes or no' }

export function DataPage({ onAsk }: { onAsk: (dataset: string) => void }) {
  const app = useApp()
  const [ov, setOv] = useState<Overview | null>(null), [rep, setRep] = useState<ImportReport | null>(null), [opts, setOpts] = useState(OPTS)
  const [over, setOver] = useState(false), [busy, setBusy] = useState<string | null>(null), [err, setErr] = useState<string | null>(null), [table, setTable] = useState('orders')
  const pick = useRef<HTMLInputElement>(null), src = useRef<{ text?: string; file?: string; sample?: boolean }>({}), report = useRef<HTMLElement>(null)
  const load = () => call('overview', {}).then(setOv, () => {})
  useEffect(() => void load(), [])
  const last = useRef(0)
  useEffect(() => {
    if (!app.tick || performance.now() - last.current < 700) return
    last.current = performance.now()
    void load()
  }, [app.tick])

  const preview = async (o: ImportOptions) => {
    setBusy('Reading the file…')
    setErr(null)
    try {
      setRep(await call('import.preview', { ...src.current, options: o }))
      setOpts(o)
      requestAnimationFrame(() => report.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'That file could not be read.')
      setRep(null)
    } finally {
      setBusy(null)
    }
  }
  const take = async (f: File | undefined) => {
    if (!f) return
    if (f.size > 40 * 1024 * 1024) return setErr('That file is over 40 MB. Try a smaller part of it.')
    if (/\.(xlsx?|numbers|ods)$/i.test(f.name)) return setErr('That is a spreadsheet file. Save it as CSV first, then drop it here.')
    src.current = { text: await f.text(), file: f.name }
    await preview(OPTS)
  }
  const save = async () => {
    setBusy('Loading…')
    try {
      const r = await call('import.save', { options: opts })
      app.setDatasets(r.datasets)
      setRep(null)
      app.toast('Loaded. Ask it something.')
      onAsk(r.id)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'That did not load.')
      setBusy(null)
    }
  }
  const cur = ov?.tables.find((t) => t.name === table) ?? ov?.tables[0]
  return (
    <main className="datapage">
      <header className="page-head"><h1>Data</h1><p>What is loaded, how it is stored, and a place to drop your own file.</p></header>
      {app.can('import') && (
        <section className={over ? 'drop over' : 'drop'} onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); void take(e.dataTransfer.files[0]) }}>
          <Icon name="file" size={30} />
          <div><p><b>Drop a CSV file here</b></p><p>It is read on this device and never sent anywhere. Links you share never contain it.</p></div>
          <div className="acts">
            <input ref={pick} type="file" accept=".csv,.tsv,.txt,text/csv" className="sr" tabIndex={-1} aria-label="CSV file" onChange={(e) => { void take(e.target.files?.[0]); e.target.value = '' }} />
            <button type="button" className="primary" onClick={() => pick.current?.click()}>Choose a file</button>
            <button type="button" className="second" onClick={() => { src.current = { sample: true }; void preview(OPTS) }}>Try a messy sample</button>
          </div>
        </section>
      )}
      {busy && <p className="notice" role="status">{busy}</p>}
      {err && <p className="problem" role="alert">{err}</p>}
      {rep && (
        <section className="plate report" ref={report} aria-label="Import report">
          <header className="plate-head"><h2>{count(rep.kept)} rows, {rep.columns.length} columns{rep.issues.length ? `, ${rep.issues.length} things to know` : ', no problems found'}</h2></header>
          <div className="report-split">
            <div>
              <h3>What was found</h3>
              {rep.issues.length === 0 && <p>Every value fits its column.</p>}
              <ul className="issues">{rep.issues.map((i, k) => <li key={k} className={i.kind}><p><b>{i.text}</b></p>{i.examples.length > 0 && <p className="mono">{i.examples.map((e) => `row ${e.row}: ${e.value}`).join('  ·  ')}</p>}</li>)}</ul>
            </div>
            <div>
              <h3>Column types</h3>
              <ul className="cols">{rep.columns.map((c) => <li key={c.name}><b>{c.header}</b><span>{TYPE[c.type]}</span><em>{c.why}</em></li>)}</ul>
              <h3>Choices</h3>
              <label className="check"><input type="checkbox" checked={opts.dedupe} onChange={(e) => void preview({ ...opts, dedupe: e.target.checked })} /> Leave out exact repeats</label>
              <label className="check"><input type="checkbox" checked={opts.tidy} onChange={(e) => void preview({ ...opts, tidy: e.target.checked })} /> Merge spellings that differ in capitals or spaces</label>
              {rep.askDates && <fieldset><legend>Read 03/04/2026 as</legend><label className="check"><input type="radio" name="d" checked={opts.dateOrder === 'dmy'} onChange={() => void preview({ ...opts, dateOrder: 'dmy' })} /> 3 April</label><label className="check"><input type="radio" name="d" checked={opts.dateOrder === 'mdy'} onChange={() => void preview({ ...opts, dateOrder: 'mdy' })} /> March 4</label></fieldset>}
            </div>
          </div>
          <footer className="plate-foot"><span className="acts"><button type="button" className="primary" onClick={() => void save()}>Load it and ask</button><button type="button" className="quiet" onClick={() => setRep(null)}>Cancel</button></span></footer>
        </section>
      )}
      {!ov || !cur ? <div className="plate wait" aria-busy="true" /> : <>
        <section className="plate">
          <div className="tabs" role="tablist" aria-label="Tables">{[...ov.tables].sort((a, b) => b.rows - a.rows).map((t) => <button key={t.name} type="button" role="tab" aria-selected={t.name === cur.name} onClick={() => setTable(t.name)}>{t.title ?? t.name}</button>)}</div>
          <p className="lede"><b>{count(cur.rows)}</b> rows in <b>{bytes(cur.bytes)}</b>. {cur.plainBytes > cur.bytes ? `As plain values they would take ${bytes(cur.plainBytes)}.` : 'Small tables keep spare room for new rows, so they are not packed.'}
            {cur.imported && <button type="button" className="quiet" onClick={() => void call('import.drop', { id: cur.name }).then((d) => { app.setDatasets(d); setTable('orders'); void load(); app.toast('Removed from this device.') })}>Remove this file</button>}</p>
          <div className="scroll tall" tabIndex={0} role="region" aria-label={`Columns of ${cur.name}`}>
            <table className="data columns">
              <thead><tr><th scope="col">Column</th><th scope="col">Type</th><th scope="col" className="num">Different values</th><th scope="col">Stored as</th><th scope="col" className="num">Size</th></tr></thead>
              <tbody>{cur.columns.map((c) => {
                const total = Object.values(c.encodings).reduce((a, b) => a + b, 0), main = Object.entries(c.encodings).sort((a, b) => b[1] - a[1])[0]
                return <tr key={c.name}><td><b className="mono">{c.name}</b></td><td>{TYPE[c.type]}</td><td className="num">{c.distinct >= 1000 ? `about ${count(c.distinct)}` : count(c.distinct)}</td>
                  <td><span className="enc" aria-hidden="true">{Object.entries(c.encodings).map(([k, n]) => <i key={k} className={k} style={{ flexGrow: n / total }} />)}</span> {c.type === 'text' ? 'word list, ' : ''}{main ? ENC[main[0]] : ''}</td><td className="num">{bytes(c.bytes)}</td></tr>
              })}</tbody>
            </table>
          </div>
        </section>
        <section className="plate">
          <header className="plate-head"><h2>Totals kept up to date</h2></header>
          <p className="lede">New and changed orders are added to or taken out of these as they happen. Nothing is recounted.{app.session.region && ' These figures cover the whole shop.'}{!app.can('views') && ' An analyst can switch them off to see the difference.'}</p>
          <ul className="views">{ov.views.map((v) => (
            <li key={v.name} className={v.on ? '' : 'off'}>
              <label className="switch"><input type="checkbox" role="switch" checked={v.on} disabled={!app.can('views')} onChange={(e) => void call('view.set', { name: v.name, on: e.target.checked }).then(setOv, (x: Error) => app.toast(x.message, true))} /><span /><b>{viewName(v.name)}</b></label>
              <p>{count(v.rows)} groups, {bytes(v.bytes)}. Built from nothing in {ms(v.buildMs)}.{v.lastRows > 0 && ` Last change: ${count(v.lastRows)} ${v.lastRows === 1 ? 'order' : 'orders'} in ${ms(v.lastMs)}.`}</p>
            </li>
          ))}</ul>
          <p className="fine">Remembered answers: {ov.cache.size}. Used again {count(ov.cache.hits)} times. When orders changed, {count(ov.cache.dropped)} answers were thrown away because they were affected and {count(ov.cache.kept)} checks found an answer still right.</p>
        </section>
      </>}
    </main>
  )
}
