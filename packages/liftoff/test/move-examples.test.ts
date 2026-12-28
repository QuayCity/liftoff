// Every example project of examples/moving through the wizard, with the calls the screens make: with
// its own scripts where they can be kept, and with a new start. The databases are what the tools
// themselves made (scripts/move-examples.ts writes them down again).

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { Config, type Engine } from '../src/core/config.ts'
import { open, withConn } from '../src/core/db.ts'
import { diffSchemas, modelOf } from '../src/core/diff.ts'
import { finish } from '../src/core/move.ts'
import * as runner from '../src/core/runner.ts'
import { toolById, TOOLS, type ToolId } from '../src/core/tools.ts'
import { commands } from '../src/host/commands.ts'
import { msDatabases } from './helpers.ts'

const root = path.join(import.meta.dirname, '../../../examples/moving')
const { LIFTOFF_TEST_PG: pg, LIFTOFF_TEST_MSSQL: ms, LIFTOFF_TEST_MYSQL: my } = process.env

type Example = {
  name: string; tool: ToolId; engine: Engine
  /** scripts of the new project, when the old ones are kept (undo scripts not counted) */
  scripts?: number
  /** what else the person answers in the wizard */
  answers?: Record<string, unknown>
  /** every schema with something in it */
  schemas: string[]
}
const EXAMPLES: Example[] = [
  { name: 'flyway', tool: 'flyway', engine: 'sqlserver', scripts: 6, schemas: ['dbo', 'sales', 'reports'] },
  { name: 'flyway-postgresql', tool: 'flyway', engine: 'postgresql', scripts: 4, schemas: ['shop', 'audit', 'reports'] },
  { name: 'liquibase', tool: 'liquibase', engine: 'postgresql', scripts: 6, answers: { contexts: { dev: ['test'], scratch: ['test'] } }, schemas: ['public', 'sales'] },
  { name: 'atlas', tool: 'atlas', engine: 'postgresql', scripts: 3, schemas: ['public', 'sales'] },
  { name: 'dbup', tool: 'dbup', engine: 'sqlserver', scripts: 3, answers: { variables: { Owner: 'WebShop' } }, schemas: ['dbo', 'sales'] },
  { name: 'golang-migrate', tool: 'golang-migrate', engine: 'mysql', scripts: 4, schemas: [] },
  { name: 'dbmate', tool: 'dbmate', engine: 'postgresql', scripts: 3, schemas: ['public', 'sales'] },
  { name: 'efcore', tool: 'efcore', engine: 'sqlserver', schemas: ['dbo', 'sales'] },
  { name: 'alembic', tool: 'alembic', engine: 'postgresql', schemas: ['public', 'sales'] },
  { name: 'ssdt', tool: 'ssdt', engine: 'sqlserver', schemas: ['dbo', 'sales'] },
  { name: 'pgroll', tool: 'pgroll', engine: 'postgresql', schemas: ['public'] },
  { name: 'bytebase', tool: 'bytebase', engine: 'postgresql', schemas: ['public', 'sales'] },
  { name: 'none', tool: 'none', engine: 'sqlite', schemas: [] },
]

const env = (url: string) => ({ url, role: 'test' as const, allow_clean: false, placeholders: {} })

/** Three databases: the old one as its tool left it, one to build on, and an empty one. */
async function databases(e: Example): Promise<[old: string, scratch: string, empty: string]> {
  const names = ['shop_ex', 'shop_ex_scratch', 'shop_ex_new']
  let urls: string[]
  if (e.engine === 'sqlite') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-exdb-')).replaceAll('\\', '/')
    urls = names.map((n) => `sqlite:${dir}/${n}.db`)
  } else if (e.engine === 'sqlserver') {
    await msDatabases(ms!, names)
    urls = names.map((n) => `${ms};databaseName=${n}`)
  } else {
    const c = await open('admin', env(e.engine === 'mysql' ? `${my}/mysql` : `${pg}/postgres`))
    for (const n of names) {
      await c.batch(`DROP DATABASE IF EXISTS ${n}${e.engine === 'mysql' ? '' : ' WITH (FORCE)'}`)
      await c.batch(`CREATE DATABASE ${n}`)
    }
    await c.close()
    urls = names.map((n) => `${e.engine === 'mysql' ? my : pg}/${n}`)
  }
  await withConn('old', env(urls[0]), (c) => c.script(fs.readFileSync(path.join(root, e.name, 'database.sql'), 'utf8'), false))
  return urls as [string, string, string]
}

