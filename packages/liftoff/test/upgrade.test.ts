// A database deployed with an earlier release goes on with this version. LIFTOFF_TEST_OLD is a folder
// with released programs named liftoff-<version> (.exe on Windows); without it, this is skipped.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import * as activity from '../src/core/activity.ts'
import type { Environment } from '../src/core/config.ts'
import { MySqlConn } from '../src/core/mysql.ts'
import { OracleConn } from '../src/core/oracle.ts'
import * as runner from '../src/core/runner.ts'
import { msDatabases, pgSchemaReset, project, sql } from './helpers.ts'

const folder = process.env.LIFTOFF_TEST_OLD
const old = folder ? fs.readdirSync(folder).filter((f) => /^liftoff-\d/.test(f)).sort() : []
const { LIFTOFF_TEST_PG: pg, LIFTOFF_TEST_MSSQL: ms, LIFTOFF_TEST_MYSQL: my, LIFTOFF_TEST_ORACLE: ora } = process.env

type P = ReturnType<typeof project>
const engines: [engine: Parameters<typeof project>[0], url: string | undefined, empty: (p: P) => Promise<void>, extra?: Partial<Environment>][] = [
  ['sqlite', 'sqlite:upgrade.db', async (p) => fs.rmSync(path.join(p.dir, 'upgrade.db'), { force: true })],
  ['postgresql', pg && `${pg}/shop_test`, (p) => sql(p.cfg(), 'test', pgSchemaReset)],
  ['sqlserver', ms && `${ms};databaseName=lo_upgrade`, () => msDatabases(ms!, ['lo_upgrade'])],
  ['mysql', my && `${my}/lo_upgrade`, async () => {
    const c = await MySqlConn.open('admin', { url: `${my}/mysql`, role: 'prod', allow_clean: false, placeholders: {} })
    await c.batch('DROP DATABASE IF EXISTS lo_upgrade; CREATE DATABASE lo_upgrade')
    await c.close()
  }],
  ['oracle', ora?.replace(/\/\/[^@/]*@/, '//'), async () => {
    const c = await OracleConn.open('admin', { url: ora!, role: 'prod', allow_clean: false, placeholders: {} })
    await c.batch("BEGIN EXECUTE IMMEDIATE 'DROP USER lo_upgrade CASCADE'; EXCEPTION WHEN OTHERS THEN IF SQLCODE != -1918 THEN RAISE; END IF; END;\n/\nCREATE USER lo_upgrade IDENTIFIED BY Liftoff_2026 QUOTA UNLIMITED ON users; GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW TO lo_upgrade;")
    await c.close()
  }, { user: 'lo_upgrade', password: 'Liftoff_2026' }],
]

describe('upgrade', { concurrency: true }, () => {
for (const [engine, url, empty, extra] of engines) {
  test(`a ${engine} database deployed with ${old.join(', ') || 'an earlier release'} goes on with this version`, { skip: !old.length ? 'set LIFTOFF_TEST_OLD' : !url && `no ${engine} to test on` }, async () => {
    for (const program of old) {
      const p = project(engine, [['test', url!, 'test', extra]])
      await empty(p)
      p.write('V0001__orders.sql', 'create table orders (id int not null primary key, note varchar(100));\n')
      p.write('V0002__more.sql', "insert into orders (id, note) values (1, 'é');\n")
      p.write('U0002__more.sql', 'delete from orders where id = 1;\n')
      p.write('R__order_notes.sql', engine === 'sqlite' ? 'drop view if exists order_notes;\ncreate view order_notes as select note from orders;\n' : engine === 'sqlserver' ? 'create or alter view order_notes as select note from orders;\n' : 'create or replace view order_notes as select note from orders;\n')
      const r = spawnSync(path.resolve(folder!, program), ['-C', p.dir, '-e', 'test', 'migrate'], { encoding: 'utf8', env: { ...process.env, LIFTOFF_NO_KEYRING: '1' }, cwd: p.dir })
      assert.equal(r.status, 0, `${program}: ${r.stderr}`)
      const cfg = p.cfg()
      assert.deepEqual((await runner.validateEnv(cfg, 'test')).map((i) => i.state), ['applied', 'applied', 'applied'], program)
      assert.equal((await runner.migrate(cfg, 'test')).applied.length, 0, `${program}: nothing runs again`)
      p.write('V0003__next.sql', 'create table next_one (id int);\n')
      p.write('U0003__next.sql', 'drop table next_one;\n')
      assert.deepEqual((await runner.migrate(cfg, 'test')).applied.map((a) => a.script), ['V0003__next.sql'], program)
      // Its own script, and then the one the earlier release ran.
      await runner.undo(cfg, 'test')
      await runner.undo(cfg, 'test')
      assert.equal((await runner.info(cfg, 'test')).find((i) => i.script === 'V0002__more.sql')?.state, 'pending', program)
      const [env] = await activity.overview(cfg, 20, 'test')
      assert.ok(env.activity.filter((a) => a.operation === 'migrate').length >= 2, `${program}: its runs are in the list too`)
    }
  })
}
})
