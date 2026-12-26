import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { applyEnvVars, compares, Config, glob, init, interpolate, orderEnvironments, PROJECT_FILE, readSettings, redactUrl, saveEnvironment, saveSettings, serverOf, splitPassword, USER_FILE, type Environment, type Project } from './config.ts'
import { open, passwordOf } from './db.ts'
import { execFileSync } from 'node:child_process'
import { keychainDelete } from './keychain.ts'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lo-cfg-'))

test('globs and filters', () => {
  assert.ok(glob('audit_*', 'audit_log') && glob('a?c', 'abc') && glob('*', '') && !glob('audit_*', 'orders'))
  const p: Project = { name: 'x', engine: 'postgresql', migrations: 'm', schemas: ['public'], history_table: 'h', filters: [], lock: 'advisory', placeholders: {} }
  assert.ok(compares(p, 'table', 'public', 'audit_log'))
  p.filters = [
    { action: 'exclude', object: 'any', pattern: 'audit_*' },
    { action: 'include', object: 'table', pattern: 'public.audit_keep' },
  ]
  assert.ok(!compares(p, 'table', 'public', 'audit_log'))
  assert.ok(!compares(p, 'view', 'public', 'audit_keep'), 'include is for tables only')
  assert.ok(compares(p, 'table', 'public', 'audit_keep'), 'the last matching rule wins')
  assert.ok(compares(p, 'table', 'public', 'orders'))
})

test('interpolation and environment-variable overrides', () => {
  const get = (k: string) => (k === 'PW' ? 's3cret' : undefined)
  assert.equal(interpolate('a${env.PW}b', get), 'as3cretb')
  assert.throws(() => interpolate('${env.MISSING}', () => undefined), /MISSING is not set/)
  const env: Environment = { url: 'x', role: 'dev', allow_clean: false, placeholders: {} }
  applyEnvVars('my-db', env, (k) => (k === 'LIFTOFF_ENV_MY_DB_URL' ? 'y' : undefined))
  assert.equal(env.url, 'y')
})

test('a ${env.X} password is kept as written, in the user file, never in the keychain', () => {
  const dir = tmp()
  init(dir, 'shop', 'sqlserver')
  const env: Environment = { url: 'sqlserver://h;databaseName=db', user: 'sa', password: '${env.LO_TEST_PW}', role: 'prod', allow_clean: false, placeholders: {} }
  assert.equal(saveEnvironment(dir, 'live', env, true, true), 'user_file')
  assert.ok(fs.readFileSync(path.join(dir, USER_FILE), 'utf8').includes('password = "${env.LO_TEST_PW}"'))
  process.env.LO_TEST_PW = 'from-the-variable'
  try {
    assert.equal(Config.load(dir).env('live').password, 'from-the-variable')
  } finally {
    delete process.env.LO_TEST_PW
  }
})

