import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { open } from '../core/db.ts'
import { commands, type Host } from './commands.ts'
import { serverName } from './move.ts'

process.env.LIFTOFF_NO_KEYRING ??= '1'

/** The whole wizard, as its screens call it. */
test('the wizard: read, databases, preview, proof, project, history', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-wiz-')))
  const h: Host = { configDir: path.join(dir, 'config'), log: () => {} }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, a: Record<string, unknown> = {}): Promise<any> => commands[name](a, h)
  const from = path.join(dir, 'old')
  fs.mkdirSync(path.join(from, 'db'), { recursive: true })
  const url = `sqlite:${dir.replaceAll('\\', '/')}/shop.db`
  fs.writeFileSync(path.join(from, '.env'), `DATABASE_URL=${url}\n`)
  fs.writeFileSync(path.join(from, 'db/1_a.sql'), '-- migrate:up\ncreate table a (id integer);\n-- migrate:down\ndrop table a;\n')
  fs.writeFileSync(path.join(from, 'db/2_b.sql'), '-- migrate:up\ncreate table b (id integer);\n')
  const c = await open('x', { url, role: 'test', allow_clean: false, placeholders: {} })
  await c.batch("create table a (id integer); create table schema_migrations (version text); insert into schema_migrations values ('1');")
  await c.close()

  assert.ok((await call('move_tools')).some((t: { id: string; keep: boolean }) => t.id === 'liquibase' && t.keep))
  await assert.rejects(async () => call('project_open', { path: from }), (e: { code?: string; message: string }) => e.code === 'LIFTOFF_OTHER_TOOL' && /dbmate/.test(e.message))
  assert.deepEqual((await call('move_recognise', { from })).map((r: { tool: string }) => r.tool), ['dbmate'])
  const to = path.join(dir, 'new')
  assert.equal((await call('folder_check', { to, from })).state, 'ok')
  assert.equal((await call('folder_check', { to: from, from })).state, 'warn')

  const move: Record<string, unknown> = { tool: 'dbmate', from, to, name: 'shop', engine: null, environments: [] }
  const old = await call('move_read', { move })
  assert.deepEqual([old.engine, old.connections[0].name, old.scripts.length], ['sqlite', 'default', 2])
  move.engine = 'sqlite'
  move.environments = [{ name: 'prod', url, user: null, password: null, role: 'prod', old: 'default' }]
  assert.match((await call('move_test', { move, env: 'prod' })).database, /shop/)
  const made = await call('move_scratch', { move, env: 'prod' })
  assert.match(made.database, /_scratch$/)
  ;(move.environments as unknown[]).push({ name: 'scratch', url: made.url, user: null, password: null, role: 'scratch', old: 'default' })
  assert.equal((await call('move_test', { move, env: 'scratch' })).objects, 0)

  const proof = await call('move_prove', { move, env: 'prod', erase: false })
  assert.deepEqual([proof.recorded, proof.waiting, proof.differences], [['V1__a.sql'], ['V2__b.sql'], []])
  // The scratch database now has what the proof built: a second time it must be said that it may go.
  await assert.rejects(call('move_prove', { move, env: 'prod', erase: false }), /erased/)
  await call('move_prove', { move, env: 'prod', erase: true })
  assert.equal(fs.existsSync(to), false)

  const start = await call('move_start', { move, env: 'prod' })
  assert.match(start.sql, /create table "?a"?/i)
  assert.deepEqual((await call('move_prove', { move: { ...move, start }, env: 'prod', erase: true })).recorded, [start.name])

  const project = await call('move_create', { move, accept: false })
  assert.deepEqual(project.moving, { tool: 'dbmate', name: 'dbmate' })
  assert.deepEqual(await call('move_state', { path: to }), [{ name: 'prod', role: 'prod', recorded: false, error: null }])
  await call('move_record', { path: to, env: 'prod', accept: false })
  assert.deepEqual(await call('move_state', { path: to }), [{ name: 'prod', role: 'prod', recorded: true, error: null }])
  assert.equal((await call('move_finish', { path: to })).moving, null)
})

test('the password in the old settings goes to its own server only', () => {
  const same = [
    ['postgres://db/shop', 'postgres://me@DB:5432/shop_scratch'],
    ['jdbc:sqlserver://db;databaseName=shop', 'sqlserver://db;databaseName=shop_scratch;encrypt=true'],
    ['oracle://db/freepdb1', 'oracle://db:1521/other'],
  ]
  const other = [
    ['postgres://db/shop', 'postgres://db2/shop'], ['postgres://db/shop', 'postgres://db:5433/shop'], ['postgres://db/shop', 'postgres://db/shop?host=db2'],
    ['sqlserver://db;databaseName=shop', 'sqlserver://db2;databaseName=shop'], ['sqlserver://db;databaseName=shop', 'sqlserver://db;portNumber=1444;databaseName=shop'],
    ['jdbc:oracle:thin:@//db:1521/x', 'jdbc:oracle:thin:@//db2:1521/x'], ['postgres://${env.A}/shop', 'postgres://${env.B}/shop'],
  ]
  for (const [a, b] of same) assert.equal(serverName(a), serverName(b), `${a} and ${b}`)
  for (const [a, b] of other) assert.notEqual(serverName(a), serverName(b), `${a} and ${b}`)
})
