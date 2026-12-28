// Data compare: which rows differ between the same tables in two databases, and the INSERT /
// UPDATE / DELETE statements that make the target's rows match the source's.
//
// Fast on big tables because rows are compared where they are, by hash:
//   1. each side returns one row count and one fingerprint for the whole table (a sum of row
//      hashes); equal on both sides means the table is the same, whatever its size
//   2. a table that differs is split into buckets by a hash of its key; each side returns one
//      count and fingerprint per bucket (about 16 rows each, so changes spread over the table
//      re-read little; the GROUP BY also lets SQL Server use every core, which one sum over the
//      table does not, so tables above 5,000 rows start here)
//   3. only for the buckets that differ, each side returns (key, row hash) pairs, about 500,000
//      rows at a time; comparing those gives the rows that are only in the source, only in the
//      target, or different, and only those are kept
// A table without a key (a heap) is compared as whole rows: buckets by row hash, then the row
// hashes counted on each side. Extra copies are only in the source or only in the target; a
// changed row shows as one of each, since nothing says it is the same row.
// Full rows are read later, and only for differing keys: page by page to look at, in batches for
// a script. Both sides must run the same engine (the hashes are computed by the database).
// A fingerprint match is a hash match: the chance that different rows give the same 60-bit sum
// is about one in 10^18.

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Config, Environment } from './config.ts'
import { compares } from './config.ts'
import { dialect, open, ownTables, type Conn, type EngineName } from './db.ts'
import { configError } from './errors.ts'
import { quiet, type Log } from './runner.ts'
import type { Side } from './compare.ts'
import { sideLabel } from './compare.ts'
import { HEAP_READ, keyId, tableName, type DataColumn, type DataTable, type Dialect, type Key } from './datadialect.ts'
import { pg } from './pgdata.ts'
import { ms } from './msdata.ts'
import { my } from './mysqldata.ts'
import { ora } from './oradata.ts'
import { lite } from './litedata.ts'

export { keyId, tableName, type DataColumn, type DataTable, type Key }

export type TableResult = {
  table: string
  key: string[]
  source_rows: number
  target_rows: number
  only_in_source: number
  only_in_target: number
  different: number
  /** why the table was not compared (only on one side, …) */
  skipped?: string
  /** no key: whole rows were compared, so a changed row counts once only in the source and once only in the target */
  whole_rows?: boolean
  /** milliseconds */
  ms: number
}

export type DataComparison = {
  source: string
  target: string
  engine: string
  tables: TableResult[]
  ms: number
}

/** What differs in one table, by key. */
export type TableDiff = { table: DataTable; onlyInSource: Key[]; onlyInTarget: Key[]; different: Key[] }

/** One difference with both rows, values as text (null for SQL NULL). */
export type RowPair = { key: Key; source: (string | null)[] | null; target: (string | null)[] | null }

const dialects: Partial<Record<EngineName, Dialect>> = { PostgreSQL: pg, 'SQL Server': ms, MySQL: my, Oracle: ora, SQLite: lite }

function dialectOf(c: Conn): Dialect {
  const d = dialects[c.engine]
  if (!d) throw configError(`data compare is not available for ${c.engine} yet`)
  return d
}

/* ---------- whole tables, for reference data ---------- */

export const tablesOf = (c: Conn, schemas: string[]) => dialectOf(c).tables(c, schemas)
export const foreignKeysOf = (c: Conn, schemas: string[]) => dialectOf(c).foreignKeys(c, schemas)

/** Every row (that `t.filter` holds for), values as text; refused above `max`. */
export async function readAllRows(c: Conn, t: DataTable, max: number): Promise<[Key, (string | null)[]][]> {
  const d = dialectOf(c)
  const [n] = await d.fingerprint(c, t)
  if (n > max) throw configError(`reference table ${tableName(t)} has ${n} rows; reference data is for small tables (up to ${max}). Limit it with where = "…", or use data-compare`)
  const keys = (await d.pairs(c, t, 0, undefined)).map(([k]) => k)
  const out: [Key, (string | null)[]][] = []
  for (let i = 0; i < keys.length; i += 1000) {
    const page = keys.slice(i, i + 1000)
    const rows = await d.rows(c, t, page)
    for (const k of page) {
      const r = rows.get(keyId(k))
      if (r) out.push([k, r])
    }
  }
  return out
}

