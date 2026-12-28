// The CLI as a CI pipeline sees it: the real program, exit codes, one JSON object per command on
// stdout, logs on stderr, no prompts (ported from crates/cli/tests/cli.rs). Runs the TypeScript
// CLI, or any other `liftoff` program given in LIFTOFF_CLI (e.g. to compare with an older build).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { translate } from '../src/cli/flyway-args.ts'
import { pgSchemaReset, sql } from './helpers.ts'
import { Config, init, saveEnvironment } from '../src/core/config.ts'
import { keychainDelete } from '../src/core/keychain.ts'

const base = process.env.LIFTOFF_TEST_PG
const main = path.join(import.meta.dirname, '../src/cli/main.ts')

function liftoff(dir: string, args: string[], o: { keychain?: boolean; input?: string } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, LIFTOFF_NO_KEYRING: '1' }
  if (o.keychain) delete env.LIFTOFF_NO_KEYRING
  const [cmd, pre] = process.env.LIFTOFF_CLI ? [process.env.LIFTOFF_CLI, []] : [process.execPath, [main]]
  const r = spawnSync(cmd, [...pre, ...args], { cwd: dir, env, encoding: 'utf8', input: o.input ?? '', stdio: ['pipe', 'pipe', 'pipe'] })
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr }
}

/** In JSON mode stdout is exactly one JSON object. */
function json(r: { stdout: string; stderr: string }) {
  const lines = r.stdout.split('\n').filter((l) => l.trim())
  assert.equal(lines.length, 1, `one JSON object on stdout, got:\n${r.stdout}\nstderr:\n${r.stderr}`)
  return JSON.parse(lines[0])
}

