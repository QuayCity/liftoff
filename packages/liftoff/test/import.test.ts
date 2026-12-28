// `liftoff import` and `import-history` as a person runs them, on SQLite: nothing to set up.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { saveEnvironment } from '../src/core/config.ts'
import { open } from '../src/core/db.ts'

process.env.LIFTOFF_NO_KEYRING ??= '1'
const main = path.join(import.meta.dirname, '../src/cli/main.ts')
const liftoff = (...args: string[]) => {
  const r = spawnSync(process.execPath, [main, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

test('import: preview, a new folder, and the history per database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-import-'))
  const old = path.join(dir, 'old')
  fs.mkdirSync(old)
  fs.writeFileSync(path.join(old, '1_a.up.sql'), 'create table a (id integer);\n')
  fs.writeFileSync(path.join(old, '2_b.up.sql'), 'create table b (id integer);\n')
  let r = liftoff('import', '--from', old, '--preview')
  assert.equal(r.code, 2)
  assert.match(r.err, /--engine/)
  r = liftoff('import', '--from', old, '--preview', '--engine', 'sqlite')
  assert.match(r.out, /nothing written[\s\S]*1_a\.up\.sql {2}-> {2}V1__a\.sql/, r.err)
  assert.equal(liftoff('import', '--from', old, '--engine', 'sqlite').code, 2, 'a new folder has to be named')
  r = liftoff('import', '--from', old, '--to', old, '--engine', 'sqlite', '--output-type', 'json')
  assert.equal(JSON.parse(r.out).error.code, 'LIFTOFF_FOLDER_IN_USE')
  assert.deepEqual(fs.readdirSync(old), ['1_a.up.sql', '2_b.up.sql'])
  const to = path.join(dir, 'new')
  r = liftoff('import', '--from', old, '--to', to, '--engine', 'sqlite')
  assert.equal(r.code, 0, r.err)
  assert.equal(liftoff('init', '--check', '-C', to).out.includes('already has a LiftOff project'), true)

  const url = `sqlite:${dir.replaceAll('\\', '/')}/shop.db`
  const c = await open('x', { url, role: 'test', allow_clean: false, placeholders: {} })
  await c.batch('create table a (id integer); create table schema_migrations (version uint64, dirty bool); insert into schema_migrations values (1, 0);')
  await c.close()
  saveEnvironment(to, 'prod', { url, role: 'prod', allow_clean: false, placeholders: {} }, true, false)
  saveEnvironment(to, 'scratch', { url: `sqlite:${dir.replaceAll('\\', '/')}/scratch.db`, role: 'scratch', allow_clean: true, placeholders: {} }, true, false)
  r = liftoff('-C', to, '-e', 'prod', 'import-history', '--preview')
  assert.match(r.out, /Would record 1[\s\S]*waits for the next migrate: V2__b\.sql/, r.err)
  r = liftoff('-C', to, '-e', 'prod', 'import-history')
  assert.match(r.out, /Recorded 1/, r.err)
  r = liftoff('-C', to, '-e', 'prod', 'migrate', '--output-type', 'json')
  assert.deepEqual(JSON.parse(r.out).result.applied.map((a: { script: string }) => a.script), ['V2__b.sql'])
})
