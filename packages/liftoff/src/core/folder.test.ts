import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { checkFolder } from './folder.ts'
import { recognise } from './tools.ts'

const make = (files: Record<string, string>) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-folder-')))
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    fs.writeFileSync(path.join(dir, f), text)
  }
  return dir
}
const kinds = (c: ReturnType<typeof checkFolder>) => c.findings.map((f) => f.kind)

test('a tool is recognised from its files', () => {
  const cases: Record<string, Record<string, string>> = {
    flyway: { 'conf/flyway.conf': 'flyway.url=x' },
    liquibase: { 'db/changelog.sql': '\n-- Liquibase Formatted SQL\n--changeset a:1\nselect 1;' },
    atlas: { 'migrations/atlas.sum': 'h1:x', 'migrations/1_a.sql': 'select 1;' },
    dbup: { 'Db/Db.csproj': '<PackageReference Include="dbup-sqlserver" Version="6" />' },
    'golang-migrate': { 'm/1_a.up.sql': 'select 1;' },
    dbmate: { 'db/migrations/1_a.sql': '-- migrate:up\nselect 1;' },
    efcore: { 'Migrations/ShopContextModelSnapshot.cs': '' },
    alembic: { 'alembic.ini': '' },
    ssdt: { 'Shop/Shop.sqlproj': '' },
    pgroll: { 'migrations/01.json': '{"operations":[{"create_table":{}}]}' },
  }
  for (const [tool, files] of Object.entries(cases)) assert.deepEqual(recognise(make(files)).map((r) => r.tool), [tool], tool)
  assert.deepEqual(recognise(make({ 'src/main/resources/db/migration/V1__a.sql': '' })).map((r) => r.tool), ['flyway'], 'Flyway inside an application, without a config file')
  assert.deepEqual(recognise(make({ 'package.json': '{}', 'node_modules/x/1_a.up.sql': '', 'q.sql': 'select 1' })), [], 'nothing, and not what is in node_modules')
  assert.deepEqual(recognise(make({ 'liftoff.toml': '', 'migrations/V1__a.sql': '' })), [], 'LiftOff scripts are not Flyway')
})

test('a new or empty folder is fine, and nothing is left in it', () => {
  const dir = make({})
  assert.equal(checkFolder(dir).state, 'ok')
  assert.deepEqual(fs.readdirSync(dir), [])
  const c = checkFolder(path.join(dir, 'a', 'b'))
  assert.deepEqual([c.state, c.exists], ['ok', false])
  assert.equal(fs.existsSync(path.join(dir, 'a')), false)
  const repo = checkFolder(make({ '.git/HEAD': '', 'README.md': '', LICENSE: '', '.gitignore': '' }))
  assert.deepEqual([repo.state, repo.git], ['ok', true])
})

test('a folder another project uses gives a warning, with a folder inside it to take instead', () => {
  const old = make({ 'atlas.sum': '', 'package.json': '{}' })
  const c = checkFolder(old)
  assert.equal(c.state, 'warn')
  assert.deepEqual(kinds(c), ['tool', 'project'])
  assert.match(c.findings[0].message, /Atlas/)
  assert.deepEqual(c.findings[0].files, ['atlas.sum'])
  assert.equal(c.suggestion, path.join(old, 'database'))
  assert.match(checkFolder(old, old).findings[0].message, /old project/)
  assert.deepEqual(kinds(checkFolder(make({ 'notes.txt': '' }))), ['files'])
  assert.deepEqual(kinds(checkFolder(make({ 'Shop.sln': '' }))), ['project'])
})

test('inside another project, and around the old one', () => {
  const old = make({ 'atlas.sum': '' })
  assert.deepEqual(kinds(checkFolder(path.join(old, 'new'), old)), ['inside'])
  const lo = make({ 'liftoff.toml': '' })
  assert.deepEqual(kinds(checkFolder(path.join(lo, 'x', 'new'))), ['inside'])
  const app = make({ 'package.json': '{}', '.git/HEAD': '' })
  assert.equal(checkFolder(path.join(app, 'database')).state, 'ok', 'next to the code of an application is a normal place')
})

test('what stops: a LiftOff project, a file, a name that is taken, a path that is not whole', () => {
  const lo = checkFolder(make({ 'liftoff.toml': '[project]' }))
  assert.deepEqual([lo.state, kinds(lo)[0]], ['stop', 'liftoff'])
  const f = make({ a: '', 'migrations/env.py': '' })
  assert.deepEqual([checkFolder(path.join(f, 'a')).state, kinds(checkFolder(path.join(f, 'a')))[0]], ['stop', 'not_a_folder'])
  const taken = checkFolder(f)
  assert.equal(taken.state, 'stop')
  assert.ok(kinds(taken).includes('taken'))
  assert.equal(taken.suggestion, path.join(f, 'database'))
  assert.equal(checkFolder('shop').state, 'stop')
  assert.equal(checkFolder('  ').state, 'stop')
})
