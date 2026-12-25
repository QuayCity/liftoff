// Reference data ([[reference_data]] in liftoff.toml): the rows of small tables that belong to the
// schema, such as countries and status codes. They are read with the schema and compared with it, so
// the schema model, generated migrations, drift and every other comparison cover them the same way.

import { change, P_DATA, step, type Change, type Step } from './changes.ts'
import type { Config } from './config.ts'
import type { Conn, EngineName } from './db.ts'
import { foreignKeysOf, keyId, parentsFirst, readAllRows, rowWriter, tablesOf, type DataTable, type Key } from './datacompare.ts'
import { configError } from './errors.ts'

type Rows = { table: DataTable; rows: [Key, (string | null)[]][] }

export type ReferenceData = {
  engine: EngineName
  /** by `schema.name` (or the name alone, on engines without schemas) */
  tables: Record<string, Rows>
  /** in the settings, but not in this database */
  missing: string[]
  /** (child, parent) by foreign key */
  fks: [string, string][]
}

/** Reference tables are read whole and written into scripts and files, a line per row. */
const MAX_ROWS = 10_000

/** By number when both are numbers, else by character: the same order whatever the database's collation. */
function byKey([a]: [Key, unknown], [b]: [Key, unknown]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue
    const [x, y] = [Number(a[i]), Number(b[i])]
    if (a[i].trim() && b[i].trim() && !Number.isNaN(x) && !Number.isNaN(y) && x !== y) return x - y
    return a[i] < b[i] ? -1 : 1
  }
  return 0
}

/** The rows of the project's reference tables in the database `c` is connected to; undefined when the project has none. */
export async function readReference(cfg: Config, c: Conn): Promise<ReferenceData | undefined> {
  if (!cfg.referenceData.length) return undefined
  const all = await tablesOf(c, cfg.project.schemas)
  const out: ReferenceData = { engine: c.engine, tables: {}, missing: [], fks: await foreignKeysOf(c, cfg.project.schemas) }
  for (const { table: wanted, where } of cfg.referenceData) {
    const names = cfg.project.schemas.length && !wanted.includes('.') ? cfg.project.schemas.map((s) => `${s}.${wanted}`) : [wanted]
    const id = [...all.keys()].find((k) => names.includes(k)) ?? [...all.keys()].find((k) => names.some((n) => n.toLowerCase() === k.toLowerCase()))
    if (!id) {
      out.missing.push(wanted)
      continue
    }
    const { allColumns, ...t } = all.get(id)!
    if (!t.key.length) throw configError(`reference table ${id} needs a primary key, or a unique index on columns that cannot be null`)
    const table: DataTable = { ...t, columns: [...allColumns.values()], filter: where }
    out.tables[id] = { table, rows: (await readAllRows(c, table, MAX_ROWS)).sort(byKey) }
  }
  return out
}

/** What turns `target`'s rows into `source`'s. Rows match on the key; `undefined`: a column the target does not have yet. */
function steps(source: Rows | undefined, target: Rows | undefined, engine: EngineName, order: number, count: number): Step[] {
  // Without the table on the source side it is dropped, and its rows with it.
  if (!source) return []
  const { table } = source
  const w = rowWriter(engine, table)
  const at = table.columns.map((c) => target?.table.columns.findIndex((t) => t.name === c.name) ?? -1)
  const keyAt = table.key.map((k) => target?.table.columns.findIndex((t) => t.name === k) ?? -1)
  // Another key: no way to tell which row is which, so all of them are replaced.
  const sameKey = !keyAt.includes(-1)
  const old = new Map(sameKey ? target?.rows.map(([, v]) => [keyId(keyAt.map((i) => v[i] ?? '')), v] as const) : [])
  const wanted = new Map(source.rows.map(([, v]) => [keyId(table.key.map((k) => v[table.columns.findIndex((c) => c.name === k)] ?? '')), v] as const))
  const removed: string[] = []
  const inserted: string[] = []
  const updated: string[] = []
  if (target && !sameKey) removed.push(...target.rows.map(([k]) => rowWriter(engine, target.table).remove(k)))
  else for (const [, v] of target?.rows ?? []) if (!wanted.has(keyId(keyAt.map((i) => v[i] ?? '')))) removed.push(w.remove(keyAt.map((i) => v[i] ?? '')))
  for (const [k, v] of wanted) {
    const before = old.get(k)
    if (!before) inserted.push(w.insert(v))
    else {
      const set = at.flatMap((from, i) => (from < 0 || before[from] !== v[i] ? [i] : []))
      if (set.length) updated.push(w.update(JSON.parse(k) as Key, v, set))
    }
  }
  // Removed rows first, child tables first, so a code can be used again; then parents before children.
  return [
    ...(removed.length ? [step(P_DATA, w.block(removed), count - order)] : []),
    ...(inserted.length ? [step(P_DATA, w.block(inserted, true), count + 2 * order)] : []),
    ...(updated.length ? [step(P_DATA, w.block(updated), count + 2 * order + 1)] : []),
  ]
}

const text = (r: Rows | undefined, engine: EngineName) => (r?.rows.length ? `${rowWriter(engine, r.table).block(r.rows.map(([, v]) => rowWriter(engine, r.table).insert(v)), true)}\n` : null)

/** The row differences as changes, one per table, with their undo. A snapshot from before reference data has none to compare. */
export function diffReference(source: ReferenceData | undefined, target: ReferenceData | undefined): Change[] {
  if (!source || !target) return []
  const { engine } = source
  const order = parentsFirst([...new Set([...Object.keys(source.tables), ...Object.keys(target.tables)])], [...source.fks, ...target.fks])
  return order.flatMap((id, i) => {
    const [s, t] = [source.tables[id], target.tables[id]]
    const forward = steps(s, t, engine, i, order.length)
    if (!forward.length) return []
    const [before, after] = [text(t, engine), text(s, engine)]
    const c = change('data', 'Reference data', id, before === null ? 'added' : after === null ? 'removed' : 'changed', forward.some((x) => /^DELETE /m.test(x.sql)), forward, before, after)
    c.undo_steps = steps(t, s, engine, i, order.length)
    return [c]
  })
}

/** Everything, as changes against an empty database. */
export const createReference = (r: ReferenceData | undefined): Change[] => diffReference(r, r && { ...r, tables: {} })

/** The schema model: data/<table>.sql, a line per row in key order, so a changed row is a changed line. */
export function referenceFiles(r: ReferenceData | undefined): [string, string][] {
  return Object.entries(r?.tables ?? {}).flatMap(([id, t]): [string, string][] => {
    const body = text(t, r!.engine)
    return body === null ? [] : [[`data/${id.replace(/[/\\:*?"<>|]/g, '_')}.sql`, body]]
  })
}

/** Reference tables that neither side has: most likely a typing mistake in the settings. */
export const missingReference = (source: ReferenceData | undefined, target: ReferenceData | undefined): string[] =>
  (source?.missing ?? []).filter((m) => target?.missing.includes(m)).map((m) => `reference data of ${m}: there is no such table`)