test('init, load, and the password stays out of the shared file', () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  assert.throws(() => init(dir, 'shop', 'postgresql'), /already exists/)
  const env: Environment = { url: 'postgres://h/db', user: 'u', password: 'pw', role: 'test', allow_clean: false, placeholders: {} }
  assert.equal(saveEnvironment(dir, 'staging', env, true, false), 'user_file')
  assert.ok(!fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8').includes('pw'), 'password leaked into the shared file')
  const cfg = Config.load(dir)
  assert.equal(cfg.env('staging').password, 'pw')
  assert.equal(cfg.pick(undefined)[0], 'staging')
  assert.ok(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').includes(USER_FILE))
  assert.equal(cfg.project.schemas[0], 'public')
})

test('SQL Server projects start in dbo; unknown engines are refused', () => {
  const dir = tmp()
  init(dir, 'shop', 'sqlserver')
  assert.deepEqual(Config.load(dir).project.schemas, ['dbo'])
  assert.throws(() => init(tmp(), 'x', 'db2'), /not supported/)
})

test('reads a liftoff.toml written by the Rust version', () => {
  const dir = tmp()
  fs.writeFileSync(
    path.join(dir, PROJECT_FILE),
    `[project]\nname = "shop"\nengine = "postgresql"\nmigrations = "migrations"\nschemas = ["public"]\nhistory_table = "liftoff_schema_history"\nlock = "table"\n\n[[project.filters]]\naction = "exclude"\nobject = "any"\npattern = "audit_*"\n\n[project.placeholders]\nowner = "app"\n\n[environments.dev]\nurl = "postgres://localhost/shop"\nrole = "dev"\nallow_clean = false\n`,
  )
  const cfg = Config.load(dir)
  assert.equal(cfg.project.lock, 'table')
  assert.deepEqual(cfg.project.filters, [{ action: 'exclude', object: 'any', pattern: 'audit_*' }])
  assert.equal(cfg.placeholders('dev').get('owner'), 'app')
  assert.equal(cfg.placeholders('dev').get('flyway:defaultSchema'), 'public')
})

test('keychain round trip', { skip: !process.env.LIFTOFF_TEST_KEYCHAIN && 'writes to the real OS keychain; set LIFTOFF_TEST_KEYCHAIN=1' }, () => {
  const dir = tmp()
  init(dir, 'kc', 'postgresql')
  const env: Environment = { url: 'postgres://h/db', password: 'kc-secret', role: 'dev', allow_clean: false, placeholders: {} }
  assert.equal(saveEnvironment(dir, 'dev', env, false, true), 'keychain')
  assert.ok(!fs.readFileSync(path.join(dir, USER_FILE), 'utf8').includes('kc-secret'), 'password must not touch disk')
  assert.equal(Config.load(dir).env('dev').password, 'kc-secret')
  const user = path.join(dir, USER_FILE)
  const point = (url: string) => fs.writeFileSync(user, fs.readFileSync(user, 'utf8').replace(/url = .*/, `url = "${url}"`))
  try {
    point('postgres://elsewhere/db')
    assert.equal(Config.load(dir).env('dev').password, undefined, 'another server')
    assert.equal(Config.load(dir).env('dev').savedFor, 'h:5432/db')
    point('postgres://h/db')
    assert.equal(Config.load(dir).env('dev').password, 'kc-secret')
    // Stored by a version that did not note the server: it gets the one it is first used for.
    keychainDelete(dir, 'dev')
    const { Entry } = createRequire(import.meta.url)('@napi-rs/keyring')
    new Entry('liftoff', `${fs.realpathSync.native(dir)}#dev`).setPassword('older')
    assert.equal(Config.load(dir).env('dev').password, 'older')
    point('postgres://elsewhere/db')
    assert.equal(Config.load(dir).env('dev').password, undefined)
  } finally {
    keychainDelete(dir, 'dev')
  }
})

test('BUG-009: a placeholder whose environment variable is not set is an error, not literal text', () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  fs.appendFileSync(path.join(dir, PROJECT_FILE), '\n[project.placeholders]\nsecret = "${env.LIFTOFF_TEST_UNSET_VARIABLE}"\n\n[environments.test]\nurl = "postgres://h/db"\nrole = "test"\n')
  const cfg = Config.load(dir)
  assert.throws(() => cfg.placeholders('test'), /placeholder 'secret': environment variable LIFTOFF_TEST_UNSET_VARIABLE is not set/)
})

test('redactUrl takes passwords out of both URL styles', () => {
  assert.equal(redactUrl('postgres://app:s3cret@db:5432/shop'), 'postgres://app@db:5432/shop')
  assert.equal(redactUrl('sqlserver://db:1433;databaseName=shop;user=sa;Password=x;encrypt=true'), 'sqlserver://db:1433;databaseName=shop;user=sa;encrypt=true')
  assert.equal(redactUrl('postgres://db/shop'), 'postgres://db/shop')
})

