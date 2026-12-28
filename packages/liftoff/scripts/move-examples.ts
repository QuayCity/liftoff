// Makes examples/moving/<example>/database.sql again: each example project is run by its own tool, in
// Docker, on the test databases of docker-compose.yml, and what the tool made there is written down.
// The tests (test/move-examples.test.ts) load those files, so they need none of the tools.
//   node scripts/move-examples.ts [example…]      (LIFTOFF_TEST_PG, _MSSQL and _MYSQL as in CONTRIBUTING.md)

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Config, type Engine } from '../src/core/config.ts'
import { withConn, type Conn } from '../src/core/db.ts'
import { createAll, modelOf } from '../src/core/diff.ts'

process.env.LIFTOFF_NO_KEYRING = '1'
const root = path.join(import.meta.dirname, '../../../examples/moving')
const { LIFTOFF_TEST_PG: pg, LIFTOFF_TEST_MSSQL: ms, LIFTOFF_TEST_MYSQL: my } = process.env
if (!pg || !ms || !my) throw new Error('set LIFTOFF_TEST_PG, LIFTOFF_TEST_MSSQL and LIFTOFF_TEST_MYSQL')

const inDocker = (url: string) => url.replace(/localhost|127\.0\.0\.1/, 'host.docker.internal')
const env = (url: string) => ({ url, role: 'test' as const, allow_clean: false, placeholders: {} })
const on = <T>(url: string, work: (c: Conn) => Promise<T>) => withConn('example', env(url), work)
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 26 })
/** Runs an image on a folder (as /p). `sh`: a shell command instead of the image's own program. */
function run(image: string, dir: string, args: string[], sh = false): string {
  const host = ['--rm', '--add-host', 'host.docker.internal:host-gateway', '-v', `${dir}:/p`, '-w', '/p']
  return docker('run', ...host, ...(sh ? ['--entrypoint', 'sh', image, '-c', args.join(' && ')] : [image, ...args]))
}
const write = (name: string, sql: string) => fs.writeFileSync(path.join(root, name, 'database.sql'), `${sql.replaceAll('\r\n', '\n').replace(/[ \t]+$/gm, '').trim()}\n`)
const project = (name: string) => path.join(root, name, 'project')
/** A copy, for tools that write in the project's folder. */
function copy(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-example-'))
  fs.cpSync(project(name), dir, { recursive: true })
  return dir
}

