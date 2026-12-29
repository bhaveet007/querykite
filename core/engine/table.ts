import { Column, SEG, type ColType, type Dict, type Value } from './column.ts'

export interface ColumnDef {
  name: string
  type: ColType
  dict?: Dict | null
}

export type Row = Record<string, Value>

export class Table {
  readonly name: string
  readonly columns: Column[]
  private readonly byName = new Map<string, Column>()
  rows = 0
  /** Goes up by one with every change. */
  version = 0

  constructor(name: string, defs: ColumnDef[], opts: { hot?: boolean } = {}) {
    this.name = name
    this.columns = defs.map((d) => new Column(d.name, d.type, { dict: d.dict ?? null, hot: opts.hot ?? false }))
    for (const c of this.columns) this.byName.set(c.name, c)
  }

  col(name: string): Column | undefined {
    return this.byName.get(name)
  }

  append(row: Row): number {
    for (const c of this.columns) c.pushRaw(c.encode(row[c.name]))
    return this.rows++
  }

  /** Appends already-encoded values, in column order. */
  appendRaw(values: ArrayLike<number | null>): number {
    for (let i = 0; i < this.columns.length; i++) this.columns[i]!.pushRaw(values[i]!)
    return this.rows++
  }

  get segments(): number {
    return Math.ceil(this.rows / SEG)
  }

  segRows(i: number): number {
    return Math.min(SEG, this.rows - i * SEG)
  }

  compact(): void {
    for (const c of this.columns) c.compact()
  }

  bytes(): number {
    return this.columns.reduce((a, c) => a + c.bytes(), 0)
  }
}
