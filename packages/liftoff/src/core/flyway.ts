// Switching from Flyway (F12): convert flyway.toml / flyway.conf into liftoff.toml, and import a
// database's flyway_schema_history once into LiftOff's own history table.
// Built from Flyway's publicly documented config keys and history columns only.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { parse } from 'smol-toml'
import { Config, defaultSchemas, initWith, PROJECT_FILE, redactUrl, saveEnvironment, saveProject, type Engine, type Environment, type Filter, type Role } from './config.ts'
import { withConn, type HistoryRow } from './db.ts'
import { configError, validateError } from './errors.ts'
import { compareVersions, parseVersion, scan, type Script } from './migration.ts'
import { quiet, recordRows, type Log, type OldRow } from './runner.ts'
import { keychainEnabled } from './keychain.ts'
import { createdSchemas } from './sql.ts'

export const DEFAULT_TABLE = 'flyway_schema_history'

/** Which Flyway config files a folder has. */
export function detect(root: string): string[] {
  return ['flyway.toml', 'flyway.conf', 'conf/flyway.toml', 'conf/flyway.conf'].map((f) => path.join(root, f)).filter((p) => fs.existsSync(p))
}

export type ConvertReport = {
  source: string
  /** every Flyway config file in the folder; `source` is the one used */
  sources: string[]
  written: string
  environments: string[]
  migrations: string
  schemas: string[]
  /** Flyway's history table name, for the history import */
  flyway_table: string
  /** settings LiftOff did not carry over, each with the reason */
  not_converted: string[]
  notes: string[]
  /** each environment brought over (or, in a preview, that would be): no passwords */
  planned: { name: string; role: Role; url: string; user: string | null; has_password: boolean; skipped: boolean }[]
  /** a preview: nothing was written */
  preview: boolean
}

export type ConvertOptions = {
  /** which Flyway config file (default: flyway.toml before flyway.conf) */
  source?: string
  /** only these environments, by their LiftOff name (default: all) */
  only?: string[]
  /** a role per environment, instead of the guess from its name */
  roles?: Record<string, Role>
  /** work out the report without writing anything */
  preview?: boolean
}

/** A Flyway project as LiftOff understands it, before anything is written. */
export type FlywayProject = {
  report: ConvertReport
  engine: Engine
  schemas: string[]
  placeholders: Record<string, string>
  filters: Filter[]
  /** every `filesystem:` location, from the project's folder */
  folders: string[]
  /** the project's own prefixes, separator and suffixes (sqlMigrationPrefix, …) */
  naming: Record<string, string>
  environments: { name: string; env: Environment; skipped: boolean; /** only in flyway.user.toml */ personal: boolean }[]
}

/** Everything read from either format, before liftoff.toml is written. */
type Parsed = {
  envs: [string, Map<string, string>][]
  /** flyway.* settings, flattened: "locations", "schemas", "table", "placeholders.x" … */
  settings: Map<string, string>
}

/** flyway.conf: Java properties with `flyway.` keys. */
function parseConf(text: string): Parsed {
  const settings = new Map<string, string>()
  let pending = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!pending && (!line || line.startsWith('#') || line.startsWith('!'))) continue
    // A trailing backslash continues the value on the next line.
    if (line.endsWith('\\')) {
      pending += line.slice(0, -1)
      continue
    }
    const entry = pending + line
    pending = ''
    const i = entry.search(/[=:]/)
    if (i < 0) continue
    const k = entry.slice(0, i).trim()
    settings.set(k.startsWith('flyway.') ? k.slice(7) : k, entry.slice(i + 1).trim())
  }
  const env = new Map<string, string>()
  for (const k of ['url', 'user', 'password', 'schemas']) {
    const v = settings.get(k)
    if (v !== undefined) {
      env.set(k, v)
      settings.delete(k)
    }
  }
  return { envs: env.size ? [['default', env]] : [], settings: sortedMap(settings) }
}

/** Flyway Desktop's `databaseType`, for a project whose databases are only in someone's own file. */
const DATABASE_TYPES: Record<string, Engine | undefined> = { sqlserver: 'sqlserver', mysql: 'mysql', oracle: 'oracle', sqlite: 'sqlite' }
const asText = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(asText).join(',') : isTable(v) ? JSON.stringify(v) : String(v))
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)

