// Data compare on PostgreSQL: the queries that count, hash and read rows (see datacompare.ts).

import { quoteIdent } from './db.ts'
import type { PgConn } from './postgres.ts'
import { HEAP_READ, filtered, integerKey, keyId, type DataColumn, type DataTable, type Dialect } from './datadialect.ts'

export const pg: Dialect = {
  q: quoteIdent,
  async tables(c, schemas) {
    const pc = c as PgConn
    const cols = await pc.rows(
      `select n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attgenerated <> '', a.attidentity = 'a'
         from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
        where c.relkind in ('r', 'p') and not c.relispartition and n.nspname = any($1) and a.attnum > 0 and not a.attisdropped
        order by 1, 2, a.attnum`,
      [schemas],
    )
    // The primary key, else the smallest unique index on columns that cannot be null.
    const keys = await pc.rows(
      `select distinct on (n.nspname, c.relname) n.nspname, c.relname,
              (select array_agg(a.attname::text order by k.ord) from unnest(i.indkey) with ordinality k(attnum, ord)
                 join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum)
         from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = any($1) and (i.indisprimary or i.indisunique) and i.indexprs is null and i.indpred is null
          and not exists (select 1 from unnest(i.indkey) k(attnum) join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum where not a.attnotnull)
        order by n.nspname, c.relname, i.indisprimary desc, i.indnatts`,
      [schemas],
    )
    const out = new Map<string, DataTable & { allColumns: Map<string, DataColumn> }>()
    for (const [schema, name, col, type, generated, always] of cols as [string, string, string, string, boolean, boolean][]) {
      const id = `${schema}.${name}`
      if (!out.has(id)) out.set(id, { schema, name, key: [], columns: [], identity: false, allColumns: new Map() })
      // GENERATED ALWAYS AS IDENTITY: inserts with a value need OVERRIDING SYSTEM VALUE.
      if (always) out.get(id)!.identity = true
      if (!generated) out.get(id)!.allColumns.set(col, { name: col, type, text: 'plain' })
    }
    for (const [schema, name, key] of keys as [string, string, string[]][]) {
      const t = out.get(`${schema}.${name}`)
      if (t) t.key = key
    }
    return out
  },
  async foreignKeys(c, schemas) {
    return (await (c as PgConn).rows(
      `select sn.nspname || '.' || sc.relname, tn.nspname || '.' || tc.relname from pg_constraint k
         join pg_class sc on sc.oid = k.conrelid join pg_namespace sn on sn.oid = sc.relnamespace
         join pg_class tc on tc.oid = k.confrelid join pg_namespace tn on tn.oid = tc.relnamespace
        where k.contype = 'f' and sn.nspname = any($1)`,
      [schemas],
    )) as [string, string][]
  },
  async estimate(c, t) {
    const [n] = await (c as PgConn).row(`select reltuples::bigint from pg_class where oid = $1::regclass`, [`${quoteIdent(t.schema)}.${quoteIdent(t.name)}`])
    return Number(n)
  },
  async fingerprint(c, t) {
    const [n, sum] = await (c as PgConn).row(`select count(*), coalesce(sum(${pgRowHash(t)}), 0)::text from ${pgFrom(t)}`)
    return [Number(n), String(sum)]
  },
  async buckets(c, t, mask) {
    const rows = await (c as PgConn).rows(`select ${pgKeyHash(t)} & $1 b, count(*), sum(${pgRowHash(t)})::text from ${pgFrom(t)} group by 1`, [mask])
    return rows.map(([b, n, s]) => [Number(b), Number(n), String(s)])
  },
  async pairs(c, t, mask, buckets) {
    // IN (select unnest(…)), not = any($2): PostgreSQL checks a parameter array element by element for
    // every row, so 65,000 differing buckets times 2,000,000 rows took minutes; a set is hashed once.
    const where = buckets ? ` where ${pgKeyHash(t)} & $1 in (select unnest($2::int[]))` : ''
    const rows = await (c as PgConn).rows(`select ${[...t.key.map((k) => `t.${quoteIdent(k)}::text`), `${pgRowHash(t)}::text`].join(', ')} from ${pgFrom(t)}${where}`, buckets ? [mask, buckets] : [])
    return rows.map((r) => [r.slice(0, t.key.length).map(String), String(r[t.key.length])])
  },
  async rows(c, t, keys) {
    const out = new Map<string, (string | null)[]>()
    if (!t.key.length) {
      // By row hash: one scan per batch, hashing every row as the comparison did.
      for (let i = 0; i < keys.length; i += HEAP_READ) {
        const hashes = [...new Set(keys.slice(i, i + HEAP_READ).map((k) => k[0]))]
        const rows = await (c as PgConn).rows(
          `select h::text, ${t.columns.map((col) => `t.${quoteIdent(col.name)}::text`).join(', ')} from (select ${pgRowHash(t)} h, t.* from ${pgFrom(t)}) t where h in (select unnest($1::bigint[]))`,
          [hashes],
        )
        for (const r of rows) out.set(keyId([String(r[0])]), r.slice(1).map((v) => (v === null ? null : String(v))))
      }
      return out
    }
    const keyCols = t.key.map((k) => t.columns.find((c) => c.name === k)!)
    for (let i = 0; i < keys.length; i += 5000) {
      const batch = keys.slice(i, i + 5000)
      const arrays = t.key.map((_, j) => batch.map((k) => k[j]))
      const vals = keyCols.map((col, j) => `v.k${j}::${col.type}`).join(', ')
      const rows = await (c as PgConn).rows(
        `select ${t.key.map((k) => `t.${quoteIdent(k)}::text`).join(', ')}, ${t.columns.map((col) => `t.${quoteIdent(col.name)}::text`).join(', ')}
           from ${pgFrom(t)} where (${t.key.map((k) => `t.${quoteIdent(k)}`).join(', ')}) in
           (select ${vals} from unnest(${t.key.map((_, j) => `$${j + 1}::text[]`).join(', ')}) v(${t.key.map((_, j) => `k${j}`).join(', ')}))`,
        arrays,
      )
      for (const r of rows) out.set(keyId(r.slice(0, t.key.length).map(String)), r.slice(t.key.length).map((v) => (v === null ? null : String(v))))
    }
    return out
  },
  literal(col, v) {
    return v === null ? 'NULL' : `'${v.replaceAll("'", "''")}'::${col.type}`
  },
  deleteCopies(t, copies) {
    // One pass: hash only the rows looked for, number the copies of each, keep the first n.
    const fq = `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`
    const values = copies.map(([h, n]) => `(${h}::bigint, ${n})`).join(', ')
    return `DELETE FROM ${fq} WHERE ctid IN (SELECT x.ctid FROM (SELECT t.ctid, ${pgRowHash(t)} AS h, row_number() OVER (PARTITION BY ${pgRowHash(t)}) AS rn FROM ${pgFrom(t)} WHERE ${pgRowHash(t)} IN (${copies.map(([h]) => h).join(', ')})) x JOIN (VALUES ${values}) v(h, n) ON v.h = x.h AND x.rn <= v.n);`
  },
}

const pgFrom = (t: DataTable) => `${filtered(t, `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`)} t`
const pgRecord = (cols: string[]) => `row(${cols.map((c) => `t.${quoteIdent(c)}`).join(', ')})::text`
/** 60 bits of the md5 of the row's text (record output is unambiguous: quotes, NULL as nothing). */
const pgRowHash = (t: DataTable) => `('x' || substr(md5(${pgRecord(t.columns.map((c) => c.name))}), 1, 15))::bit(60)::bigint`
/** The bucket source: a single integer key as it is, else 32 bits of the md5 of the key (no key: the row hash). */
const pgKeyHash = (t: DataTable) => (!t.key.length ? pgRowHash(t) : integerKey(t, ['smallint', 'integer', 'bigint']) ? `t.${quoteIdent(t.key[0])}` : `('x' || substr(md5(${pgRecord(t.key)}), 1, 8))::bit(32)::int`)
