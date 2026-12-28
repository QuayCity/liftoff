// What data compare (datacompare.ts) asks of each engine, and what the engines share.

import type { Conn } from './db.ts'

/** A column as both sides have it; only columns in both, and not computed, are compared. */
export type DataColumn = { name: string; type: string; /** how values become text and back (SQL Server, MySQL) */ text: 'plain' | 'binary' | 'clr' | 'float' | 'datetime' | 'number' }

/** A table as compared. */
export type DataTable = {
  schema: string
  name: string
  /** the key columns: the primary key, else a unique index on non-null columns; empty: whole rows are compared */
  key: string[]
  columns: DataColumn[]
  /** inserts with the key's value need IDENTITY_INSERT (SQL Server) or OVERRIDING SYSTEM VALUE (PostgreSQL) */
  identity: boolean
  /** only the rows this SQL condition holds for (reference data) */
  filter?: string
}

/** A row's key, each part as text; for a table without a key, the row hash (one entry per copy). */
export type Key = string[]

export interface Dialect {
  q(name: string): string
  /** tables, columns, keys in the schemas */
  tables(c: Conn, schemas: string[]): Promise<Map<string, DataTable & { allColumns: Map<string, DataColumn> }>>
  /** (child, parent) table pairs by foreign key, for the order of statements */
  foreignKeys(c: Conn, schemas: string[]): Promise<[string, string][]>
  /** the database's own estimate of the rows (no scan); -1 when it has none */
  estimate(c: Conn, t: DataTable): Promise<number>
  /** total rows and fingerprint */
  fingerprint(c: Conn, t: DataTable): Promise<[number, string]>
  /** per bucket of the key hash: [bucket, rows, fingerprint] */
  buckets(c: Conn, t: DataTable, mask: number): Promise<[number, number, string][]>
  /** (key parts, row hash) for the rows in these buckets (all rows when `buckets` is undefined) */
  pairs(c: Conn, t: DataTable, mask: number, buckets: number[] | undefined): Promise<[Key, string][]>
  /** the rows with these keys, every compared column as text */
  rows(c: Conn, t: DataTable, keys: Key[]): Promise<Map<string, (string | null)[]>>
  literal(col: DataColumn, v: string | null): string
  /** one statement deleting `n` copies of each row by its row hash (tables without a key); `rows`: their values by hash */
  deleteCopies(t: DataTable, copies: [string, number][], rows: Map<string, (string | null)[]>): string
}

/** `schema.table`; MySQL tables are in the URL's database and go by their name alone. */
export const tableName = (t: { schema: string; name: string }) => (t.schema ? `${t.schema}.${t.name}` : t.name)
/** What a table's rows are read from. The line end closes a comment in the condition. */
export const filtered = (t: DataTable, table: string) => (t.filter ? `(SELECT * FROM ${table} WHERE ${t.filter}\n)` : table)
export const keyId = (k: Key) => JSON.stringify(k)

export const integerKey = (t: DataTable, types: string[]) => t.key.length === 1 && types.includes(t.columns.find((c) => c.name === t.key[0])?.type ?? '')

export const toPairs = (t: DataTable, rows: unknown[][]): [Key, string][] => rows.map((r) => [r.slice(0, t.key.length).map(String), String(r[t.key.length])])

/**
 * Tables without a key: reading rows by their hash, and deleting by it, reads the whole table each
 * time, so do it for many rows at once. Measured on a 300,000-row heap with 40,000 differing rows.
 */
export const HEAP_READ = 50_000
