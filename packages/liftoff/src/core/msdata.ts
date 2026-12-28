// Data compare on SQL Server: the queries that count, hash and read rows (see datacompare.ts).

import { typeName } from './msdiff.ts'
import { msQuote } from './names.ts'
import type { SqlServerConn } from './sqlserver.ts'
import type { Conn } from './db.ts'
import { HEAP_READ, filtered, integerKey, keyId, toPairs, type DataColumn, type DataTable, type Dialect } from './datadialect.ts'

export const ms: Dialect = {
  q: msQuote,
  async tables(c, schemas) {
    const sc = c as SqlServerConn
    const cols = await sc.query(
      `SELECT s.name, t.name, c.name, ty.name, ty.is_user_defined, SCHEMA_NAME(ty.schema_id), c.max_length, c.precision, c.scale, c.is_computed, c.is_identity, ty.is_assembly_type
         FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.columns c ON c.object_id = t.object_id JOIN sys.types ty ON ty.user_type_id = c.user_type_id
        WHERE s.name IN (SELECT value FROM STRING_SPLIT(@P1, ',')) AND t.is_ms_shipped = 0
        ORDER BY s.name, t.name, c.column_id`,
      [schemas.join(',')],
    )
    const keys = await sc.query(
      `SELECT s.name, t.name, i.index_id, i.is_primary_key, c.name
         FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
         JOIN sys.columns c ON c.object_id = i.object_id AND c.column_id = ic.column_id
        WHERE s.name IN (SELECT value FROM STRING_SPLIT(@P1, ',')) AND (i.is_primary_key = 1 OR i.is_unique = 1) AND i.has_filter = 0
          AND NOT EXISTS (SELECT 1 FROM sys.index_columns x JOIN sys.columns xc ON xc.object_id = x.object_id AND xc.column_id = x.column_id
                           WHERE x.object_id = i.object_id AND x.index_id = i.index_id AND xc.is_nullable = 1)
        ORDER BY s.name, t.name, i.is_primary_key DESC, i.index_id, ic.key_ordinal`,
      [schemas.join(',')],
    )
    const out = new Map<string, DataTable & { allColumns: Map<string, DataColumn> }>()
    for (const [schema, name, col, type, userDefined, typeSchema, maxLen, precision, scale, computed, identity, clr] of cols as [string, string, string, string, boolean, string, number, number, number, boolean, boolean, boolean][]) {
      const id = `${schema}.${name}`
      if (!out.has(id)) out.set(id, { schema, name, key: [], columns: [], identity: false, allColumns: new Map() })
      const t = out.get(id)!
      if (identity) t.identity = true
      // Computed and rowversion columns are not written, so not compared either.
      if (computed || type === 'timestamp' || type === 'rowversion') continue
      const text: DataColumn['text'] = clr ? 'clr' : ['binary', 'varbinary', 'image'].includes(type) ? 'binary' : ['float', 'real'].includes(type) ? 'float' : ['datetime', 'smalldatetime', 'datetime2', 'datetimeoffset', 'date', 'time'].includes(type) ? 'datetime' : 'plain'
      t.allColumns.set(col, { name: col, type: typeName(type, userDefined && !clr, typeSchema, maxLen, precision, scale), text })
    }
    // The first index per table wins (the primary key sorts first).
    const chosen = new Map<string, number>()
    for (const [schema, name, index, , col] of keys as [string, string, number, boolean, string][]) {
      const id = `${schema}.${name}`
      if (!chosen.has(id)) chosen.set(id, index)
      if (chosen.get(id) === index) out.get(id)?.key.push(col)
    }
    return out
  },
  async foreignKeys(c, schemas) {
    return (await (c as SqlServerConn).query(
      `SELECT OBJECT_SCHEMA_NAME(f.parent_object_id) + '.' + OBJECT_NAME(f.parent_object_id), OBJECT_SCHEMA_NAME(f.referenced_object_id) + '.' + OBJECT_NAME(f.referenced_object_id)
         FROM sys.foreign_keys f WHERE OBJECT_SCHEMA_NAME(f.parent_object_id) IN (SELECT value FROM STRING_SPLIT(@P1, ','))`,
      [schemas.join(',')],
    )) as [string, string][]
  },
  async estimate(c, t) {
    const [[n]] = await (c as SqlServerConn).query(`SELECT COALESCE(SUM(rows), -1) FROM sys.partitions WHERE object_id = OBJECT_ID(@P1) AND index_id IN (0, 1)`, [`${msQuote(t.schema)}.${msQuote(t.name)}`])
    return Number(n)
  },
  async fingerprint(c, t) {
    const [[n, sum]] = await (c as SqlServerConn).query(
      `SELECT COUNT_BIG(*), CAST(COALESCE(SUM(CAST(h AS DECIMAL(38, 0))), 0) AS VARCHAR(40)) FROM (SELECT ${msRowHash(t)} AS h FROM ${msFrom(t)}) x${await msHint(c)}`,
    )
    return [Number(n), String(sum)]
  },
  async buckets(c, t, mask) {
    const rows = await (c as SqlServerConn).query(
      `SELECT b, COUNT_BIG(*), CAST(SUM(CAST(h AS DECIMAL(38, 0))) AS VARCHAR(40)) FROM (SELECT ${msKeyHash(t)} & @P1 AS b, ${msRowHash(t)} AS h FROM ${msFrom(t)}) x GROUP BY b${await msHint(c)}`,
      [mask],
    )
    return rows.map(([b, n, s]) => [Number(b), Number(n), String(s)])
  },
  async pairs(c, t, mask, buckets) {
    const select = `SELECT ${[...t.key.map((k) => msText(t.columns.find((c) => c.name === k)!)), `CAST(${msRowHash(t)} AS VARCHAR(20))`].join(', ')}`
    const hint = await msHint(c)
    if (!buckets) return toPairs(t, await (c as SqlServerConn).query(`${select} FROM ${msFrom(t)}${hint}`))
    // Copy the rows of the differing buckets first, then hash only those: with the filter in the
    // same query, SQL Server hashes every row of the table before filtering.
    const rows = await (c as SqlServerConn).query(
      `SELECT t.* INTO #liftoff_rows FROM ${msFrom(t)} WHERE ${msKeyHash(t)} & @P1 IN (SELECT CAST(value AS INT) FROM STRING_SPLIT(@P2, ','))${hint};
       ${select} FROM #liftoff_rows t${hint};
       DROP TABLE #liftoff_rows;`,
      [mask, buckets.join(',')],
    )
    return toPairs(t, rows)
  },
  async rows(c, t, keys) {
    const out = new Map<string, (string | null)[]>()
    if (!t.key.length) {
      // By row hash: one scan per batch, hashing every row as the comparison did.
      for (let i = 0; i < keys.length; i += HEAP_READ) {
        const hashes = [...new Set(keys.slice(i, i + HEAP_READ).map((k) => k[0]))].join(',')
        const rows = await (c as SqlServerConn).query(
          `SELECT CAST(t.liftoff_h AS VARCHAR(20)), ${t.columns.map(msText).join(', ')}
             FROM (SELECT ${msRowHash(t)} AS liftoff_h, t.* FROM ${msFrom(t)}) t
            WHERE t.liftoff_h IN (SELECT CAST(value AS BIGINT) FROM STRING_SPLIT(@P1, ','))${await msHint(c)}`,
          [hashes],
        )
        for (const r of rows) out.set(keyId([String(r[0])]), r.slice(1).map((v) => (v === null ? null : String(v))))
      }
      return out
    }
    const keyCols = t.key.map((k) => t.columns.find((c) => c.name === k)!)
    for (let i = 0; i < keys.length; i += 5000) {
      // The keys go in as one JSON parameter (no 2,100-parameter limit), joined on their own types.
      const json = JSON.stringify(keys.slice(i, i + 5000))
      const on = keyCols.map((col, j) => `t.${msQuote(col.name)} = ${msFromText(col, `v.k${j}`)}`).join(' AND ')
      const withCols = keyCols.map((_, j) => `k${j} nvarchar(max) '$[${j}]'`).join(', ')
      const rows = await (c as SqlServerConn).query(
        `SELECT ${keyCols.map(msText).join(', ')}, ${t.columns.map(msText).join(', ')} FROM ${msFrom(t)} JOIN OPENJSON(@P1) WITH (${withCols}) v ON ${on}`,
        [json],
      )
      for (const r of rows) out.set(keyId(r.slice(0, t.key.length).map(String)), r.slice(t.key.length).map((v) => (v === null ? null : String(v))))
    }
    return out
  },
  literal(col, v) {
    return v === null ? 'NULL' : msFromText(col, `N'${v.replaceAll("'", "''")}'`)
  },
  deleteCopies(t, copies) {
    // One pass: hash each row once (in the derived table; written out in an IN list, SQL Server
    // hashes the row again for every value: 18 s instead of 1.3 s on 300,000 rows), keep the rows
    // looked for, number the copies of each, delete the first n.
    // The hashes go in as JSON: a VALUES list holds at most 1,000 rows. HASH JOIN reads the JSON
    // once into a hash table; otherwise SQL Server reads it again for every row (46 s instead of
    // 1.7 s for 10,000 rows of a 300,000-row heap).
    const json = `OPENJSON(N'[${copies.map(([h, n]) => `[${h},${n}]`).join(',')}]') WITH (h bigint '$[0]', n int '$[1]')`
    return `WITH d AS (SELECT x.liftoff_h, ROW_NUMBER() OVER (PARTITION BY x.liftoff_h ORDER BY (SELECT NULL)) AS liftoff_rn FROM (SELECT ${msRowHash(t)} AS liftoff_h FROM ${msFrom(t)}) x WHERE x.liftoff_h IN (SELECT v.h FROM ${json} v)) DELETE FROM d WHERE EXISTS (SELECT 1 FROM ${json} v WHERE v.h = d.liftoff_h AND d.liftoff_rn <= v.n) OPTION (HASH JOIN);`
  },
}