/** Writes the statements for a table's rows, for a script file. */
export function rowWriter(engine: EngineName, t: DataTable) {
  const d = dialects[engine]!
  const fq = t.schema ? `${d.q(t.schema)}.${d.q(t.name)}` : d.q(t.name)
  const isMs = engine === 'SQL Server'
  const where = (k: Key) => t.key.map((name, i) => `${d.q(name)} = ${d.literal(t.columns.find((c) => c.name === name)!, k[i])}`).join(' AND ')
  return {
    insert: (r: (string | null)[]) => `INSERT INTO ${fq} (${t.columns.map((c) => d.q(c.name)).join(', ')})${!isMs && t.identity ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES (${r.map((v, i) => d.literal(t.columns[i], v)).join(', ')});`,
    update: (k: Key, r: (string | null)[], columns: number[]) => `UPDATE ${fq} SET ${columns.map((i) => `${d.q(t.columns[i].name)} = ${d.literal(t.columns[i], r[i])}`).join(', ')} WHERE ${where(k)};`,
    remove: (k: Key) => `DELETE FROM ${fq} WHERE ${where(k)};`,
    /** Statements as one step of a script (on SQL Server a batch, with IDENTITY_INSERT around inserts that need it). */
    block(statements: string[], inserts = false): string {
      const id = isMs && inserts && t.identity
      return [...(id ? [`SET IDENTITY_INSERT ${fq} ON;`] : []), ...statements, ...(id ? [`SET IDENTITY_INSERT ${fq} OFF;`] : []), ...(isMs ? ['GO'] : [])].join('\n')
    },
  }
}

/* ---------- comparing ---------- */

/**
 * About this many rows per bucket; tables up to SMALL rows skip the buckets. Small buckets matter
 * when changes are spread over a table: with 250 rows per bucket, 1% changed in 1,000,000 rows made
 * all 4,096 buckets differ and every key/hash pair had to be read (17 s); with 16, 15% of them
 * differ (5 s). Identical tables cost the same either way.
 */
const PER_BUCKET = 16
const HEAP_DELETE = 10_000
const SMALL = 5_000
const MAX_BITS = 20
/** Key/hash pairs are read and compared this many rows at a time, so memory stays flat on big tables. */
const CHUNK_ROWS = 500_000

/** The tables both sides have, with the columns both have; and why the others are left out. */
async function plan(cfg: Config, a: Conn, b: Conn, only: string[] | undefined): Promise<{ tables: DataTable[]; skipped: TableResult[] }> {
  const d = dialectOf(a)
  const schemas = cfg.project.schemas
  const [ta, tb] = await Promise.all([d.tables(a, schemas), d.tables(b, schemas)])
  const tables: DataTable[] = []
  const skipped: TableResult[] = []
  const skip = (table: string, why: string) => skipped.push({ table, key: [], source_rows: 0, target_rows: 0, only_in_source: 0, only_in_target: 0, different: 0, skipped: why, ms: 0 })
  const names = [...new Set([...ta.keys(), ...tb.keys()])].sort()
  for (const id of only ?? []) if (!names.includes(id)) throw configError(`no table ${id} on either side`)
  for (const id of names) {
    if (only && !only.includes(id)) continue
    const [s, t] = [ta.get(id), tb.get(id)]
    const [schema, name] = [(s ?? t)!.schema, (s ?? t)!.name]
    if (ownTables(cfg.project.history_table).includes(name) || !compares(cfg.project, 'table', schema, name)) continue
    if (!s || !t) {
      skip(id, `only in the ${s ? 'source' : 'target'}; compare the schemas first`)
      continue
    }
    // No key on either side: compared as whole rows.
    const key = s.key.length ? s.key : t.key
    if (key.some((k) => !s.allColumns.has(k) || !t.allColumns.has(k))) {
      skip(id, 'its key columns differ between the sides')
      continue
    }
    const columns = [...s.allColumns.values()].filter((c) => t.allColumns.has(c.name))
    tables.push({ schema, name, key, columns, identity: s.identity || t.identity })
  }
  return { tables, skipped }
}

