import '@fontsource-variable/archivo/wdth.css'
import '@fontsource-variable/spline-sans-mono/index.css'
import './styles.css'
import { Component, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Root } from './Root.tsx'

class Guard extends Component<{ children: ReactNode }, { broken: boolean }> {
  override state = { broken: false }
  static getDerivedStateFromError() {
    return { broken: true }
  }
  override render() {
    return this.state.broken ? <div className="fatal"><h1>This page hit a problem</h1><p>Your data and boards are untouched.</p><button type="button" className="primary" onClick={() => location.assign(import.meta.env.BASE_URL)}>Start again</button></div> : this.props.children
  }
}
createRoot(document.getElementById('root')!).render(<StrictMode><Guard><Root /></Guard></StrictMode>)