test('Flyway import with choices, and settings over stdin', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-settings-'))
  fs.writeFileSync(path.join(dir, 'flyway.toml'), '[environments.development]\nurl = "jdbc:postgresql://db/dev"\npassword = "fw-secret"\n\n[environments.live]\nurl = "jdbc:postgresql://db/live"\n')

  // The wizard's preview: everything it needs, no password, nothing written.
  let r = liftoff(dir, ['init', '--from-flyway', '--preview', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(json(r).result.planned.map((e: { name: string; role: string }) => [e.name, e.role]), [['development', 'dev'], ['live', 'test']])
  assert.ok(!r.stdout.includes('fw-secret') && !fs.existsSync(path.join(dir, 'liftoff.toml')))
  assert.equal(liftoff(dir, ['init', '--from-flyway', '--role', 'live=boss']).code, 2, 'a bad role is a usage error')

  r = liftoff(dir, ['init', '--from-flyway', '--name', 'shop', '--role', 'live=prod', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)

  // Settings: read, then save a change with a password on stdin.
  r = liftoff(dir, ['settings', '--output-type', 'json'])
  const s = json(r).result
  assert.deepEqual(s.environments.map((e: { name: string; role: string; has_password: boolean }) => [e.name, e.role, e.has_password]), [['development', 'dev', true], ['live', 'prod', false]])
  assert.ok(!r.stdout.includes('fw-secret'))
  const change = { project: { schemas: ['public', 'sales'] }, environments: [{ name: 'qa', url: 'postgres://db/qa', user: 'app', password: 'qa-secret', role: 'test', allow_clean: false }], remove: ['development'] }
  r = liftoff(dir, ['settings', '--save', '--output-type', 'json'], { input: JSON.stringify(change) })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(json(r).result.environments.map((e: { name: string }) => e.name), ['live', 'qa'])
  const shared = fs.readFileSync(path.join(dir, 'liftoff.toml'), 'utf8')
  assert.ok(shared.includes('"sales"') && !shared.includes('qa-secret') && !shared.includes('development'), shared)
  assert.ok(fs.readFileSync(path.join(dir, 'liftoff.user.toml'), 'utf8').includes('qa-secret'))

  // Not JSON: a usage error, nothing changed.
  r = liftoff(dir, ['settings', '--save'], { input: 'not json' })
  assert.equal(r.code, 2, r.stderr)
})

test('Flyway-style arguments', () => {
  const a = (s: string) => s.split(' ')
  const t = translate(a('-url=jdbc:postgresql://db/shop -user=app -password=pw -schemas=sales,public -locations=filesystem:sql -target=5 -outOfOrder=true -outputType=JSON migrate'))
  assert.deepEqual(t.args, a('--output-type json migrate --target 5 --out-of-order'))
  assert.equal(t.adhoc.url, 'jdbc:postgresql://db/shop')
  assert.deepEqual(t.adhoc.schemas, ['sales', 'public'])
  assert.equal(t.adhoc.locations, 'sql')
  assert.deepEqual(translate(a('-placeholders.app_user=svc migrate')).args, a('--placeholder app_user=svc migrate'))
  assert.deepEqual(translate(a('migrate -cherryPick=2,R__report')).args, a('migrate --only 2 --only R__report'))
  assert.deepEqual(translate(a('--environment staging check -drift -dryrun')).args, a('--environment staging check --drift --dry-run'))
  assert.deepEqual(translate(a('-e dev info')).args, a('-e dev info'), 'a short LiftOff flag (-e, -C) is not a Flyway option')
  assert.throws(() => translate(a('-callbacks=db/callbacks migrate')), /does not support/)
  assert.throws(() => translate(a('-configFiles=a.conf migrate')), /--from-flyway/)
  assert.throws(() => translate(a('-locations=classpath:db migrate')))
})

test('BUG-011: a password the desktop app saved in the keychain works from the CLI', { skip: (!base || !process.env.LIFTOFF_TEST_KEYCHAIN) && 'set LIFTOFF_TEST_PG and LIFTOFF_TEST_KEYCHAIN=1' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-kc-'))
  init(dir, 'kc', 'postgresql')
  const u = new URL(`${base}/shop_test`)
  const password = decodeURIComponent(u.password)
  u.password = ''
  delete process.env.LIFTOFF_NO_KEYRING // helpers.ts sets it for every other test
  try {
    assert.equal(saveEnvironment(dir, 'test', { url: u.toString(), password, role: 'test', allow_clean: false, placeholders: {} }, true, true), 'keychain')
    const r = liftoff(dir, ['-e', 'test', 'test-connection'], { keychain: true })
    assert.equal(r.code, 0, r.stderr)
  } finally {
    keychainDelete(dir, 'test')
    process.env.LIFTOFF_NO_KEYRING = '1'
  }
})

test('BUG-011: no password at all says where to put one', { skip: !base && 'set LIFTOFF_TEST_PG' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-nopw-'))
  init(dir, 'nopw', 'postgresql')
  const u = new URL(`${base}/shop_test`)
  u.password = ''
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `\n[environments.test]\nurl = "${u}"\nrole = "test"\n`)
  const started = Date.now()
  const r = liftoff(dir, ['-e', 'test', 'test-connection'])
  assert.ok(Date.now() - started < 15_000, 'BUG-012: a failed connection does not keep the process alive')
  assert.equal(r.code, 10, r.stderr)
  assert.match(r.stderr, /no password for 'test'.*LIFTOFF_ENV_TEST_PASSWORD/s)
})

test("baseline's own --version is not the program's -V", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-bl-'))
  init(dir, 'bl', 'postgresql')
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), '\n[environments.down]\nurl = "postgres://postgres:x@localhost:1/none"\nrole = "test"\n')
  for (const args of [['-e', 'down', 'baseline'], ['-e', 'down', 'baseline', '--version', '3'], ['-e', 'down', '-baselineVersion=3', 'baseline']]) {
    const r = liftoff(dir, args)
    assert.equal(r.code, 10, `${args.join(' ')}: ${r.stdout}${r.stderr}`) // it tried to connect
  }
  assert.match(liftoff(dir, ['baseline', '--help']).stdout, /--version <VERSION>/)
  assert.match(liftoff(dir, ['-V']).stdout, /^liftoff \d/)
})