async function wizard(e: Example, start: boolean): Promise<void> {
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => commands[name](args, { log: () => {}, configDir: path.dirname(to) } as never)
  const [old, scratch, empty] = await databases(e)
  const from = e.tool === 'none' ? '' : path.join(root, e.name, 'project')
  // Declared before the first call: the host keeps its list of recent projects next to it.
  const to = path.join(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-ex-'))), 'new')
  if (from && e.tool !== 'bytebase') assert.equal((await call('move_recognise', { from }))[0].tool, e.tool)
  const move: Record<string, unknown> = { tool: e.tool, from, to, name: 'shop', engine: e.engine, environments: [], ...e.answers }
  await call('move_read', { move: { ...move, engine: null } })
  await call('move_read', { move })
  move.environments = [['dev', old, 'dev'], ['scratch', scratch, 'scratch']].map(([name, url, role]) => ({ name, url, user: null, password: null, role }))
  if (start) move.start = await call('move_start', { move, env: 'dev' })
  const plan = await call('move_plan', { move })
  const scripts = plan.scripts.filter((s: { name: string }) => /^[VBR]/.test(s.name))
  assert.equal(scripts.length, start ? 1 : e.scripts)
  assert.deepEqual([...plan.schemas].sort(), [...e.schemas].sort(), 'every schema is managed')
  for (const time of ['first', 'second']) {
    const p = await call('move_prove', { move, env: 'dev', erase: true })
    assert.deepEqual(p.differences.map((d: { id: string; before: string; after: string }) => [d.id, d.before, d.after]), [], `the ${time} time`)
    assert.deepEqual([p.recorded.length, p.waiting, p.skipped, p.unknown, p.edited], [scripts.length, [], [], [], []])
  }
  await call('move_create', { move, accept: false })
  const p = await call('move_record', { path: to, env: 'dev', accept: false })
  assert.equal(p.recorded.length, scripts.length)
  finish(to)
  const cfg = Config.load(to)
  assert.deepEqual((await runner.migrate(cfg, 'dev')).applied, [], 'nothing runs twice')

  // The new project builds an empty database that is the same.
  const fresh = new Config(to, cfg.project, new Map([['dev', { ...cfg.env('dev'), url: empty }]]))
  await runner.migrate(fresh, 'dev')
  const [a, b] = await Promise.all([cfg, fresh].map((c) => withConn('dev', c.env('dev'), (conn) => modelOf(c, conn))))
  assert.deepEqual(diffSchemas(a, b).map((d) => d.id), [])
}

test('there is an example for every tool the wizard knows', () => {
  assert.deepEqual([...new Set(EXAMPLES.map((e) => e.tool))].sort(), TOOLS.map((t) => t.id).sort())
  for (const e of EXAMPLES) assert.equal(e.scripts !== undefined, toolById(e.tool)!.keep, e.name)
  assert.deepEqual(fs.readdirSync(root, { withFileTypes: true }).filter((f) => f.isDirectory()).map((f) => f.name).sort(), EXAMPLES.map((e) => e.name).sort())
})
for (const e of EXAMPLES) {
  const [have, needs] = { postgresql: [pg, 'LIFTOFF_TEST_PG'], sqlserver: [ms, 'LIFTOFF_TEST_MSSQL'], mysql: [my, 'LIFTOFF_TEST_MYSQL'], sqlite: ['yes', ''], oracle: [undefined, ''] }[e.engine] as [string | undefined, string]
  const o = { skip: !have && `set ${needs}` }
  if (e.scripts !== undefined) test(`${e.name}: the wizard, keeping the scripts`, o, () => wizard(e, false))
  test(`${e.name}: the wizard, a new start`, o, () => wizard(e, true))
}