/** Compares one table: counts, then buckets, then key/hash pairs for the buckets that differ. */
async function compareTable(a: Conn, b: Conn, t: DataTable, log: Log): Promise<{ result: TableResult; diff: TableDiff }> {
  const d = dialectOf(a)
  const started = Date.now()
  const diff: TableDiff = { table: t, onlyInSource: [], onlyInTarget: [], different: [] }
  const result: TableResult = { table: tableName(t), key: t.key, source_rows: 0, target_rows: 0, only_in_source: 0, only_in_target: 0, different: 0, ms: 0, ...(!t.key.length && { whole_rows: true }) }
  const estimate = Math.max(...(await Promise.all([d.estimate(a, t), d.estimate(b, t)])))
  let same: boolean
  let mask = 0
  let buckets: number[] | undefined
  /** rows in each differing bucket (the larger side), to read the pairs in chunks */
  let sizes = new Map<number, number>()
  const bitsFor = (rows: number, per: number) => Math.max(1, Math.min(MAX_BITS, Math.ceil(Math.log2(rows / per))))
  /** One pass per side: a count and fingerprint per bucket; their totals are the table's. */
  const byBucket = async (bits: number) => {
    mask = 2 ** bits - 1
    const [ba, bb] = await Promise.all([d.buckets(a, t, mask), d.buckets(b, t, mask)])
    result.source_rows = ba.reduce((n, [, c]) => n + c, 0)
    result.target_rows = bb.reduce((n, [, c]) => n + c, 0)
    const fp = (rs: [number, number, string][]) => new Map(rs.map(([k, n, f]) => [k, [n, f] as const]))
    const [ma, mb] = [fp(ba), fp(bb)]
    buckets = [...new Set([...ma.keys(), ...mb.keys()])].filter((k) => ma.get(k)?.[0] !== mb.get(k)?.[0] || ma.get(k)?.[1] !== mb.get(k)?.[1])
    sizes = new Map(buckets.map((k) => [k, Math.max(ma.get(k)?.[0] ?? 0, mb.get(k)?.[0] ?? 0)]))
    log('info', `${tableName(t)}: ${buckets.length} of ${mask + 1} buckets differ`)
    return buckets.length === 0
  }
  if (estimate > SMALL) {
    same = await byBucket(bitsFor(estimate, PER_BUCKET))
  } else {
    const [[na, fa], [nb, fb]] = await Promise.all([d.fingerprint(a, t), d.fingerprint(b, t)])
    result.source_rows = na
    result.target_rows = nb
    same = na === nb && fa === fb
    // The estimate was stale (a table filled since it was last analysed): narrow it down by bucket.
    if (!same && Math.max(na, nb) > SMALL) same = await byBucket(bitsFor(Math.max(na, nb), PER_BUCKET))
  }
  if (!same) {
    // The differing buckets in chunks of about CHUNK_ROWS rows; a key (or, without one, a whole
    // row) always falls in the same bucket on both sides, so each chunk is compared on its own.
    const chunks: (number[] | undefined)[] = []
    if (!buckets) chunks.push(undefined)
    else {
      let cur: number[] = []
      let rows = 0
      for (const k of buckets) {
        const n = sizes.get(k) ?? 0
        if (cur.length && rows + n > CHUNK_ROWS) {
          chunks.push(cur)
          cur = []
          rows = 0
        }
        cur.push(k)
        rows += n
      }
      if (cur.length) chunks.push(cur)
    }
    for (const chunk of chunks) await compareChunk(chunk)
  }
  async function compareChunk(chunk: number[] | undefined): Promise<void> {
    const [pa, pb] = await Promise.all([d.pairs(a, t, mask, chunk), d.pairs(b, t, mask, chunk)])
    if (!t.key.length) {
      // Whole rows: how many copies of each row each side has.
      const copies = new Map<string, number>()
      for (const [, h] of pa) copies.set(h, (copies.get(h) ?? 0) + 1)
      for (const [, h] of pb) copies.set(h, (copies.get(h) ?? 0) - 1)
      for (const [h, n] of copies) {
        for (let i = 0; i < n; i++) diff.onlyInSource.push([h])
        for (let i = 0; i < -n; i++) diff.onlyInTarget.push([h])
      }
    } else {
      const hb = new Map(pb.map(([k, h]) => [keyId(k), [k, h] as const]))
      for (const [k, h] of pa) {
        const other = hb.get(keyId(k))
        if (!other) diff.onlyInSource.push(k)
        else {
          if (other[1] !== h) diff.different.push(k)
          hb.delete(keyId(k))
        }
      }
      for (const [k] of hb.values()) diff.onlyInTarget.push(k)
    }
  }
  result.only_in_source = diff.onlyInSource.length
  result.only_in_target = diff.onlyInTarget.length
  result.different = diff.different.length
  result.ms = Date.now() - started
  return { result, diff }
}

