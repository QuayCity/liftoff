// `-- liftoff:batch 5000`: a script with one UPDATE or DELETE that limits itself to that many rows.
// It is repeated, a transaction each time, until it changes nothing. That is only safe when a row
// that was changed is not picked again, which is checked before anything runs.

import type { Engine } from './config.ts'
import { dialect, type Conn } from './db.ts'
import { DbError } from './errors.ts'
import type { Batch } from './migration.ts'
import { nameAt, statements } from './rules.ts'
import { tokenize, type Token } from './sql.ts'

/** The one statement of a batch script, without the `;`. `table`: what it changes, as written. */
type Statement = { sql: string; verb: 'UPDATE' | 'DELETE'; table: string }

const word = (t: Token) => t.up.replace(/^"/, '').toLowerCase()

/** The statement, or why the script cannot run in batches. */
export function batchStatement(sql: string, engine: Engine): Statement | string {
  const tokens = tokenize(sql, engine)
  const all = statements(tokens)
  const s = all[0]
  if (all.length !== 1 || (s[0].up !== 'UPDATE' && s[0].up !== 'DELETE')) return 'it must have exactly one statement, an UPDATE or a DELETE'
  const verb = s[0].up
  const end = tokens.find((t) => t.up === ';' && t.at > s[0].at)?.at ?? sql.length
  const top = s[0].depth
  const at = (w: string) => s.findIndex((t) => t.up === w && t.depth === top)
  const where = at('WHERE')
  if (where < 0) return 'it needs a WHERE that leaves out the rows that are done'

  let i = 1
  if (s[i]?.up === 'TOP') i = s[i + 1]?.up === '(' ? s.findIndex((t, k) => k > i && t.up === ')') + 1 : i + 2
  if (s[i]?.up === 'FROM') i++
  if (s[i]?.up === 'ONLY') i++
  const target = nameAt(s, i)[1]
  let from = i
  // SQL Server: UPDATE o SET … FROM dbo.orders AS o
  for (let k = target; k < s.length; k++) {
    if (target - i !== 1 || s[k].depth !== top || (s[k].up !== 'FROM' && s[k].up !== 'JOIN')) continue
    const after = nameAt(s, k + 1)[1]
    if (word(s[s[after]?.up === 'AS' ? after + 1 : after] ?? s[k]) === word(s[i])) from = k + 1
  }
  const to = nameAt(s, from)[1]
  const table = sql.slice(s[from].at, s[to]?.at ?? end).trim()

  if (verb === 'UPDATE') {
    const set = at('SET')
    const stop = s.findIndex((t, k) => k > set && t.depth === top && (t.up === 'FROM' || t.up === 'WHERE' || t.up === 'OUTPUT'))
    const condition = s.slice(where + 1)
    const text = (list: Token[]) => ` ${list.map((t) => t.up).join(' ')} `
    // A column that is set, and that the WHERE looks at. One that is set from itself (n = n + 1)
    // says nothing about being done, unless the WHERE compares with the same expression.
    const done = split(s.slice(set + 1, stop), top).some((a) => {
      const eq = a.findIndex((t) => t.up === '=' && t.depth === top)
      const column = a[eq - 1]
      if (eq < 1 || !column) return false
      const value = a.slice(eq + 1)
      const names = column.up === ')' ? a.slice(1, eq - 1).filter((t) => t.up !== ',') : [column]
      return names.some((c) => condition.some((t) => word(t) === word(c)) && (!value.some((t) => word(t) === word(c)) || text(condition).includes(text(value))))
    })
    if (!done) return 'an UPDATE is repeated until no row is left, so its WHERE must leave out the rows that are done, by a column it sets: SET checked = 1 … WHERE checked = 0'
  }
  return { sql: sql.slice(0, end), verb, table }
}

/** A list's items, at its commas. */
function split(list: Token[], depth: number): Token[][] {
  const out: Token[][] = [[]]
  for (const t of list) t.up === ',' && t.depth === depth ? out.push([]) : out.at(-1)!.push(t)
  return out
}

/** Repeats the statement until it changes nothing; what is done stays done when it stops halfway. */
export async function runBatches(c: Conn, s: Statement, b: Batch, limit: number | undefined, check: () => Promise<void>, say: (message: string) => void): Promise<{ batches: number; rows: number }> {
  // ponytail: counts the table once, which takes a while on a very large one, but far less than changing it.
  const count = async () => Number((await c.query(`SELECT COUNT(*) FROM ${s.table}`))[0][0])
  let size = s.verb === 'UPDATE' ? await count() : Infinity
  let [batches, rows, said] = [0, 0, Date.now()]
  const done = () => `${rows.toLocaleString('en')} row(s) in ${batches} batch(es)`
  for (;;) {
    let n: number
    try {
      await check()
      await c.batch(dialect[c.engine].begin)
      if (limit) await c.limit?.(limit)
      try {
        n = await c.change(s.sql)
      } finally {
        if (limit) await c.limit?.(undefined).catch(() => {})
      }
      if (n > b.rows) throw new DbError(`one run changes ${n.toLocaleString('en')} rows, more than the ${b.rows.toLocaleString('en')} of its -- liftoff:batch; the statement must limit itself`)
      if (rows + n > size && rows + n > (size = await count())) throw new DbError(`it changed ${(rows + n).toLocaleString('en')} rows of a table that has ${size.toLocaleString('en')}: it keeps changing the same rows, so its WHERE does not leave out what is done`)
      await c.batch('COMMIT')
    } catch (e) {
      await c.batch('ROLLBACK').catch(() => {})
      if (batches) say(`${done()} are done and stay; the next run goes on from there`)
      throw e
    }
    if (n === 0) return { batches, rows }
    batches++
    rows += n
    if (Date.now() - said > 5000) {
      said = Date.now()
      say(done())
    }
    if (b.pause) await new Promise((r) => setTimeout(r, b.pause * 1000))
  }
}