/**
 * Hashing a table is CPU work; below its cost threshold SQL Server runs it on one core (100,000
 * rows: 1.3 s instead of 0.26 s on 16 cores). Ask for a parallel plan where the server takes the
 * hint, checked once per connection. Only for LiftOff's own queries, never in a saved script.
 */
const parallelHint = new WeakMap<Conn, Promise<string>>()
function msHint(c: Conn): Promise<string> {
  let h = parallelHint.get(c)
  if (!h) {
    const hint = " OPTION (USE HINT('ENABLE_PARALLEL_PLAN_PREFERENCE'))"
    h = (c as SqlServerConn).query(`SELECT 1${hint}`).then(() => hint, () => '')
    parallelHint.set(c, h)
  }
  return h
}

const msFrom = (t: DataTable) => `${filtered(t, `${msQuote(t.schema)}.${msQuote(t.name)}`)} t`
/**
 * The row as one text: each value as `<length>:<text>`, NULL as `-`. Lengths make it unambiguous
 * (no separator a value could contain), and NULL differs from ''. Three times faster than JSON.
 */
const msRowText = (cols: DataColumn[]) => `CONCAT(${cols.map((c) => `ISNULL(CONCAT(DATALENGTH(${msText(c)}), ':', ${msText(c)}), N'-')`).join(', ')}, N'')`
/** 60 bits of SHA-256 over the row text. */
const msRowHash = (t: DataTable) => `(CAST(SUBSTRING(HASHBYTES('SHA2_256', ${msRowText(t.columns)}), 1, 8) AS BIGINT) & 0x0FFFFFFFFFFFFFFF)`
/** The bucket source: a single integer key as it is, else 32 bits of the hash of the key (no key: the row hash). */
const msKeyHash = (t: DataTable) =>
  !t.key.length ? msRowHash(t) : integerKey(t, ['tinyint', 'smallint', 'int', 'bigint']) ? `t.${msQuote(t.key[0])}` : `CAST(SUBSTRING(HASHBYTES('SHA2_256', ${msRowText(t.key.map((k) => t.columns.find((c) => c.name === k)!))}), 1, 4) AS INT)`