const urlEnv = (url: string): Environment => ({ url, role: 'test', allow_clean: false, placeholders: {} })

function databaseOf(cfg: Config, side: Side): [string, Environment] {
  if (side.kind === 'env') return cfg.pick(side.name)
  if (side.kind === 'url') return [sideLabel(side), urlEnv(side.url)]
  throw configError(`data compare needs two databases; ${sideLabel(side)} has no rows`)
}

const DIFF_FORMAT = 'liftoff-data-diff'
/** 2: rows without a key are found by another hash on MySQL */
const DIFF_VERSION = 2
type DiffFile = { format: string; version: number; result: DataComparison; diffs: TableDiff[] }

/** A data comparison that stays open:its differences can be read page by page and turned into SQL. */
export class DataSession {
  readonly result: DataComparison
  readonly diffs: Map<string, TableDiff>
  private readonly a: Conn
  private readonly b: Conn
  private readonly fks: [string, string][]

  private constructor(a: Conn, b: Conn, result: DataComparison, diffs: Map<string, TableDiff>, fks: [string, string][]) {
    this.a = a
    this.b = b
    this.result = result
    this.diffs = diffs
    this.fks = fks
  }

  /** Connects to both sides; `then` runs with both open and closes them when it throws. */
  private static async connect<T>(cfg: Config, source: Side, target: Side, then: (a: Conn, b: Conn) => Promise<T>): Promise<T> {
    if (JSON.stringify(source) === JSON.stringify(target)) throw configError('the source and the target are the same')
    const [an, ae] = databaseOf(cfg, source)
    const [bn, be] = databaseOf(cfg, target)
    const a = await open(an, ae)
    let b: Conn | undefined
    try {
      b = await open(bn, be)
      if (a.engine !== b.engine) throw configError(`${sideLabel(source)} is ${a.engine} and ${sideLabel(target)} is ${b.engine}; data compare needs the same engine on both sides`)
      return await then(a, b)
    } catch (e) {
      await a.close()
      await b?.close()
      throw e
    }
  }

  /** Connects to both sides and compares every table both have (or only `tables`). Close it when done. */
  static open(cfg: Config, source: Side, target: Side, only?: string[], log: Log = quiet): Promise<DataSession> {
    const started = Date.now()
    return DataSession.connect(cfg, source, target, async (a, b) => {
      const { tables, skipped } = await plan(cfg, a, b, only)
      const results: TableResult[] = [...skipped]
      const diffs = new Map<string, TableDiff>()
      for (const t of tables) {
        const { result, diff } = await compareTable(a, b, t, log)
        log('info', `${result.table}: ${result.source_rows} and ${result.target_rows} rows; ${result.only_in_source} only in the source, ${result.only_in_target} only in the target, ${result.different} different (${result.ms} ms)`)
        results.push(result)
        diffs.set(result.table, diff)
      }
      results.sort((x, y) => x.table.localeCompare(y.table))
      const fks = await dialectOf(a).foreignKeys(a, cfg.project.schemas)
      const r: DataComparison = { source: sideLabel(source), target: sideLabel(target), engine: a.engine, tables: results, ms: Date.now() - started }
      return new DataSession(a, b, r, diffs, fks)
    })
  }

