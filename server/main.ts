import { serve } from './http.ts'

const port = Number(process.env.PORT ?? 8787)
const file = process.env.DATA_FILE ?? null
const { url, loadMs } = await serve({ port, file, ...(process.env.ORIGIN ? { origin: process.env.ORIGIN } : {}) })
console.log(`QueryKite API on ${url} (sample data loaded in ${Math.round(loadMs)} ms)`)