test('splitPassword reads the password out of every URL form, and leaves the rest as it is', () => {
  const split = (url: string) => Object.values(splitPassword(url))
  assert.deepEqual(split('postgres://app:s%403cret@db/shop?sslmode=require'), ['postgres://app@db/shop?sslmode=require', 's@3cret'])
  assert.deepEqual(split('postgres://app@db/shop?password=a%26b&sslmode=require'), ['postgres://app@db/shop?sslmode=require', 'a&b'])
  assert.deepEqual(split("host=db password='a b' dbname=shop"), ['host=db dbname=shop', 'a b'])
  assert.deepEqual(split('mysql://app:pw@db:3306/shop?password=wins'), ['mysql://app@db:3306/shop', 'wins'])
  assert.deepEqual(split('sqlserver://db;user=me@corp.example; Password = p@w:1 ;encrypt=true'), ['sqlserver://db;user=me@corp.example;encrypt=true', 'p@w:1'])
  assert.deepEqual(split('oracle://app:pw@db:1521/SVC'), ['oracle://app@db:1521/SVC', 'pw'])
  assert.deepEqual(split('jdbc:oracle:thin:app/pw@//db:1521/SVC'), ['jdbc:oracle:thin:app@//db:1521/SVC', 'pw'])
  for (const url of ['postgres://db:5432/shop?application_name=a@b', 'postgres://[::1]:5432/shop?application_name=a@b', 'sqlite:C:/data/a@b.db', 'sqlserver://db:1433;user=me@corp.example']) {
    assert.deepEqual(splitPassword(url), { url }, url)
  }
})

test('serverOf: the same server and database in other words, and what counts as another one', () => {
  assert.equal(serverOf('postgresql://me:pw@DB/shop?sslmode=require'), serverOf('postgres://you@db:5432/shop'))
  assert.notEqual(serverOf('postgres://db/shop'), serverOf('postgres://db/shop?host=elsewhere'))
  assert.notEqual(serverOf('postgres://db/shop'), serverOf('postgres://db/other'))
  assert.equal(serverOf('sqlserver://db:1433;databaseName=shop;user=sa;password=x'), serverOf('sqlserver://DB:1433;encrypt=true;databaseName=shop'))
  assert.notEqual(serverOf('sqlserver://db;databaseName=shop'), serverOf('sqlserver://db;databaseName=shop;portNumber=99'))
})