function flatten(prefix: string, t: Record<string, unknown>, out: Map<string, string>): void {
  for (const [k, v] of Object.entries(t)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (isTable(v)) flatten(key, v, out)
    else out.set(key, asText(v))
  }
}

const sortedMap = (m: Map<string, string>) => new Map([...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

function readToml(text: string, name: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>
  } catch (e) {
    throw configError(`${name}: ${e instanceof Error ? e.message : e}`)
  }
}

/** One person's settings over the team's, key by key. */
function merge(into: Record<string, unknown>, from: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(from)) {
    const old = Object.hasOwn(into, k) ? into[k] : undefined
    if (isTable(old) && isTable(v)) merge(old, v)
    else into[k] = v
  }
}

/** flyway.toml: `[environments.<name>]` plus `[flyway]` settings. */
function parseToml(text: string, own?: string): Parsed {
  const t = readToml(text, 'flyway.toml')
  if (own !== undefined) merge(t, readToml(own, 'flyway.user.toml'))
  const p: Parsed = { envs: [], settings: new Map() }
  if (isTable(t.environments)) {
    for (const [name, e] of Object.entries(t.environments).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const fields = new Map<string, string>()
      if (isTable(e)) flatten('', e, fields)
      p.envs.push([name, sortedMap(fields)])
    }
  }
  // [flyway] keys stay bare ("locations"); other sections keep their name ("flywayDesktop.shadowEnvironment").
  for (const [section, v] of Object.entries(t)) {
    if (section === 'environments') continue
    if (isTable(v)) flatten(section === 'flyway' ? '' : section, v, p.settings)
    else p.settings.set(section, asText(v))
  }
  p.settings = sortedMap(p.settings)
  return p
}

/** `jdbc:postgresql://…` becomes `postgres://…`; `jdbc:sqlserver://…;props` keeps its form without `jdbc:`. */
export function jdbcToUrl(jdbc: string): string | undefined {
  const j = jdbc.trim()
  if (j.startsWith('jdbc:sqlserver:')) return `sqlserver:${j.slice('jdbc:sqlserver:'.length)}`
  // MySQL's JDBC URLs are already URLs; their own settings (useSSL=…) mean nothing to LiftOff.
  if (j.startsWith('jdbc:mysql://')) return `mysql://${j.slice('jdbc:mysql://'.length).split('?')[0]}`
  // Oracle's JDBC thin URLs are read as they are (oracle.ts parseUrl).
  if (j.startsWith('jdbc:oracle:thin:')) return j
  if (j.startsWith('jdbc:sqlite:')) return `sqlite:${j.slice('jdbc:sqlite:'.length)}`
  if (!j.startsWith('jdbc:postgresql:')) return undefined
  const rest = j.slice('jdbc:postgresql:'.length)
  return `postgres://${rest.startsWith('//') ? rest.slice(2) : rest}`
}

function roleFor(name: string, desktop: Map<string, string>): Role {
  const lower = name.toLowerCase()
  if (desktop.get('developmentEnvironment') === name || lower.startsWith('dev')) return 'dev'
  if (desktop.get('shadowEnvironment') === name || lower.includes('shadow') || lower.includes('scratch')) return 'scratch'
  if (lower.includes('prod')) return 'prod'
  return 'test'
}

/** Flyway writes environment variables as `${env.NAME}` (toml) or `${NAME}` (conf); LiftOff uses `${env.NAME}`. */
export function interpolateFlyway(v: string): string {
  return v.replace(/\$\{([^}]*)\}/g, (_, k: string) => `\${env.${k.startsWith('env.') ? k.slice(4) : k}}`)
}

const NAMING = ['sqlMigrationPrefix', 'repeatableSqlMigrationPrefix', 'undoSqlMigrationPrefix', 'baselineMigrationPrefix', 'sqlMigrationSeparator', 'sqlMigrationSuffixes']