  /**
   * Writes the comparison and the differing keys to a file, so the rows can be paged later without
   * comparing again (`resume`). Only side labels go in, never a URL or a password.
   */
  save(file: string): void {
    const doc: DiffFile = { format: DIFF_FORMAT, version: DIFF_VERSION, result: this.result, diffs: [...this.diffs.values()] }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(doc))
  }

  /** Opens a comparison saved with `save`: connects to both sides again, compares nothing. */
  static resume(cfg: Config, source: Side, target: Side, file: string): Promise<DataSession> {
    let doc: DiffFile
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      throw configError(`cannot read the saved data comparison ${file}: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (doc.format !== DIFF_FORMAT) throw configError(`${file} is not a saved data comparison`)
    if (doc.version !== DIFF_VERSION) throw configError(`${file} was saved by another version of LiftOff; compare again`)
    if (doc.result.source !== sideLabel(source) || doc.result.target !== sideLabel(target)) {
      throw configError(`${file} compares ${doc.result.source} with ${doc.result.target}, not ${sideLabel(source)} with ${sideLabel(target)}`)
    }
    return DataSession.connect(cfg, source, target, async (a, b) => {
      const fks = await dialectOf(a).foreignKeys(a, cfg.project.schemas)
      return new DataSession(a, b, doc.result, new Map(doc.diffs.map((d) => [tableName(d.table), d])), fks)
    })
  }

  private diff(table: string): TableDiff {
    const d = this.diffs.get(table)
    if (!d) throw configError(`${table} was not compared`)
    return d
  }

  /** One page of a table's differences, with both rows (values as text). */
  async page(table: string, kind: 'only_in_source' | 'only_in_target' | 'different', offset: number, limit: number): Promise<{ columns: string[]; key: string[]; total: number; rows: RowPair[] }> {
    const d = this.diff(table)
    const keys = (kind === 'only_in_source' ? d.onlyInSource : kind === 'only_in_target' ? d.onlyInTarget : d.different).slice(offset, offset + limit)
    const dl = dialectOf(this.a)
    const [ra, rb] = await Promise.all([
      kind === 'only_in_target' ? new Map<string, (string | null)[]>() : dl.rows(this.a, d.table, keys),
      kind === 'only_in_source' ? new Map<string, (string | null)[]>() : dl.rows(this.b, d.table, keys),
    ])
    const total = kind === 'only_in_source' ? d.onlyInSource.length : kind === 'only_in_target' ? d.onlyInTarget.length : d.different.length
    return { columns: d.table.columns.map((c) => c.name), key: d.table.key, total, rows: keys.map((k) => ({ key: k, source: ra.get(keyId(k)) ?? null, target: rb.get(keyId(k)) ?? null })) }
  }

  /**
   * The statements that make the target's rows match the source's, in chunks (so millions of rows
   * never sit in memory at once): deletes child tables first, then inserts and updates parents first.
   */
  async *script(tables?: string[], what: { insert?: boolean; update?: boolean; delete?: boolean } = {}): AsyncGenerator<string> {
    const doInsert = what.insert ?? true
    const doUpdate = what.update ?? true
    const doDelete = what.delete ?? true
    const chosen = [...this.diffs.values()].filter((d) => !tables || tables.includes(tableName(d.table)))
    const order = parentsFirst(chosen.map((d) => tableName(d.table)), this.fks)
    const dl = dialectOf(this.a)
    const isMs = this.a.engine === 'SQL Server'
    yield `-- Makes the rows of ${this.result.target} match ${this.result.source}\n-- Written by LiftOff ${new Date().toISOString()}. Review before running.\n`
    const fq = (t: DataTable) => (t.schema ? `${dl.q(t.schema)}.${dl.q(t.name)}` : dl.q(t.name))
    const write = (t: DataTable) => rowWriter(this.a.engine, t)
    if (doDelete) {
      for (const id of [...order].reverse()) {
        const d = this.diffs.get(id)!
        if (!d.table.key.length) {
          // One statement (one pass over the table) per HEAP_DELETE distinct rows; their values above it.
          for (const [hashes, rows] of await this.byHash(this.b, d.table, d.onlyInTarget)) {
            yield hashes.map(([h, n]) => `-- ${n > 1 ? `${n} copies of ` : ''}${JSON.stringify(rows.get(keyId([h])))}`).join('\n') + `\n${dl.deleteCopies(d.table, hashes, rows)}\n`
          }
          continue
        }
        for (let i = 0; i < d.onlyInTarget.length; i += 1000) {
          yield d.onlyInTarget.slice(i, i + 1000).map(write(d.table).remove).join('\n') + '\n'
        }
      }
    }
    for (const id of order) {
      const d = this.diffs.get(id)!
      const t = d.table
      const cols = t.columns
      if (doInsert && d.onlyInSource.length) {
        if (isMs && t.identity) yield `SET IDENTITY_INSERT ${fq(t)} ON;\n`
        const read = t.key.length ? 1000 : HEAP_READ
        for (let i = 0; i < d.onlyInSource.length; i += read) {
          const keys = d.onlyInSource.slice(i, i + read)
          const found = await dl.rows(this.a, t, keys)
          // One INSERT per key, so each copy of a duplicated row (no key) is inserted.
          const rows = keys.map((k) => found.get(keyId(k))).filter((r) => r !== undefined)
          for (let j = 0; j < rows.length; j += 1000) {
            yield rows.slice(j, j + 1000).map(write(t).insert).join('\n') + '\n'
          }
        }
        if (isMs && t.identity) yield `SET IDENTITY_INSERT ${fq(t)} OFF;\n`
      }
      if (doUpdate && d.different.length) {
        for (let i = 0; i < d.different.length; i += 1000) {
          const keys = d.different.slice(i, i + 1000)
          const [ra, rb] = await Promise.all([dl.rows(this.a, t, keys), dl.rows(this.b, t, keys)])
          const out: string[] = []
          for (const k of keys) {
            const [s, o] = [ra.get(keyId(k)), rb.get(keyId(k))]
            if (!s || !o) continue
            // Only the columns that differ (never the key: rows are matched on it).
            const set = cols.flatMap((c, j) => (s[j] !== o[j] && !t.key.includes(c.name) ? [j] : []))
            if (set.length) out.push(write(t).update(k, s, set))
          }
          if (out.length) yield out.join('\n') + '\n'
        }
      }
    }
  }

  /** Row hashes with their number of copies, one batch per delete statement, with the rows' values (for the comment above it). */
  private async byHash(c: Conn, t: DataTable, keys: Key[]): Promise<[[string, number][], Map<string, (string | null)[]>][]> {
    const copies = new Map<string, number>()
    for (const [h] of keys) copies.set(h, (copies.get(h) ?? 0) + 1)
    const all = [...copies]
    const out: [[string, number][], Map<string, (string | null)[]>][] = []
    for (let i = 0; i < all.length; i += HEAP_READ) {
      const read = all.slice(i, i + HEAP_READ)
      const rows = await dialectOf(c).rows(c, t, read.map(([h]) => [h]))
      for (let j = 0; j < read.length; j += HEAP_DELETE) out.push([read.slice(j, j + HEAP_DELETE), rows])
    }
    return out
  }

  /** Runs the script on the target, in one transaction; nothing changes when a statement fails. */
  async apply(tables?: string[], what?: { insert?: boolean; update?: boolean; delete?: boolean }, log: Log = quiet): Promise<{ statements: number }> {
    const b = this.b
    let statements = 0
    await b.batch(dialect[b.engine].begin)
    try {
      for await (const chunk of this.script(tables, what)) {
        const body = chunk.split('\n').filter((l) => l && !l.startsWith('--')).join('\n')
        if (!body) continue
        await b.batch(body)
        statements += body.split('\n').length
      }
    } catch (e) {
      await b.batch('ROLLBACK').catch(() => {})
      throw e
    }
    await b.batch('COMMIT')
    log('info', `Applied ${statements} statement(s) to ${this.result.target}`)
    return { statements }
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.a.close(), this.b.close()])
  }
}

/** Tables in an order where a table comes after the tables it references (cycles: as listed). */
export function parentsFirst(tables: string[], fks: [string, string][]): string[] {
  const set = new Set(tables)
  const deps = new Map(tables.map((t) => [t, new Set(fks.filter(([c, p]) => c === t && p !== t && set.has(p)).map(([, p]) => p))]))
  const out: string[] = []
  const done = new Set<string>()
  const visit = (t: string, path: Set<string>) => {
    if (done.has(t) || path.has(t)) return
    path.add(t)
    for (const p of deps.get(t) ?? []) visit(p, path)
    path.delete(t)
    done.add(t)
    out.push(t)
  }
  for (const t of [...tables].sort()) visit(t, new Set())
  return out
}