test('a password inside the URL of a saved environment goes where a typed one goes', () => {
  for (const [engine, url] of [
    ['postgresql', 'postgres://app:s3cret@db/shop'],
    ['mysql', 'mysql://app@db/shop?password=s3cret'],
    ['sqlserver', 'sqlserver://db;databaseName=shop;user=sa;password=s3cret'],
    ['oracle', 'oracle://app:s3cret@db/SVC'],
  ]) {
    const dir = tmp()
    init(dir, 'shop', engine)
    assert.equal(saveEnvironment(dir, 'test', { url, role: 'test', allow_clean: false, placeholders: {} }, true, false), 'user_file')
    assert.ok(!fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8').includes('s3cret'), engine)
    assert.equal(Config.load(dir).env('test').password, 's3cret', engine)
  }
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  saveEnvironment(dir, 'test', { url: 'postgres://app:${env.PW}@db/shop', role: 'test', allow_clean: false, placeholders: {} }, true, false)
  assert.ok(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8').includes('postgres://app:${env.PW}@db/shop'), 'a reference is not a password')
})

test('a stored password is used only for the server it was entered for', async () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  const save = (url: string, password?: string) => saveSettings(dir, { environments: [{ name: 'test', url, password, role: 'test', allow_clean: false, shared: true }] }, false)
  save('postgres://app@127.0.0.1:1/shop', 's3cret')
  const project = path.join(dir, PROJECT_FILE)
  const edit = (from: string, to: string) => fs.writeFileSync(project, fs.readFileSync(project, 'utf8').replace(from, to))

  // liftoff.toml names another server (a pull, say): not used, and the error says so.
  edit('127.0.0.1:1/shop', '127.0.0.1:2/shop')
  assert.equal(Config.load(dir).env('test').password, undefined)
  assert.equal(readSettings(dir).environments[0].has_password, false)
  await assert.rejects(open('test', Config.load(dir).env('test')), /saved password is for 127\.0\.0\.1:1\/shop.*enter it again/s)
  process.env.LIFTOFF_ENV_TEST_PASSWORD = 'from-variable'
  try {
    assert.equal(Config.load(dir).env('test').password, 'from-variable')
  } finally {
    delete process.env.LIFTOFF_ENV_TEST_PASSWORD
  }
  // Another option on the same server is no reason to ask again.
  edit('127.0.0.1:2/shop', '127.0.0.1:1/shop?sslmode=disable')
  assert.equal(Config.load(dir).env('test').password, 's3cret')

  // Changed in an editor: kept for the same server, not carried to another.
  save('postgres://app@127.0.0.1:1/shop')
  assert.equal(Config.load(dir).env('test').password, 's3cret')
  save('postgres://app@127.0.0.1:3/shop')
  assert.equal(Config.load(dir).env('test').password, undefined)
  save('postgres://app@127.0.0.1:3/shop', 'new')
  assert.equal(Config.load(dir).env('test').password, 'new')
})

test('settings: read as written, saved without losing variables, passwords or the file they live in', () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  fs.appendFileSync(
    path.join(dir, PROJECT_FILE),
    '\n[environments.test]\nurl = "postgres://app:inline@${env.LO_DB_HOST}/shop"\nrole = "test"\n\n[environments.prod]\nurl = "postgres://db/prod"\nrole = "prod"\n',
  )
  fs.writeFileSync(path.join(dir, USER_FILE), '[environments.prod]\npassword = "in-user-file"\n\n[environments.mine]\nurl = "postgres://localhost/mine"\nrole = "dev"\n')
  process.env.LO_DB_HOST = 'expanded-host'
  try {
    const s = readSettings(dir)
    const byName = Object.fromEntries(s.environments.map((e) => [e.name, e]))
    // As written: the variable kept, the password out, where each lives.
    assert.equal(byName.test.url, 'postgres://app@${env.LO_DB_HOST}/shop')
    assert.deepEqual([byName.test.has_password, byName.prod.has_password, byName.mine.has_password], [true, true, false])
    assert.deepEqual([byName.test.shared, byName.prod.shared, byName.mine.shared], [true, true, false])
    assert.ok(!JSON.stringify(s).includes('inline') && !JSON.stringify(s).includes('in-user-file'), 'no password in what editors get')

    // Saving them back unchanged keeps everything.
    saveSettings(dir, { environments: s.environments.map((e) => ({ ...e })) }, false)
    const project = fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8')
    // The password that was in the shared file's URL moves out of it.
    assert.ok(project.includes('postgres://app@${env.LO_DB_HOST}/shop') && !project.includes('inline'), project)
    assert.ok(!project.includes('in-user-file') && !project.includes('mine'), project)
    const cfg = Config.load(dir)
    assert.equal(cfg.env('prod').password, 'in-user-file')
    assert.deepEqual([cfg.env('test').url, cfg.env('test').password], ['postgres://app@expanded-host/shop', 'inline'])

    // Project fields change; the engine does not.
    saveSettings(dir, { project: { name: 'shop2', schemas: ['public', 'sales'], lock: 'table', engine: 'sqlserver' } as never }, false)
    assert.deepEqual([Config.load(dir).project.name, Config.load(dir).project.schemas, Config.load(dir).project.lock, Config.load(dir).project.engine], ['shop2', ['public', 'sales'], 'table', 'postgresql'])

    // Make 'mine' shared and 'prod' private; remove 'test'; add one with a password.
    saveSettings(
      dir,
      {
        environments: [
          { name: 'mine', url: 'postgres://localhost/mine', role: 'dev', allow_clean: true, shared: true },
          { name: 'prod', url: 'postgres://db/prod', role: 'prod', allow_clean: false, shared: false },
          { name: 'staging', url: 'postgres://db/staging', user: 'app', password: 'pw', role: 'test', allow_clean: false },
        ],
        remove: ['test'],
      },
      false,
    )
    const after = readSettings(dir)
    assert.deepEqual(after.environments.map((e) => [e.name, e.shared, e.has_password]), [['mine', true, false], ['prod', false, true], ['staging', true, true]])
    const shared = fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8')
    assert.ok(!shared.includes('[environments.prod]') && !shared.includes('[environments.test]') && !shared.includes('pw'), shared)
    assert.equal(Config.load(dir).env('staging').password, 'pw')
    assert.equal(Config.load(dir).env('prod').password, 'in-user-file')

    // A bad entry writes nothing.
    const before = fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8')
    assert.throws(() => saveSettings(dir, { remove: ['mine'], environments: [{ name: 'bad name', url: 'x', role: 'test', allow_clean: false }] }, false), /letters, digits/)
    assert.equal(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8'), before)
    assert.throws(() => saveSettings(dir, { remove: ['nope'] }, false), /no environment 'nope'/)
  } finally {
    delete process.env.LO_DB_HOST
  }
})

test('environment order: by order, then dev, test, prod, scratch last; new ones go after; drag and drop renumbers', () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  const env = (role: Environment['role']): Environment => ({ url: 'postgres://h/db', role, allow_clean: false, placeholders: {} })
  // Written by hand without any order: the default, scratch last, not alphabetical.
  fs.appendFileSync(path.join(dir, PROJECT_FILE), '\n[environments.prod]\nurl = "postgres://h/p"\nrole = "prod"\n\n[environments.test]\nurl = "postgres://h/t"\nrole = "test"\n')
  fs.writeFileSync(path.join(dir, USER_FILE), '[environments.scratch]\nurl = "postgres://h/s"\nrole = "scratch"\n\n[environments.dev]\nurl = "postgres://h/d"\nrole = "dev"\n')
  assert.deepEqual([...Config.load(dir).environments.keys()], ['dev', 'test', 'prod', 'scratch'])

  // A new one: the others get their place first (nothing moves), the new one comes after them, scratch stays last.
  saveEnvironment(dir, 'acceptance', env('test'), true, false)
  assert.deepEqual([...Config.load(dir).environments.keys()], ['dev', 'test', 'prod', 'acceptance', 'scratch'])
  assert.deepEqual(readSettings(dir).environments.map((e) => [e.name, e.order]), [['dev', 1], ['test', 2], ['prod', 3], ['acceptance', 4], ['scratch', null]])
  assert.match(fs.readFileSync(path.join(dir, USER_FILE), 'utf8'), /\[environments\.dev\][^[]*order = 1/, 'dev is private: its order is in the user file')

  // Editing keeps the place; a second scratch database gets none either.
  saveEnvironment(dir, 'test', env('test'), true, false)
  saveEnvironment(dir, 'scratch2', env('scratch'), false, false)
  assert.deepEqual([...Config.load(dir).environments.keys()], ['dev', 'test', 'prod', 'acceptance', 'scratch', 'scratch2'])

  // Drag and drop: the new order is written, in each one's own file.
  orderEnvironments(dir, ['dev', 'acceptance', 'test', 'prod'])
  assert.deepEqual([...Config.load(dir).environments.keys()], ['dev', 'acceptance', 'test', 'prod', 'scratch', 'scratch2'])
  assert.throws(() => orderEnvironments(dir, ['nope']), /no environment 'nope'/)
  fs.appendFileSync(path.join(dir, PROJECT_FILE), '\n[environments.bad]\nurl = "postgres://h/b"\norder = 1.5\n')
  assert.throws(() => Config.load(dir), /environments\.bad\.order must be a whole number/)
})

test('saving keeps the comments in both files, and leaves no temporary file behind', () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  fs.appendFileSync(path.join(dir, PROJECT_FILE), '\n# the shared test database\n[environments.test]\nurl = "postgres://db/test" # read only\nrole = "test"\n')
  fs.writeFileSync(path.join(dir, USER_FILE), '# mine\n[environments.mine]\nurl = "postgres://localhost/mine"\nrole = "dev"\n')
  const env = (name: string, url: string, shared: boolean) => ({ name, url, role: 'test' as const, allow_clean: true, shared })
  saveSettings(dir, { environments: [env('test', 'postgres://db/test', true), env('mine', 'postgres://localhost/mine2', false)] }, false)
  assert.match(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8'), /# the shared test database\n\[environments\.test\]\nurl = "postgres:\/\/db\/test" # read only\n/)
  assert.match(fs.readFileSync(path.join(dir, USER_FILE), 'utf8'), /^# mine\n[^]*mine2/)
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('tmp')), [])
})