test('BUG-013: an unreachable server says why', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-down-'))
  init(dir, 'down', 'postgresql')
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), '\n[environments.down]\nurl = "postgres://postgres:x@localhost:1/none"\nrole = "test"\n')
  const r = liftoff(dir, ['-e', 'down', 'test-connection'])
  assert.equal(r.code, 10, r.stderr)
  assert.match(r.stderr, /could not connect to 'down': .*(refused|ECONNREFUSED)/i)
})

test('schema model as the source: pull, check, gate and generate from the command line', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-model-'))
  init(dir, 'm', 'postgresql')
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `\n[environments.dev]\nurl = "${base}/shop_dev"\nrole = "dev"\n`)
  const dev = new Config(dir, { name: 'm', engine: 'postgresql', migrations: 'migrations', schemas: ['public'], history_table: 'liftoff_schema_history', filters: [], lock: 'advisory', placeholders: {} }, new Map([['dev', { url: `${base}/shop_dev`, role: 'dev', allow_clean: false, placeholders: {} }]]))
  await sql(dev, 'dev', `${pgSchemaReset} create table customers (id int primary key); create table orders (id int primary key, customer_id int references customers (id));`)
  // The pipeline's throwaway database exists only as variables.
  process.env.LIFTOFF_ENV_CI_SCRATCH_URL = `${base}/shop_scratch`
  process.env.LIFTOFF_ENV_CI_SCRATCH_ROLE = 'scratch'
  try {
    const run = (args: string[]) => liftoff(dir, [...args, '--output-type', 'json'])

    // Pull one object, then the rest.
    let r = run(['model', '--path', 'tables/public.customers.sql'])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'schema-model/tables')), ['public.customers.sql'])
    assert.equal(run(['model']).code, 0)
    assert.equal(run(['model', '--check']).code, 0)

    // The gate fails while no migration covers the model, and says what is missing.
    r = run(['check', '--model'])
    assert.equal(r.code, 14, r.stderr)
    const gate = json(r)
    assert.equal(gate.error.code, 'LIFTOFF_MODEL_AHEAD')
    assert.deepEqual(gate.result.changes.map((c: { id: string }) => c.id).sort(), ['table:public.customers', 'table:public.orders'])

    // Generate from the model, then the gate passes. The model was pulled from dev, so with
    // --record-on-dev the script is recorded there (checked), not left pending for ever.
    r = run(['generate', '--from', 'model', '--record-on-dev', '--description', 'from model'])
    assert.equal(r.code, 0, r.stderr)
    assert.match(json(r).result.written, /__from_model\.sql$/)
    assert.match(r.stderr, /Recorded V\S*__from_model\.sql as applied on dev without running it/)
    assert.deepEqual(json(run(['-e', 'dev', 'info'])).result.map((i: { state: string }) => i.state), ['applied'])
    assert.equal(run(['check', '--model']).code, 0)

    // A broken file: exit 12, the file named in the JSON.
    fs.mkdirSync(path.join(dir, 'schema-model/views'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'schema-model/views/public.bad.sql'), 'CREATE VIEW public.bad AS SELECT nope FROM public.orders;\n')
    r = run(['model', '--check'])
    assert.equal(r.code, 12, r.stderr)
    assert.deepEqual(json(r).error.problems.map((p: { path: string }) => p.path), ['views/public.bad.sql'])
  } finally {
    delete process.env.LIFTOFF_ENV_CI_SCRATCH_URL
    delete process.env.LIFTOFF_ENV_CI_SCRATCH_ROLE
  }
})