/**
 * The text type a value converts to. (max) makes SQL Server treat every value as a large object,
 * which halves the speed of a pass; it is used only where a value can be longer than 4,000.
 */
function msTextType(c: DataColumn): string {
  const t = c.type.toLowerCase()
  const n = Number(/\((\d+)\)$/.exec(t)?.[1] ?? 0)
  if (c.text === 'clr' || t.endsWith('(max)') || ['xml', 'text', 'ntext', 'image', 'sql_variant'].includes(t)) return c.text === 'binary' || c.text === 'clr' ? 'varchar(max)' : 'nvarchar(max)'
  if (c.text === 'binary') return 2 * n + 2 > 8000 ? 'varchar(max)' : 'varchar(8000)'
  if (/^(var)?char\(/.test(t) && n > 4000) return 'nvarchar(max)'
  return 'nvarchar(4000)'
}

/** A value as text that converts back exactly. */
function msText(c: DataColumn): string {
  const col = `t.${msQuote(c.name)}`
  const to = msTextType(c)
  if (c.text === 'binary') return `CONVERT(${to}, ${col}, 1)`
  if (c.text === 'clr') return `CONVERT(${to}, CONVERT(varbinary(max), ${col}), 1)`
  if (c.text === 'float') return `CONVERT(${to}, ${col}, 3)`
  if (c.text === 'datetime') return `CONVERT(${to}, ${col}, 121)`
  return `CONVERT(${to}, ${col})`
}
/** Text from msText back to the column's type. */
function msFromText(c: DataColumn, text: string): string {
  if (c.text === 'binary') return `CONVERT(${c.type}, ${text}, 1)`
  if (c.text === 'clr') return `CAST(CONVERT(varbinary(max), ${text}, 1) AS ${c.type})`
  if (c.text === 'datetime') return `CONVERT(${c.type}, ${text}, 121)`
  return `CAST(${text} AS ${c.type})`
}