const DB = 'lo_example'
async function postgres(name: string, tool: (url: string) => void | Promise<void>): Promise<void> {
  await on(`${pg}/postgres`, async (c) => {
    await c.batch(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    await c.batch(`CREATE DATABASE ${DB}`)
  })
  await tool(`${pg}/${DB}`)
  const dump = docker('exec', 'liftoff-pg', 'pg_dump', '-U', 'postgres', '--inserts', '--no-owner', '--no-privileges', DB)
  write(name, dump.replace(/^\\(un)?restrict.*$/gm, ''))
}

async function sqlserver(tool: (url: string, jdbcLike: string) => void | Promise<void>): Promise<string> {
  await on(`${ms};databaseName=master`, async (c) => {
    await c.batch(`IF DB_ID('${DB}') IS NOT NULL ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
    await c.batch(`DROP DATABASE IF EXISTS [${DB}]`)
    await c.batch(`CREATE DATABASE [${DB}]`)
  })
  const url = `${ms};databaseName=${DB}`
  const [, host, port] = /\/\/([^:;]+):(\d+)/.exec(inDocker(ms!))!
  const password = /password=([^;]+)/i.exec(ms!)![1]
  await tool(url, `Server=${host},${port};Database=${DB};User Id=sa;Password=${password};TrustServerCertificate=true`)
  return url
}

/** The tool's own table with its rows, as SQL. */
async function table(url: string, engine: Engine, name: string): Promise<string> {
  return on(url, async (c) => {
    const cfg = new Config(root, { name: 'x', engine, migrations: 'none', schemas: ['dbo'], history_table: 'none', lock: 'advisory', placeholders: {}, filters: [] }, new Map())
    const made = createAll(await modelOf(cfg, c)).filter((x) => x.id === `table:dbo.${name}`).map((x) => x.sql)
    if (!made.length) throw new Error(`${name} is not there`)
    const columns = (await c.query(`SELECT name, is_identity FROM sys.columns WHERE object_id = OBJECT_ID('dbo.${name}') ORDER BY column_id`)) as [string, boolean][]
    const rows = await c.query(`SELECT ${columns.map(([n]) => `CONVERT(nvarchar(max), [${n}]${/on$|applied/i.test(n) ? ', 121' : ''})`).join(', ')} FROM dbo.[${name}] ORDER BY 1`)
    const value = (v: unknown) => (v === null ? 'NULL' : `N'${String(v).replaceAll("'", "''")}'`)
    const list = columns.map(([n]) => `[${n}]`).join(', ')
    const inserts = rows.map((r) => `INSERT INTO [dbo].[${name}] (${list}) VALUES (${r.map(value).join(', ')});`)
    const identity = columns.some(([, i]) => i)
    return [...made, ...(identity ? [`SET IDENTITY_INSERT [dbo].[${name}] ON;`] : []), ...inserts, ...(identity ? [`SET IDENTITY_INSERT [dbo].[${name}] OFF;`] : []), 'GO'].join('\n')
  })
}
const sqlFiles = (dir: string, files: string[]) => files.map((f) => `${fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, '').trimEnd()}\nGO`).join('\n')

const EXAMPLES: Record<string, () => Promise<void>> = {
  async flyway() {
    const dir = path.join(project('flyway'), 'migrations')
    const url = await sqlserver((u) => {
      const password = /password=([^;]+)/i.exec(u)![1]
      run('flyway/flyway:latest', dir, [`-url=jdbc:${inDocker(u).replace(/;user=[^;]*|;password=[^;]*/gi, '')}`, '-user=sa', `-password=${password}`, '-locations=filesystem:/p', '-outOfOrder=true', '-mixed=true', '-placeholders.owner=WebShop', 'migrate'])
    })
    const files = fs.readdirSync(dir).sort()
    const scripts = sqlFiles(dir, [...files.filter((f) => /^[BV]/.test(f)), ...files.filter((f) => f.startsWith('R'))]).replaceAll('${owner}', 'WebShop')
    write('flyway', `${scripts}\n${await table(url, 'sqlserver', 'flyway_schema_history')}`)
  },
  'flyway-postgresql': () => postgres('flyway-postgresql', (u) => {
    run('flyway/flyway:latest', project('flyway-postgresql'), ['-configFiles=/p/flyway.conf', '-workingDirectory=/p', `-url=jdbc:postgresql://${inDocker(new URL(u).host)}/${DB}`, 'migrate'])
  }),
  liquibase: () => postgres('liquibase', (u) => {
    run('liquibase/liquibase:4.33.0', project('liquibase'), ['--search-path=/p', '--changelog-file=db/changelog-root.xml', `--url=jdbc:postgresql://${inDocker(new URL(u).host)}/${DB}`, '--username=postgres', `--password=${new URL(u).password}`, 'update', '--contexts=test'])
  }),
  atlas: () => postgres('atlas', (u) => {
    const image = 'arigaio/atlas:latest-community'
    run(image, project('atlas'), ['migrate', 'hash', '--dir', 'file://migrations'])
    run(image, project('atlas'), ['migrate', 'apply', '--dir', 'file://migrations', '--url', `${inDocker(u)}?sslmode=disable`])
  }),
  dbmate: () => postgres('dbmate', (u) => {
    run('ghcr.io/amacneil/dbmate:latest', project('dbmate'), ['--url', `${inDocker(u)}?sslmode=disable`, '--no-dump-schema', 'up'])
  }),
  alembic: () => postgres('alembic', (u) => {
    run('python:3.13-slim', copy('alembic'), ['pip install -q alembic sqlalchemy "psycopg[binary]"', `DATABASE_URL='${inDocker(u).replace(/^postgres:/, 'postgresql+psycopg:')}' alembic upgrade head`], true)
  }),
  pgroll: () => postgres('pgroll', (u) => {
    const at = `--postgres-url '${inDocker(u)}?sslmode=disable'`
    run('alpine:3.22', project('pgroll'), [
      'wget -qO /tmp/pgroll https://github.com/xataio/pgroll/releases/download/v0.16.3/pgroll.linux.amd64',
      'echo "e86ccd704f7d99a0794a75a6c1d1095d30c8bc8c21a22b793914db8340bad182  /tmp/pgroll" | sha256sum -c',
      'chmod +x /tmp/pgroll', `/tmp/pgroll init ${at}`, `/tmp/pgroll migrate /p/migrations --complete ${at}`,
    ], true)
  }),
  // Bytebase keeps what it ran in its own server, so the database has only what the scripts made.
  bytebase: () => postgres('bytebase', (u) => on(u, async (c) => {
    const dir = path.join(project('bytebase'), 'migrations')
    for (const f of fs.readdirSync(dir).sort()) await c.batch(fs.readFileSync(path.join(dir, f), 'utf8'))
  })),
  async 'golang-migrate'() {
    await on(`${my}/mysql`, async (c) => {
      await c.batch(`DROP DATABASE IF EXISTS ${DB}`)
      await c.batch(`CREATE DATABASE ${DB}`)
    })
    const u = new URL(inDocker(my!))
    run('migrate/migrate:latest', project('golang-migrate'), ['-path', '/p/db/migrations', '-database', `mysql://${u.username}:${u.password}@tcp(${u.host})/${DB}?multiStatements=true`, 'up'])
    write('golang-migrate', docker('exec', 'liftoff-mysql', 'mysqldump', `-u${u.username}`, `-p${u.password}`, '--routines', '--triggers', '--skip-comments', '--set-gtid-purged=OFF', '--no-tablespaces', DB))
  },
  async dbup() {
    const url = await sqlserver((_, net) => void run('mcr.microsoft.com/dotnet/sdk:8.0', copy('dbup'), [`dotnet run -- '${net}'`], true))
    const rows = await on(url, (c) => c.query('SELECT ScriptName FROM dbo.SchemaVersions ORDER BY Id'))
    const dir = path.join(project('dbup'), 'Scripts')
    const files = ['0001 - Customers.sql', '0002 - Sales.sql', 'Later/0003 - Settings.sql']
    if (rows.length !== files.length) throw new Error(`DbUp ran ${rows.length} scripts`)
    write('dbup', `${sqlFiles(dir, files).replaceAll('$Owner$', 'WebShop')}\n${await table(url, 'sqlserver', 'SchemaVersions')}`)
  },
  async efcore() {
    const dir = copy('efcore')
    const have = fs.existsSync(path.join(dir, 'Migrations'))
    run('mcr.microsoft.com/dotnet/sdk:8.0', dir, ['dotnet tool install --tool-path /tmp/t dotnet-ef --version 8.0.11', ...(have ? [] : ['/tmp/t/dotnet-ef migrations add InitialCreate']), '/tmp/t/dotnet-ef migrations script -o /p/out.sql'], true)
    if (!have) fs.cpSync(path.join(dir, 'Migrations'), path.join(project('efcore'), 'Migrations'), { recursive: true })
    write('efcore', fs.readFileSync(path.join(dir, 'out.sql'), 'utf8').replace(/^\uFEFF/, ''))
  },
  async ssdt() {
    const dir = copy('ssdt')
    await sqlserver((_, net) => void run('mcr.microsoft.com/dotnet/sdk:8.0', dir, ['dotnet tool install --tool-path /tmp/t microsoft.sqlpackage', 'dotnet build -o /p/out', `/tmp/t/sqlpackage /Action:Script /SourceFile:/p/out/WebShop.dacpac '/TargetConnectionString:${net}' /OutputPath:/p/out.sql /p:ScriptDatabaseOptions=false /p:IncludeTransactionalScripts=false`], true))
    // The script is for sqlcmd: without its commands, and without the check that it runs there.
    write('ssdt', fs.readFileSync(path.join(dir, 'out.sql'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/^:.*$/gm, '').replace(/^USE \[\$\(DatabaseName\)\];$/gm, '').replace(/^IF N'\$\(__IsSqlCmdEnabled\)'[\s\S]*?^GO$/m, ''))
  },
}

const wanted = process.argv.slice(2)
for (const name of wanted.length ? wanted : Object.keys(EXAMPLES)) {
  try {
    await EXAMPLES[name]()
    console.log(`${name}: done`)
  } catch (e) {
    console.log(`${name}: ${e instanceof Error ? e.message : e}`)
    process.exitCode = 1
  }
}