test('the CI contract', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-cli-'))
  const pgEnv = (db: string): Config => new Config(dir, { name: 'x', engine: 'postgresql', migrations: 'm', schemas: ['public'], history_table: 'h', filters: [], lock: 'advisory', placeholders: {} }, new Map([[db, { url: `${base}/${db}`, role: 'test', allow_clean: false, placeholders: {} }]]))
  await sql(pgEnv('shop_test'), 'shop_test', pgSchemaReset)
  await sql(pgEnv('shop_scratch'), 'shop_scratch', pgSchemaReset)

  assert.equal(liftoff(dir, ['init', '--name', 'ci']).code, 0)
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `\n[environments.test]\nurl = "${base}/shop_test"\nrole = "test"\n\n[environments.scratch]\nurl = "${base}/shop_scratch"\nrole = "scratch"\n`)
  fs.writeFileSync(path.join(dir, 'migrations/V1__orders.sql'), 'create table orders (id int primary key, note text);\n')

  // F11-H1: the pipeline, all JSON.
  let r = liftoff(dir, ['-e', 'test', 'test-connection', '--output-type', 'json'])
  assert.deepEqual([r.code, json(r).ok], [0, true], r.stderr)
  r = liftoff(dir, ['-e', 'test', 'validate', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  r = liftoff(dir, ['-e', 'test', 'migrate', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(json(r).result.applied.length, 1)
  assert.ok(r.stderr.includes('Running V1__orders.sql'), `logs go to stderr: ${r.stderr}`)
  r = liftoff(dir, ['-e', 'test', 'info', '--output-type', 'json'])
  assert.equal(json(r).result[0].state, 'applied')

  // F04-N2: an applied script edited afterwards blocks migrate with exit 12 and names the file.
  fs.writeFileSync(path.join(dir, 'migrations/V1__orders.sql'), 'create table orders (id int primary key, note text, x int);\n')
  r = liftoff(dir, ['-e', 'test', 'migrate'])
  assert.equal(r.code, 12, r.stderr)
  assert.ok(r.stderr.includes('V1__orders.sql changed after it was applied'), r.stderr)
  fs.writeFileSync(path.join(dir, 'migrations/V1__orders.sql'), 'create table orders (id int primary key, note text);\n')

  // Cherry-pick: --only runs that script alone; with --target it is a mistake.
  fs.writeFileSync(path.join(dir, 'migrations/V2__notes.sql'), 'create table notes (id int);\n')
  fs.writeFileSync(path.join(dir, 'migrations/V3__tags.sql'), 'create table tags (id int);\n')
  r = liftoff(dir, ['-e', 'test', 'migrate', '--only', '3', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual([json(r).result.applied.map((x: { script: string }) => x.script), json(r).result.left_behind], [['V3__tags.sql'], ['V2__notes.sql']])
  assert.match(r.stderr, /V2__notes\.sql\. A plain migrate now needs --out-of-order/)
  r = liftoff(dir, ['-e', 'test', 'migrate', '--only', '2', '--target', '3'])
  assert.equal(r.code, 2, r.stderr)
  assert.equal(liftoff(dir, ['-e', 'test', 'migrate', '--only', '2']).code, 0)
  fs.rmSync(path.join(dir, 'migrations/V2__notes.sql'))
  fs.rmSync(path.join(dir, 'migrations/V3__tags.sql'))
  await sql(pgEnv('shop_test'), 'shop_test', "drop table notes; drop table tags; delete from liftoff_schema_history where version in ('2', '3')")

  // Compare: test against the migrations, a script, a snapshot; apply needs a confirmation on production.
  await sql(pgEnv('shop_test'), 'shop_test', 'create table extra (id int)')
  r = liftoff(dir, ['compare', '--source', 'migrations', '--target', 'test', '--script', 'sync.sql', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(json(r).result.changes.map((c: { id: string }) => c.id), ['table:public.extra'])
  assert.match(fs.readFileSync(path.join(dir, 'sync.sql'), 'utf8'), /DROP TABLE.*extra/i)
  r = liftoff(dir, ['snapshot', '--of', 'test', '--out', 'snap/test.json', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  r = liftoff(dir, ['compare', '--source', 'snapshot:snap/test.json', '--target', 'test', '--output-type', 'json'])
  assert.deepEqual(json(r).result.changes, [])
  assert.equal(liftoff(dir, ['compare', '--source', 'test']).code, 2, 'both sides are needed')
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `\n[environments.live]\nurl = "${base}/shop_test"\nrole = "prod"\n`)
  r = liftoff(dir, ['compare', '--source', 'migrations', '--target', 'live', '--apply'])
  assert.ok(r.code === 2 && r.stderr.includes('--confirm-production'), r.stderr)
  r = liftoff(dir, ['compare', '--source', 'migrations', '--target', 'live', '--apply', '--confirm-production', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(json(r).result.applied.target, 'live')
  r = liftoff(dir, ['compare', '--source', 'migrations', '--target', 'test', '--output-type', 'json'])
  assert.deepEqual(json(r).result.changes, [], 'applied: test (the same database as live) matches the migrations again')

  // Data compare: a row only in test, then the script removes it.
  await sql(pgEnv('shop_test'), 'shop_test', "insert into orders values (99, 'only in test')")
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `\n[environments.copy]\nurl = "${base}/shop_scratch"\nrole = "test"\n`)
  await sql(pgEnv('shop_scratch'), 'shop_scratch', `${pgSchemaReset} create table orders (id int primary key, note text);`)
  r = liftoff(dir, ['data-compare', '--source', 'copy', '--target', 'test', '--table', 'public.orders', '--rows', 'public.orders', '--kind', 'only_in_target', '--script', 'rows.sql', '--save-diff', 'rows.diff', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  const dc = json(r).result
  assert.deepEqual([dc.tables[0].only_in_target, dc.rows.rows[0].key, dc.rows.rows[0].target], [1, ['99'], ['99', 'only in test']])
  assert.match(fs.readFileSync(path.join(dir, 'rows.sql'), 'utf8'), /DELETE FROM public\.orders WHERE id = '99'::integer;/)
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'rows.diff'), 'utf8'), /postgres:|password/i, 'no URL in the saved keys')
  // The saved keys page without comparing again; they belong to these two sides only.
  r = liftoff(dir, ['data-compare', '--source', 'copy', '--target', 'test', '--from-diff', 'rows.diff', '--rows', 'public.orders', '--kind', 'only_in_target', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual([json(r).result.rows.total, json(r).result.rows.rows[0].target], [1, ['99', 'only in test']])
  assert.equal(liftoff(dir, ['data-compare', '--source', 'test', '--target', 'copy', '--from-diff', 'rows.diff']).code, 2)
  assert.equal(liftoff(dir, ['data-compare', '--source', 'copy', '--target', 'test', '--kind', 'odd']).code, 2)
  r = liftoff(dir, ['data-compare', '--source', 'copy', '--target', 'test', '--table', 'public.orders', '--apply', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  r = liftoff(dir, ['data-compare', '--source', 'copy', '--target', 'test', '--table', 'public.orders', '--output-type', 'json'])
  assert.equal(json(r).result.tables[0].only_in_target, 0)

  // F09-N1: clean is refused on a test database.
  assert.equal(liftoff(dir, ['-e', 'test', 'clean']).code, 2)

  // F11-N1 / F12-N1: unsupported Flyway options are errors, and so is writing to Flyway's table.
  assert.equal(liftoff(dir, ['-placeholders.owner=x', '-e', 'test', 'migrate']).code, 0, 'Flyway placeholders are accepted')
  r = liftoff(dir, ['-callbacks=db/callbacks', '-e', 'test', 'migrate'])
  assert.ok(r.code === 2 && r.stderr.includes('-callbacks'), r.stderr)
  r = liftoff(dir, ['-table=flyway_schema_history', '-e', 'test', 'info'])
  assert.ok(r.code === 2 && r.stderr.includes('import-flyway-history'), r.stderr)

  // F12-E2: a Flyway-style call without a project file.
  const bare = path.join(dir, 'bare')
  fs.mkdirSync(path.join(bare, 'sql'), { recursive: true })
  const url = `-url=jdbc:${base!.replace('postgres://', 'postgresql://')}/shop_test`
  r = liftoff(bare, [url, '-locations=filesystem:sql', '-outputType=json', 'info'])
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`)
  assert.ok(json(r).result.some((i: { script: string }) => i.script === 'V1__orders.sql'), r.stdout)

  // F08-E1: a change by hand is drift: exit 13, with the report on stdout.
  await sql(pgEnv('shop_test'), 'shop_test', 'alter table orders add column hotfix int')
  const report = path.join(dir, 'checks.html')
  r = liftoff(dir, ['-e', 'test', 'check', '--drift', '--output-type', 'json', '--report', report, '--fix-scripts', path.join(dir, 'fix')])
  assert.equal(r.code, 13, `${r.stdout}\n${r.stderr}`)
  const html = fs.readFileSync(report, 'utf8')
  assert.ok(html.includes('Drift (1)') && html.includes('hotfix'), html)
  const v = json(r)
  assert.equal(v.error.code, 'LIFTOFF_DRIFT')
  assert.equal(v.result.drift[0].id, 'table:public.orders')
  assert.match(fs.readFileSync(v.result.fix_scripts.revert, 'utf8'), /drop column hotfix/i)
  assert.match(fs.readFileSync(v.result.fix_scripts.keep, 'utf8'), /add column hotfix/i)
  r = liftoff(dir, ['-e', 'test', 'check', '--drift', '--keep', '--output-type', 'json'])
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`)
  assert.match(json(r).result.kept.file, /__keep_drift_on_test\.sql$/)
  fs.rmSync(json(r).result.kept.file)

  // F07-N2: a database with tables but no history is not migrated blindly.
  await sql(pgEnv('shop_test'), 'shop_test', `${pgSchemaReset} create table legacy (id int);`)
  r = liftoff(dir, ['-e', 'test', 'migrate', '--output-type', 'json'])
  assert.deepEqual([r.code, json(r).error.code], [12, 'LIFTOFF_NOT_BASELINED'], r.stderr)
  assert.equal(liftoff(dir, ['-e', 'test', 'migrate', '--allow-non-empty']).code, 0)
})

test('a group of environments: in turn or side by side, one summary, one exit code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-group-'))
  init(dir, 'shop', 'sqlite')
  const names = ['customer-a', 'customer-b', 'customer-c']
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `${[...names, 'other'].map((n) => `\n[environments.${n}]\nurl = "sqlite:${n}.db"\nrole = "test"\n`).join('')}
[environments.scratch]\nurl = "sqlite:scratch.db"\nrole = "scratch"\n
[groups.customers]\nenvironments = ["customer-*"]\n[groups.all]\nenvironments = ["other", "customers"]\n[groups.some]\nenvironments = ["other", "customer-?"]\n`)
  const script = (name: string, sql: string) => fs.writeFileSync(path.join(dir, 'migrations', name), sql)
  script('V0001__a.sql', 'create table a (id integer primary key);\n')
  const states = (r: { stdout: string; stderr: string }) => json(r).result.environments.map((e: { environment: string; ok: boolean }) => [e.environment, e.ok])

  let r = liftoff(dir, ['-e', 'customers', 'info', '--output-type', 'json'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(states(r), names.map((n) => [n, true]))
  assert.equal(json(r).result.environments[1].result[0].state, 'pending')

  // Stops at the first failure: customer-b already has the table.
  script('V0002__b.sql', 'create table b (id integer primary key);\n')
  assert.equal(liftoff(dir, ['-e', 'customer-b', 'migrate', '--target', '1']).code, 0)
  spawnSync(process.execPath, ['-e', "new (require('node:sqlite').DatabaseSync)('customer-b.db').exec('create table b (id int)')"], { cwd: dir })
  r = liftoff(dir, ['-e', 'customers', 'migrate', '--output-type', 'json'])
  assert.equal(r.code, 11, r.stderr)
  assert.deepEqual(states(r), [['customer-a', true], ['customer-b', false]])
  assert.deepEqual(json(r).result.not_run, ['customer-c'])
  assert.equal(json(r).error.code, 'LIFTOFF_MIGRATION_FAILED')
  assert.match(json(r).error.message, /1 of 3.*customer-b/)
  assert.match(r.stderr, /\[customer-a\] Applied V0001__a\.sql/)
  // Or goes on with the others.
  r = liftoff(dir, ['-e', 'customers', 'migrate', '--continue-on-error', '--parallel', '3'])
  assert.equal(r.code, 11, r.stderr)
  assert.match(r.stdout, /customer-a +ok/)
  assert.match(r.stdout, /customer-b +FAILED.*V0002__b\.sql/)
  assert.match(r.stdout, /customer-c +ok/)
  assert.equal(liftoff(dir, ['-e', 'customer-c', 'validate']).code, 0)

  // A check has its report per environment, and its own exit code.
  assert.equal(liftoff(dir, ['-e', 'other', 'migrate']).code, 0)
  spawnSync(process.execPath, ['-e', "new (require('node:sqlite').DatabaseSync)('customer-c.db').exec('create table by_hand (id int)')"], { cwd: dir })
  r = liftoff(dir, ['-e', 'some', 'check', '--drift', '--continue-on-error', '--report', 'report.html', '--output-type', 'json'])
  assert.equal(r.code, 13, r.stderr)
  assert.deepEqual(states(r), [['other', true], ['customer-a', true], ['customer-b', false], ['customer-c', false]])
  assert.equal(json(r).result.environments[3].result.drift.length, 1, 'the report comes with the failure')
  assert.ok(fs.existsSync(path.join(dir, 'report-customer-a.html')) && !fs.existsSync(path.join(dir, 'report.html')))

  const refused = (args: string[], message: RegExp) => {
    const x = liftoff(dir, args)
    assert.equal(x.code, 2, x.stderr)
    assert.match(x.stderr, message)
  }
  refused(['-e', 'customers', 'check', '--parallel', '2'], /scratch database.*one at a time/)
  refused(['-e', 'customers', 'undo'], /'customers' is a group/)
  refused(['-e', 'customer-a', 'info', '--parallel', '2'], /goes with a group/)
  refused(['-e', 'customers', 'info', '--parallel', '0'], /--parallel/)
  refused(['-e', 'all', 'info'], /groups\.all.*'customers'/)
  refused(['-e', 'nothing', 'info'], /groups: customers/)
})

test('liftoff mcp: the checks as tools for a coding assistant, without connection details', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-mcp-'))
  init(dir, 'shop', 'sqlite')
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `
[environments.dev]\nurl = "sqlite:dev.db"\nrole = "dev"
[environments.scratch]\nurl = "sqlite:scratch.db"\nrole = "scratch"
[environments.live]\nurl = "postgres://boss:hunter2222@db.internal.invalid:5432/live"\nrole = "prod"\n`)
  fs.writeFileSync(path.join(dir, 'migrations', 'V0001__a.sql'), 'create table a (id integer primary key);\n')
  spawnSync(process.execPath, ['-e', "new (require('node:sqlite').DatabaseSync)('dev.db').exec('create table a (id integer primary key); create table b (id integer primary key)')"], { cwd: dir })
  const call = (id: number, name: string, args: object = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    call(3, 'project'),
    call(4, 'info', { environment: 'scratch' }),
    call(5, 'generate', { description: 'add b' }),
    call(6, 'info', { environment: 'live' }),
    call(7, 'migrate', { environment: 'live' }),
    call(8, 'lint', { nonsense: true }),
    { jsonrpc: '2.0', id: 9, method: 'ping' },
    { jsonrpc: '2.0', id: 10, method: 'resources/list' },
    call(11, 'check', { environment: 'live', drift: 'yes' }),
  ]
  const r = liftoff(dir, ['mcp', '--connect-timeout', '0'], { input: `${lines.map((l) => JSON.stringify(l)).join('\n')}\nnot json\n` })
  assert.equal(r.code, 0, r.stderr)
  const answers = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const of = (id: number | null) => answers.find((a) => a.id === id)
  assert.equal(answers.length, 12, 'one answer per request, none for a notification')
  assert.equal(of(1).result.protocolVersion, '2025-06-18')
  assert.equal(of(1).result.serverInfo.name, 'liftoff')
  const tools = of(2).result.tools.map((t: { name: string }) => t.name)
  assert.deepEqual(tools.filter((t: string) => /migrate|undo|clean|repair|baseline|settings/.test(t)), [], 'nothing that changes a real database')
  for (const t of ['project', 'info', 'validate', 'lint', 'check', 'diff', 'generate', 'test']) assert.ok(tools.includes(t), t)
  const text = (id: number) => of(id).result.content[0].text as string
  assert.match(text(3), /live +prod/)
  assert.match(text(4), /0001.*pending/)
  assert.match(text(5), /Wrote .*V0002__add_b\.sql/)
  assert.ok(fs.existsSync(path.join(dir, 'migrations', 'V0002__add_b.sql')))
  assert.equal(of(6).result.isError, true)
  assert.match(text(6), /could not connect to 'live'/)
  assert.equal(of(7).error.code, -32602)
  assert.match(of(8).error.message, /nonsense/)
  assert.deepEqual(of(9).result, {})
  assert.equal(of(10).error.code, -32601)
  assert.equal(of(11).error.code, -32602, 'drift is true or false')
  assert.equal(of(null).error.code, -32700)
  assert.doesNotMatch(r.stdout, /hunter2222|db\.internal|postgres:\/\//)
})

test('liftoff test: exit codes, JUnit and HTML, an example to start with, and no silent pass', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-test-'))
  init(dir, 'shop', 'sqlite')
  fs.appendFileSync(path.join(dir, 'liftoff.toml'), `\n[environments.scratch]\nurl = "sqlite:scratch.db"\nrole = "scratch"\n`)
  fs.writeFileSync(path.join(dir, 'migrations', 'V0001__a.sql'), 'create table a (id integer primary key);\n')
  let r = liftoff(dir, ['test'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /no tests in tests/i)
  assert.equal(liftoff(dir, ['test', '--require-tests']).code, 20)

  r = liftoff(dir, ['test', '--new', 'sql'])
  assert.equal(r.code, 0, r.stderr)
  assert.ok(fs.existsSync(path.join(dir, 'tests', 'example.sql')))
  assert.equal(liftoff(dir, ['test', '--new', 'sql']).code, 2, 'never over a file that is there')
  assert.equal(liftoff(dir, ['test', '--new', 'tsqlt']).code, 2, 'not for this engine')
  r = liftoff(dir, ['test'])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /1 passed/)

  fs.mkdirSync(path.join(dir, 'tests', 'a'))
  fs.writeFileSync(path.join(dir, 'tests', 'a', 'wrong & <odd>.sql'.replace(/[<>]/g, '')), "insert into a values (1);\n-- liftoff:expect select count(*) = 2 from a where '<' <> '&'\n")
  r = liftoff(dir, ['test', '--junit', 'out.xml', '--report', 'out.html', '--output-type', 'json'])
  assert.equal(r.code, 19)
  const j = JSON.parse(r.stdout)
  assert.deepEqual([j.result.passed, j.result.failed, j.error.code], [1, 1, 'LIFTOFF_TEST_FAILED'])
  const junit = fs.readFileSync(path.join(dir, 'out.xml'), 'utf8')
  assert.match(junit, /<testsuites tests="2" failures="1" errors="0" skipped="0"/)
  assert.match(junit, /<testcase classname="a" name="wrong &amp; odd" time="[\d.]+" file="tests\/a\/wrong &amp; odd\.sql" line="2">\s*<failure message="expected: [^"]*&lt;[^"]*&amp;/)
  assert.match(fs.readFileSync(path.join(dir, 'out.html'), 'utf8'), /1 failed[\s\S]*wrong &amp; odd/)
  assert.equal(liftoff(dir, ['test', '--class', 'tests', '--no-rebuild']).code, 0)
  assert.deepEqual(JSON.parse(liftoff(dir, ['test', '--list', '--output-type', 'json']).stdout).result.files, [
    { file: 'tests/a/wrong & odd.sql', kind: 'sql', tests: [{ class: 'a', test: 'wrong & odd', line: 1 }] },
    { file: 'tests/example.sql', kind: 'sql', tests: [{ class: 'tests', test: 'example', line: 1 }] },
  ])
  assert.equal(liftoff(dir, ['test', '--test', 'nothing*']).code, 20, 'a name that matches no test ran nothing')

  fs.writeFileSync(path.join(dir, 'tests', 'a', 'cannot.sql'), 'commit;\n')
  r = liftoff(dir, ['test'])
  assert.equal(r.code, 20)
  assert.match(r.stdout, /ERROR +a \/ cannot.*tests\/a\/cannot\.sql:1/)
  assert.equal(liftoff(dir, ['test', '--check']).code, 0)
})