/** Reads the folder's Flyway config. With `copied` the scripts go to a new folder, so more locations and other names are no problem. */
export function readProject(root: string, o: ConvertOptions = {}, copied = false): FlywayProject {
  const found = detect(root)
  let source = found.find((p) => p.endsWith('.toml')) ?? found[0]
  if (!source) throw configError(`no flyway.toml or flyway.conf in ${root}`)
  if (o.source !== undefined) {
    const chosen = path.resolve(root, o.source)
    if (!found.includes(chosen)) throw configError(`${o.source} is not one of the Flyway config files here: ${found.map((f) => path.relative(root, f)).join(', ')}`)
    source = chosen
  }
  const text = fs.readFileSync(source, 'utf8')
  // Next to flyway.toml, Flyway keeps one person's own settings: their databases, users and passwords.
  const userFile = path.join(path.dirname(source), 'flyway.user.toml')
  const own = source.endsWith('.toml') && fs.existsSync(userFile) ? fs.readFileSync(userFile, 'utf8') : undefined
  const p = source.endsWith('.toml') ? parseToml(text, own) : parseConf(text)
  const team = own === undefined ? undefined : readToml(text, 'flyway.toml').environments
  const personal = (name: string) => own !== undefined && !(isTable(team) && Object.hasOwn(team, name))
  const r: ConvertReport = { source, sources: found, written: '', environments: [], migrations: '', schemas: [], flyway_table: '', not_converted: [], notes: [], planned: [], preview: true }
  for (const other of found.filter((f) => f !== source)) r.notes.push(`${other} was also found and was not merged; ${source} was used`)

  const desktop = new Map([...p.settings].filter(([k]) => k.startsWith('flywayDesktop.')).map(([k, v]) => [k.slice('flywayDesktop.'.length), v]))
  const take = (k: string) => {
    const v = p.settings.get(k)
    p.settings.delete(k)
    return v
  }

  // The migrations folder: the first filesystem location.
  const locations = (take('locations') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  let folder: string | undefined
  const folders: string[] = []
  for (const l of locations) {
    if (!l.startsWith('filesystem:')) r.not_converted.push(`locations ${l}: only filesystem: locations are supported (classpath and cloud locations are not)`)
    else if (folders.push(l.slice('filesystem:'.length).replace(/^(\.\/)+/, '')) === 1) folder = folders[0]
    else if (!copied) r.not_converted.push(`locations ${l}: LiftOff reads one migrations folder (${folder}); move ${l.slice('filesystem:'.length)} into it`)
  }
  if (folder === undefined) r.notes.push("no filesystem location set; using Flyway's default folder `sql`")
  r.migrations = folder ?? 'sql'

  r.flyway_table = take('table') ?? DEFAULT_TABLE
  const defaultSchemaSetting = take('defaultSchema')
  let schemas = (take('schemas') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  // Environment-level schemas apply when the global setting is absent.
  const envSchemas = p.envs.find(([, e]) => e.has('schemas'))
  if (!schemas.length && envSchemas) schemas = envSchemas[1].get('schemas')!.split(',').map((s) => s.trim())
  const urls = p.envs.map(([, e]) => e.get('url')?.trim() ?? '')
  const engine = urls.some((u) => u.startsWith('jdbc:sqlserver:')) ? 'sqlserver' : urls.some((u) => u.startsWith('jdbc:mysql:')) ? 'mysql' : urls.some((u) => u.startsWith('jdbc:oracle:')) ? 'oracle' : urls.some((u) => u.startsWith('jdbc:sqlite:')) ? 'sqlite' : (DATABASE_TYPES[p.settings.get('databaseType')?.toLowerCase() ?? ''] ?? 'postgresql')
  if (defaultSchemaSetting) schemas = [defaultSchemaSetting, ...schemas.filter((s) => s !== defaultSchemaSetting)]
  if (!schemas.length) schemas.push(...defaultSchemas(engine))
  r.schemas = schemas
  if (!copied && engine === 'postgresql' && schemas[0] !== 'public') r.notes.push(`names without a schema went to ${schemas[0]}: put SET search_path TO "${schemas[0]}", public; in before-each-script.sql in ${r.migrations} to keep that`)
  const cleanAllowed = take('cleanDisabled')?.toLowerCase() === 'false'
  take('environment')
  const placeholders = Object.fromEntries([...p.settings].filter(([k]) => k.startsWith('placeholders.')).map(([k, v]) => [k.slice('placeholders.'.length), interpolateFlyway(v)]))
  for (const k of [...p.settings.keys()]) if (k.startsWith('placeholders.')) p.settings.delete(k)

  const naming: Record<string, string> = {}
  for (const k of NAMING) if (p.settings.has(k)) naming[k] = p.settings.get(k)!

  // Settings understood but not needed, and ones that cannot be carried over.
  for (const [k, v] of p.settings) {
    let reason: string
    if (k === 'redgateCompare.staticDataTables') {
      const tables = [...v.matchAll(/\{[^{}]*\}/g)].map(([t]) => JSON.parse(t) as { schema?: string; table?: string })
      r.not_converted.push(`static data tables ${tables.map((t) => [t.schema, t.table].filter(Boolean).join('.')).join(', ')}: to compare their rows in LiftOff, name each in liftoff.toml with [[reference_data]]`)
      continue
    }
    if (/^redgateCompare\.(.+\.)?filterFile$/.test(k)) {
      r.not_converted.push(`the compare filter ${v}: LiftOff has its own, [[project.filters]] in liftoff.toml`)
      continue
    }
    if (/key|token|secret|password/i.test(k) && !k.startsWith('redgateCompare.')) {
      r.not_converted.push(`${k}: not used by LiftOff`) // its value is nobody's business
      continue
    }
    if (k.startsWith('flywayDesktop.') || k.startsWith('redgateCompare.') || ['id', 'name', 'databaseType'].includes(k)) continue
    if (k.startsWith('placeholder')) reason = 'LiftOff always replaces `${name}` placeholders, with Flyway\'s default `${` `}` markers'
    else if (k.startsWith('callbacks')) reason = 'Java callbacks need a JVM and are not supported; SQL callback files (beforeMigrate.sql, afterMigrate.sql, …) in the migrations folder run as they are'
    else if (k === 'callbackLocations') reason = 'LiftOff runs SQL callback files (beforeMigrate.sql, afterMigrate.sql, …) from the migrations folder; put them there'
    else if (k.startsWith('javaMigrations') || k.startsWith('resolvers')) reason = 'Java migrations and resolvers need a JVM; they are not supported'
    else if (NAMING.includes(k)) {
      if (copied) continue
      reason = 'LiftOff uses the standard V/R/U/B prefixes, `__` and `.sql`; rename the files'
    } else if (['outOfOrder', 'target', 'validateOnMigrate', 'ignoreMigrationPatterns', 'mixed', 'group'].includes(k)) reason = 'a per-run option in LiftOff; pass it on the command line'
    else if (['baselineOnMigrate', 'baselineVersion', 'baselineDescription'].includes(k)) reason = 'use `liftoff baseline` once per database instead'
    else reason = 'not used by LiftOff'
    r.not_converted.push(`${k} = ${v}: ${reason}`)
  }

  // Flyway's history table stays in the databases; it is not part of the schema to compare or migrate.
  const filters = [{ action: 'exclude' as const, object: 'table', pattern: r.flyway_table }]
  const environments: FlywayProject['environments'] = []
  r.notes.push(`${r.flyway_table} is left out of comparisons (a filter in liftoff.toml), so no migration creates or drops it`)
  if (r.flyway_table !== DEFAULT_TABLE) r.notes.push(`Flyway's history table is ${r.flyway_table}; pass it to the history import`)

  for (const [envName, fields] of p.envs) {
    const jdbc = fields.get('url')
    if (jdbc === undefined) {
      r.not_converted.push(`environment ${envName}: no url`)
      continue
    }
    const url = jdbcToUrl(interpolateFlyway(jdbc))
    if (url === undefined) {
      r.not_converted.push(`environment ${envName}: ${jdbc}: LiftOff supports PostgreSQL, SQL Server, MySQL, Oracle and SQLite`)
      continue
    }
    const saveName = envName === 'default' ? 'default' : envName.replace(/[^A-Za-z0-9_-]/g, '_')
    const role = o.roles?.[saveName] ?? roleFor(envName, desktop)
    // ${localSecret.x}, ${vault.x}, …: only Flyway can look those up.
    const known = (k: 'user' | 'password') => {
      const v = fields.get(k)
      const store = v && /\$\{(?!env\.)([A-Za-z]\w*)\.[^}]*\}/.exec(v)?.[1]
      if (!store) return v
      r.not_converted.push(`environments.${envName}.${k}: it is kept in ${store} of Flyway, which LiftOff cannot read; fill it in`)
      return undefined
    }
    const user = known('user')
    const password = known('password')
    const envPlaceholders = Object.fromEntries([...fields].filter(([k]) => k.startsWith('placeholders.')).map(([k, v]) => [k.slice('placeholders.'.length), interpolateFlyway(v)]))
    const skipped = o.only !== undefined && !o.only.includes(saveName)
    r.planned.push({ name: saveName, role, url: redactUrl(url), user: user ?? null, has_password: password !== undefined || redactUrl(url) !== url, skipped })
    environments.push({
      name: saveName,
      skipped,
      personal: personal(envName),
      env: {
        url,
        user: user === undefined ? undefined : interpolateFlyway(user),
        password: password === undefined ? undefined : interpolateFlyway(password),
        role,
        allow_clean: cleanAllowed && role !== 'prod',
        placeholders: envPlaceholders,
      },
    })
    if (skipped) continue
    for (const k of fields.keys()) {
      if (!['url', 'user', 'password', 'schemas'].includes(k) && !k.startsWith('placeholders.')) r.not_converted.push(`environments.${envName}.${k}: not used by LiftOff`)
    }
  }
  for (const n of [...(o.only ?? []), ...Object.keys(o.roles ?? {})]) {
    if (!r.planned.some((p) => p.name === n)) throw configError(`the Flyway config has no environment '${n}'; it has: ${r.planned.map((p) => p.name).join(', ') || 'none'}`)
  }
  return { report: r, engine, schemas, placeholders, filters, folders: folders.length ? folders : [r.migrations], naming, environments }
}

/**
 * Writes liftoff.toml (and credentials to the keychain or the user file) from the folder's Flyway
 * config. The Flyway files are left untouched; refuses when liftoff.toml already exists.
 */
export function convert(root: string, name: string, useKeychain = keychainEnabled(), o: ConvertOptions = {}): ConvertReport {
  const p = readProject(root, o)
  const r = p.report
  if (fs.existsSync(path.join(root, PROJECT_FILE))) throw configError(`${PROJECT_FILE} already exists; remove it to convert again`)
  const dir = path.resolve(root, r.migrations)
  const sqls = fs.existsSync(dir) ? scan(dir).filter((s) => s.kind !== 'undo').map((s) => s.sql) : []
  withCreated(p.schemas, sqls, p.engine, p.placeholders, r.notes)
  if (o.preview) return r
  initWith(root, name, p.engine, r.migrations, p.schemas)
  saveProject(root, { ...Config.load(root).project, placeholders: p.placeholders, filters: p.filters })
  for (const e of p.environments.filter((e) => !e.skipped)) {
    saveEnvironment(root, e.name, e.env, !e.personal, useKeychain)
    r.environments.push(e.name)
  }
  return Object.assign(r, { written: path.join(root, PROJECT_FILE), preview: false })
}

/** Adds the schemas the scripts make to the project's own, and says so: otherwise nothing compares them, and scratch cannot be rebuilt. */
export function withCreated(schemas: string[], sqls: string[], engine: Engine, placeholders: Record<string, string>, notes: string[]): void {
  const filled = sqls.map((s) => s.replace(/\$\{([^{}]+)\}/g, (all, k: string) => (Object.hasOwn(placeholders, k) ? placeholders[k] : all)))
  const has = new Set(schemas.map((s) => (engine === 'sqlserver' ? s.toLowerCase() : s)))
  const more = createdSchemas(filled, engine).filter((s) => !has.has(engine === 'sqlserver' ? s.toLowerCase() : s))
  if (!more.length) return
  schemas.push(...more)
  notes.push(`the scripts also make the schema${more.length > 1 ? 's' : ''} ${more.join(', ')}, so LiftOff manages ${more.length > 1 ? 'them' : 'it'} too (\`schemas\` in liftoff.toml)`)
}

/* ---------- one-time history import ---------- */

export type HistoryImport = {
  environment: string
  imported: number
  /** Flyway rows LiftOff has no use for (schema-creation markers) */
  skipped: string[]
  /** applied scripts whose files changed since they ran (the import refuses unless accepted) */
  edited: string[]
  /** rows that need a decision afterwards (e.g. Java migrations without a .sql file) */
  attention: string[]
}

/** Flyway's rows as LiftOff's own: matched with the scripts by version (or description), for `recordRows`. */
export function translateRows(rows: HistoryRow[], scripts: Script[], acceptEdited: boolean): { rows: OldRow[]; skipped: string[]; edited: string[]; attention: string[]; unknown: string[] } {
  const t = { rows: [] as OldRow[], skipped: [] as string[], edited: [] as string[], attention: [] as string[], unknown: [] as string[] }
  for (const original of rows) {
    const r = { ...original }
    if (r.type === 'SCHEMA') {
      t.skipped.push(`rank ${r.installed_rank}: ${r.script} (schema creation marker)`)
      continue
    }
    // A baseline migration (B script) puts the database at its version.
    if (r.type === 'SQL_BASELINE') r.type = 'BASELINE'
    if (['JDBC', 'SPRING_JDBC', 'SCRIPT', 'CUSTOM', 'UNDO_JDBC', 'UNDO_SCRIPT'].includes(r.type)) {
      t.attention.push(`${r.script} (${r.type}): not a .sql script; if it is retired, \`liftoff repair\` marks it as forgotten`)
    }
    if (r.success && (r.type === 'SQL' || r.type === 'UNDO_SQL')) {
      const v = r.version === null ? undefined : parseVersion(r.version)
      const kind = r.version === null ? 'repeatable' : r.type === 'UNDO_SQL' ? 'undo' : 'versioned'
      const file = scripts.find((s) => s.kind === kind && (v ? compareVersions(s.version, v) === 0 : s.description === r.description))
      if (!file) t.unknown.push(r.script)
      else {
        if (r.checksum !== file.checksum) {
          t.edited.push(`${file.fileName}: ran with checksum ${r.checksum ?? 0}, the file now has ${file.checksum}`)
          if (acceptEdited) r.checksum = file.checksum
        }
        // Flyway stores the path relative to the location; LiftOff stores the file name.
        r.script = file.fileName
      }
    }
    t.rows.push({ ...r, executionTime: r.execution_time, on: r.installed_on, by: r.installed_by })
  }
  return t
}

/**
 * Copies `<schema>.<fromTable>` into LiftOff's history table on one environment. Refuses when
 * LiftOff already has history there, or when applied scripts were edited (unless `acceptEdited`,
 * which stores the current files' checksums). Flyway's table is left untouched.
 */
export async function importHistory(cfg: Config, envName: string | undefined, fromTable: string, acceptEdited: boolean, log: Log = quiet): Promise<HistoryImport> {
  const [name, env] = cfg.pick(envName)
  const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
  if (fromTable === table) throw configError("the Flyway table and LiftOff's history table must have different names")
  const rows = await withConn(name, env, async (c) => {
    const rows = await c.readHistory(schema, fromTable)
    if (!rows.length) throw configError(`${name} has no ${[schema, fromTable].filter(Boolean).join('.')}, or nothing is in it`)
    if ((await c.readHistory(schema, table)).length) throw validateError(`${name} already has LiftOff history; the import only runs once`)
    return rows
  })
  const t = translateRows(rows, scan(cfg.migrationsDir()), acceptEdited)
  if (t.edited.length && !acceptEdited) {
    throw validateError(`scripts changed after they ran on ${name}:\n${t.edited.join('\n')}\nRestore them, or import with --accept-edited to keep the current files`)
  }
  await recordRows(cfg, name, t.rows, `from ${fromTable}`, log)
  log('info', `Imported ${t.rows.length} history row(s) from ${fromTable} into ${table} on ${name}; Flyway's table was left as it was`)
  return { environment: name, imported: t.rows.length, skipped: t.skipped, edited: t.edited, attention: t.attention }
}