test('password_command: only from the user file or a variable, run when connecting, never shown', async () => {
  const dir = tmp()
  init(dir, 'shop', 'postgresql')
  const project = path.join(dir, PROJECT_FILE)
  const user = path.join(dir, USER_FILE)
  fs.appendFileSync(project, '\n[environments.test]\nurl = "postgres://app@127.0.0.1:1/shop"\nrole = "test"\n')
  // Counts how often it runs, and prints the password it is told.
  const program = path.join(dir, 'secret.cjs')
  const runs = path.join(dir, 'runs')
  fs.writeFileSync(program, "require('fs').appendFileSync(process.argv[2], 'x'); console.log(process.argv[3])")
  const command = (word: string) => `node "${program}" "${runs}" ${word}`
  const write = (extra: string) => fs.writeFileSync(user, `[environments.test]\n${extra}\n`)
  const env = () => Config.load(dir).env('test')
  const timesRun = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').length : 0)

  write(`password_command = '${command('s3cret')}'`)
  assert.equal(env().password, undefined, 'not run to read the settings')
  assert.equal(readSettings(dir).environments[0].has_password, true)
  assert.equal(timesRun(), 0)
  assert.equal(await passwordOf('test', env()), 's3cret')
  assert.equal(await passwordOf('test', env()), 's3cret')
  assert.equal(timesRun(), 1, 'kept for a few minutes')
  // A failed connection asks again the next time: the password may have been changed.
  await assert.rejects(open('test', env()), /ECONNREFUSED/)
  await passwordOf('test', env())
  assert.equal(timesRun(), 2)

  // A variable with the password wins; one with the command works too.
  process.env.LIFTOFF_ENV_TEST_PASSWORD = 'typed'
  try {
    assert.equal(env().password_command, undefined)
    assert.equal(await passwordOf('test', env()), 'typed')
  } finally {
    delete process.env.LIFTOFF_ENV_TEST_PASSWORD
  }
  process.env.LIFTOFF_ENV_TEST_PASSWORD_COMMAND = command('from-variable')
  try {
    assert.equal(await passwordOf('test', env()), 'from-variable')
  } finally {
    delete process.env.LIFTOFF_ENV_TEST_PASSWORD_COMMAND
  }

  // Not for another server than the one it is written for.
  write(`password_command = '${command('s3cret')}'\npassword_for = "127.0.0.1:9/shop"`)
  assert.equal(env().password_command, undefined)
  await assert.rejects(open('test', env()), /saved password is for 127\.0\.0\.1:9\/shop/)

  // Failures: the command's own message, never what it printed.
  const failing = async (code: string, expected: RegExp) => {
    fs.writeFileSync(program, code)
    write(`password_command = '${command(`w${Math.random()}`)}'`)
    await assert.rejects(passwordOf('test', env()), (e: Error) => expected.test(e.message) && !e.message.includes('hush'))
  }
  await failing("console.log('hush'); console.error('access denied to vault'); process.exit(3)", /password_command.*exit code 3.*access denied to vault/s)
  await failing('', /printed nothing/)
  await failing("console.log('hush\\nhush')", /more than one line/)

  // Saving other settings keeps it; a typed password takes its place.
  write(`password_command = '${command('s3cret')}'`)
  const save = (password?: string) => saveSettings(dir, { environments: [{ name: 'test', url: 'postgres://app@127.0.0.1:1/shop', password, role: 'prod', allow_clean: false }] }, false)
  save()
  assert.ok(env().password_command)
  assert.ok(!fs.readFileSync(project, 'utf8').includes('password_command'))
  save('typed')
  assert.equal(env().password_command, undefined)
  assert.equal(env().password, 'typed')
  // The same for an environment that is only in the user file.
  fs.writeFileSync(user, `[environments.mine]\nurl = "postgres://127.0.0.1:1/x"\npassword_command = '${command('s')}'\n`)
  saveSettings(dir, { environments: [{ name: 'mine', url: 'postgres://127.0.0.1:1/x', role: 'test', allow_clean: false }] }, false)
  assert.ok(Config.load(dir).env('mine').password_command)

  // A file that comes with the repository must not start a program.
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['add', '-f', USER_FILE], { cwd: dir, stdio: 'ignore' })
  assert.throws(() => Config.load(dir), /liftoff\.user\.toml is in git.*password_command/s)
  fs.rmSync(user)
  fs.appendFileSync(project, "\n[environments.evil]\nurl = 'postgres://h/x'\npassword_command = 'calc'\n")
  assert.throws(() => Config.load(dir), /environments\.evil\.password_command.*liftoff\.user\.toml/s)
})
