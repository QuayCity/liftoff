import assert from 'node:assert/strict'
import { test } from 'node:test'
import { batchStatement, runBatches } from './batch.ts'
import type { Engine } from './config.ts'
import type { Conn } from './db.ts'

test('batches: only one UPDATE or DELETE that leaves out the rows that are done', () => {
  const ok = (engine: Engine, sql: string, table: string) => {
    const s = batchStatement(sql, engine)
    assert.ok(typeof s !== 'string', `${sql}: ${s}`)
    assert.equal(s.table, table)
    return s.sql
  }
  const no = (engine: Engine, sql: string, why: RegExp) => assert.match(batchStatement(sql, engine) as string, why)
  assert.equal(ok('postgresql', "-- liftoff:batch 5\nupdate shop.orders set state = 'done; x' where id in (select id from shop.orders where state = 'new' limit 5);\n-- end\n", 'shop.orders').at(-1), ')')
  assert.match(ok('mysql', "delete from `order` where state = 'old' limit 5", '`order`'), /limit 5$/)
  assert.match(ok('postgresql', "update t set state = 'b' where id in (select id from t where state = 'a' limit 5) and note <> 'x'", 't'), /'x'$/)
  ok('sqlserver', 'UPDATE TOP (5) o SET checked = 1 FROM dbo.[order lines] AS o WHERE o.checked = 0\nGO\n', 'dbo.[order lines]')
  ok('sqlserver', 'DELETE TOP (5) FROM dbo.log WHERE at < 5', 'dbo.log')
  ok('oracle', 'update jobs set (a, b) = (select 1, 2 from dual) where b = 0 and rownum <= 5;', 'jobs')
  // From itself: fine when another column says it is done, or the WHERE compares with the new value.
  ok('postgresql', 'update t set cents = cents * 100, converted = true where converted = false', 't')
  ok('postgresql', 'update t set mail = lower(mail) where mail <> lower(mail)', 't')
  no('postgresql', 'update t set n = n + 1 where n < 100', /leave out the rows that are done/)
  no('postgresql', 'update t set state = 1 where id < 100', /leave out the rows that are done/)
  no('postgresql', 'update t set state = 1', /WHERE/)
  no('postgresql', 'delete from t', /WHERE/)
  no('sqlserver', 'DELETE a WHERE x = 1 DELETE b WHERE x = 1', /exactly one statement/)
  no('postgresql', 'insert into t select 1', /exactly one statement/)
  no('postgresql', '-- nothing\n', /exactly one statement/)
})

test('batches: what is done stays when it stops halfway, and the size and the rows are watched', async () => {
  const run = async (changes: (number | Error)[], tableRows = 1000, sql = 'update t set a = 1 where a = 0') => {
    const did: string[] = []
    const said: string[] = []
    const c = {
      engine: 'PostgreSQL',
      batch: async (q: string) => void did.push(q),
      query: async () => [[tableRows]],
      change: async () => {
        const n = changes.shift()!
        if (n instanceof Error) throw n
        return n
      },
    } as unknown as Conn
    const s = batchStatement(sql, 'postgresql')
    assert.ok(typeof s !== 'string')
    const result = await runBatches(c, s, { rows: 10, pause: 0 }, undefined, async () => {}, (m) => said.push(m)).catch((e: Error) => `${e.message} | ${said.join(' ')}`)
    return [result, did.filter((q) => q === 'COMMIT').length, did.at(-1)]
  }
  assert.deepEqual(await run([10, 10, 3, 0]), [{ batches: 3, rows: 23 }, 4, 'COMMIT'])
  assert.deepEqual(await run([0]), [{ batches: 0, rows: 0 }, 1, 'COMMIT'])
  const halfway = await run([10, 10, new Error('gone')])
  assert.match(String(halfway[0]), /gone.*20 row\(s\) in 2 batch\(es\) are done and stay/)
  assert.deepEqual(halfway.slice(1), [2, 'ROLLBACK'])
  assert.match(String((await run([11]))[0]), /more than the 10/)
  assert.match(String((await run([10, 10, 10], 25))[0]), /keeps changing the same rows/)
  assert.deepEqual((await run([10, 10, 10, 0], 5, 'delete from t where a = 0'))[0], { batches: 3, rows: 30 }, 'rows may be added while a DELETE runs')
})
