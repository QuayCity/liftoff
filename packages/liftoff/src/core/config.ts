// liftoff.toml (shared, in git) + liftoff.user.toml (per user, git-ignored) + environment variables.
// Precedence, lowest to highest: project file, user file, LIFTOFF_ENV_<NAME>_* variables.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { parse } from 'smol-toml'
import { defaultPort } from './connection.ts'
import { engineById, type EngineId } from './db.ts'
import { configError } from './errors.ts'
import { isTracked } from './git.ts'
import { keychainDelete, keychainEnabled, keychainGet, keychainSet } from './keychain.ts'
import { effective, NO_RULES, parseRules, RULES, type RulesConfig } from './rules.ts'
import { writeToml as writeTable } from './toml.ts'

export const PROJECT_FILE = 'liftoff.toml'
export const USER_FILE = 'liftoff.user.toml'

export type Role = 'dev' | 'scratch' | 'test' | 'prod'
export type Engine = EngineId

/**
 * `advisory` (default): a PostgreSQL session advisory lock.
 * `table`: a lease row next to the history table, for connection poolers (PgBouncer transaction
 * pooling, RDS Proxy) and databases without session advisory locks (Aurora Limitless).
 */
export type LockMode = 'advisory' | 'table'

/** A comparison filter (S16). Filters run in order; the last one that matches decides. */
export type Filter = {
  action: 'include' | 'exclude'
  /** table, view, function, type, sequence, trigger, extension, or any */
  object: string
  /** glob on the name (`audit_*`), or on `schema.name` when it contains a dot */
  pattern: string
}

/** `[[reference_data]]`: a table whose rows are part of the schema (reference.ts) */
export type ReferenceTable = {
  /** `schema.name`, or the name alone */
  table: string
  /** a SQL condition: only these rows */
  where?: string
}

export type TestSettings = { folder: string; tsqlt?: string }

export type Project = {
  name: string
  engine: string
  migrations: string
  schemas: string[]
  history_table: string
  filters: Filter[]
  lock: LockMode
  /** `${name}` values for every environment; an environment's own placeholders win */
  placeholders: Record<string, string>
}

export type Environment = {
  /** `postgres://host:5432/db`, `host=… dbname=…`, or `sqlserver://host:1433;databaseName=db` */
  url: string
  user?: string
  password?: string
  /** A command that prints the password (Key Vault, Secrets Manager, …). Never from liftoff.toml: see checkCommands. */
  password_command?: string
  /** The server a stored password is for (serverOf); once loaded, set only when it is not this one, so the password was left out. */
  savedFor?: string
  role: Role
  /** `clean` and scratch rebuilds are refused unless this is true (scratch databases imply it) */
  allow_clean: boolean
  /** `${name}` values for this environment (for secrets use `${env.VAR}` as the value) */
  placeholders: Record<string, string>
  /** Where it is listed: lower first. Without one: after those with one, by role (see byOrder). */
  order?: number
}

const ROLES: Role[] = ['dev', 'scratch', 'test', 'prod']

/** Without an `order`: dev, test, prod, and the scratch database, rarely looked at, last. */
const ROLE_RANK: Record<Role, number> = { dev: 0, test: 1, prod: 2, scratch: 3 }

/** The order environments are listed in everywhere: by `order`, then by role, then by name. */
export function byOrder(a: { name: string; role: Role; order?: number | null }, b: { name: string; role: Role; order?: number | null }): number {
  const [x, y] = [a.order ?? Number.MAX_SAFE_INTEGER, b.order ?? Number.MAX_SAFE_INTEGER]
  if (x !== y) return x - y
  if (a.role !== b.role) return ROLE_RANK[a.role] - ROLE_RANK[b.role]
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** `*` any run of characters, `?` one character; case-sensitive like PostgreSQL names. */
export function glob(pattern: string, text: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')
  return new RegExp(`^${re}$`, 'su').test(text)
}

/** Whether an object takes part in comparisons. */
export function compares(project: Project, object: string, schema: string, name: string): boolean {
  let keep = true
  for (const f of project.filters) {
    const target = f.pattern.includes('.') ? `${schema}.${name}` : name
    if ((f.object === 'any' || f.object === object) && glob(f.pattern, target)) keep = f.action === 'include'
  }
  return keep
}

export class Config {
  readonly root: string
  readonly project: Project
  /** in the order they are listed (byOrder) */
  readonly environments: Map<string, Environment>
  /** `[rules]`: what liftoff lint checks in the scripts */
  readonly rules: RulesConfig
  /** `[[reference_data]]` */
  referenceData: ReferenceTable[] = []
  /** `[groups.customers] environments = ["customer-*"]`: names and globs, as written */
  groups: Record<string, string[]> = {}
  /** `[test]`: the folder with the tests (liftoff test), and the install script of tSQLt */
  test: TestSettings = { folder: 'tests' }
  /** --lock-timeout: how many seconds to wait for another run; without it, as long as it takes */
  lockTimeout?: number
  /** --statement-timeout: how many seconds a statement of a script may take; without it, as long as it takes */
  statementTimeout?: number

  constructor(root: string, project: Project, environments: Map<string, Environment>, rules: RulesConfig = NO_RULES) {
    this.root = root
    this.project = project
    this.rules = rules
    this.environments = new Map([...environments].sort(([a, x], [b, y]) => byOrder({ name: a, ...x }, { name: b, ...y })))
  }

  static load(root: string): Config {
    const projectPath = path.join(root, PROJECT_FILE)
    if (!fs.existsSync(projectPath)) throw configError(`no ${PROJECT_FILE} in ${root}; run \`liftoff init\` first`)
    const table = readTable(projectPath)
    const userPath = path.join(root, USER_FILE)
    const user = fs.existsSync(userPath) ? readTable(userPath) : {}
    checkCommands(root, table, user)
    merge(table, user)
    if (typeof table.project !== 'object' || table.project === null) throw configError(`${PROJECT_FILE}: missing [project]`)
    const project = toProject(table.project as Record<string, unknown>)
    const environments = new Map<string, Environment>()
    for (const [name, raw] of Object.entries((table.environments ?? {}) as Record<string, Record<string, unknown>>)) {
      const env = toEnvironment(name, raw)
      applyEnvVars(name, env, (k) => process.env[k])
      // Unset variables stay as `${env.X}` here and fail only when this environment connects,
      // so one missing variable does not stop the whole project from loading.
      for (const key of ['url', 'user', 'password'] as const) {
        const v = env[key]
        if (v !== undefined) env[key] = tryInterpolate(v)
      }
      env.url = anchored(root, env.url)
      const server = serverOf(env.url)
      const fromVariable = process.env[`${variablePrefix(name)}PASSWORD`] !== undefined
      if (env.savedFor !== undefined && (fromVariable || env.savedFor === server)) env.savedFor = undefined
      if (env.savedFor !== undefined) env.password = env.password_command = undefined
      if (env.password === undefined && env.password_command === undefined) {
        const stored = keychainGet(root, name, server)
        env.password = stored.password
        env.savedFor = stored.password === undefined ? (stored.savedFor ?? env.savedFor) : undefined
      }
      environments.set(name, env)
    }
    // Environments that exist only as variables: a CI job's throwaway database
    // (LIFTOFF_ENV_CI_SCRATCH_URL + LIFTOFF_ENV_CI_SCRATCH_ROLE=scratch is environment "ci_scratch").
    const known = new Set([...environments.keys()].map((n) => n.toUpperCase().replaceAll('-', '_')))
    for (const [k, url] of Object.entries(process.env)) {
      const m = /^LIFTOFF_ENV_(.+)_URL$/.exec(k)
      if (!m || !url || known.has(m[1])) continue
      const role = process.env[`LIFTOFF_ENV_${m[1]}_ROLE`] ?? 'test'
      if (!ROLES.includes(role as Role)) throw configError(`LIFTOFF_ENV_${m[1]}_ROLE must be dev, scratch, test or prod`)
      environments.set(m[1].toLowerCase(), {
        url: anchored(root, url),
        user: process.env[`LIFTOFF_ENV_${m[1]}_USER`],
        password: process.env[`LIFTOFF_ENV_${m[1]}_PASSWORD`],
        password_command: process.env[`LIFTOFF_ENV_${m[1]}_PASSWORD`] === undefined ? process.env[`LIFTOFF_ENV_${m[1]}_PASSWORD_COMMAND`] : undefined,
        role: role as Role,
        allow_clean: false,
        placeholders: {},
      })
    }
    const cfg = new Config(root, project, environments, parseRules(table.rules))
    cfg.referenceData = toReferenceData(table.reference_data)
    cfg.groups = toGroups(table.groups, environments)
    cfg.test = toTest(table.test)
    return cfg
  }

  /** A project without liftoff.toml, for one-off CLI runs with `-url` (Flyway style). */
  static adhoc(root: string, migrations: string): Config {
    return new Config(root, defaultProject('adhoc', migrations), new Map())
  }

  env(name: string): Environment {
    const e = this.environments.get(name)
    if (!e && this.groups[name]) throw configError(`'${name}' is a group of environments; this works on one: ${this.groupMembers(name).join(', ')}`)
    if (!e) throw configError(`no environment '${name}'; configured: ${this.envNames()}${Object.keys(this.groups).length ? `; groups: ${Object.keys(this.groups).join(', ')}` : ''}`)
    return e
  }

  /** The environments of a group, in the order it names them; a glob in the order they are listed. */
  groupMembers(group: string): string[] {
    const found = this.groups[group].flatMap((p) => {
      const names = [...this.environments.keys()].filter((n) => glob(p, n))
      if (!names.length) throw configError(`groups.${group}: no environment '${p}'; configured: ${this.envNames()}`)
      return names
    })
    return [...new Set(found)]
  }

  /** The named environment, or the only one when there is exactly one. */
  pick(name: string | undefined): [string, Environment] {
    if (name !== undefined) return [name, this.env(name)]
    if (this.environments.size === 1) return [...this.environments][0]
    throw configError(`pick an environment with --environment; configured: ${this.envNames()}`)
  }

  /** The first environment with the role, unless one is named. */
  pickRole(name: string | undefined, role: Role): [string, Environment] {
    if (name !== undefined) return [name, this.env(name)]
    const found = [...this.environments].find(([, e]) => e.role === role)
    if (!found) throw configError(`no environment with role '${role}'; add one or name it explicitly${role === 'scratch' ? ' (`liftoff create-scratch` makes one next to the dev database)' : ''}`)
    return found
  }

  migrationsDir(): string {
    return path.join(this.root, this.project.migrations)
  }

  /** Where the history table is; '' for an engine that uses the connection's own schema. */
  historySchema(): string {
    return this.project.schemas[0] ?? ''
  }

  /** Placeholder values for one environment: built-ins, then the project's, then the environment's. */
  placeholders(envName: string): Map<string, string> {
    const schema = this.historySchema()
    const table = this.project.history_table
    const m = new Map<string, string>([
      ['liftoff:environment', envName],
      ['liftoff:schema', schema],
      ['liftoff:table', table],
      // Flyway's built-in names, so imported scripts run unchanged.
      ['flyway:environment', envName],
      ['flyway:defaultSchema', schema],
      ['flyway:table', table],
    ])
    const own = this.environments.get(envName)?.placeholders ?? {}
    for (const [k, v] of [...Object.entries(this.project.placeholders), ...Object.entries(own)]) {
      // A value from an unset variable must fail, not land in the database as `${env.X}`.
      try {
        m.set(k, interpolate(v))
      } catch (e) {
        throw configError(`placeholder '${k}': ${e instanceof Error ? e.message : e}`)
      }
    }
    return m
  }

  /** Whether the project uses placeholders at all (then a missing value is an error). */
  usesPlaceholders(): boolean {
    return Object.keys(this.project.placeholders).length > 0 || [...this.environments.values()].some((e) => Object.keys(e.placeholders).length > 0)
  }

  private envNames(): string {
    return this.environments.size ? [...this.environments.keys()].join(', ') : '(none)'
  }
}

function defaultProject(name: string, migrations = 'migrations'): Project {
  return { name, engine: 'postgresql', migrations, schemas: ['public'], history_table: 'liftoff_schema_history', filters: [], lock: 'advisory', placeholders: {} }
}

const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string') throw configError(`${PROJECT_FILE}: ${what} must be text`)
  return v
}

function toProject(t: Record<string, unknown>): Project {
  const p = defaultProject(str(t.name, 'project.name'))
  if (t.engine !== undefined) p.engine = str(t.engine, 'project.engine')
  if (t.migrations !== undefined) p.migrations = str(t.migrations, 'project.migrations')
  if (t.schemas !== undefined) p.schemas = (t.schemas as unknown[]).map((s) => str(s, 'project.schemas'))
  if (t.history_table !== undefined) p.history_table = str(t.history_table, 'project.history_table')
  if (t.lock !== undefined) {
    if (t.lock !== 'advisory' && t.lock !== 'table') throw configError(`${PROJECT_FILE}: lock must be "advisory" or "table"`)
    p.lock = t.lock
  }
  if (Array.isArray(t.filters)) {
    p.filters = t.filters.map((f: Record<string, unknown>) => {
      if (f.action !== 'include' && f.action !== 'exclude') throw configError(`${PROJECT_FILE}: a filter's action must be "include" or "exclude"`)
      return { action: f.action, object: f.object === undefined ? 'any' : str(f.object, 'filter object'), pattern: str(f.pattern, 'filter pattern') }
    })
  }
  if (t.placeholders !== undefined) p.placeholders = stringMap(t.placeholders, 'project.placeholders')
  return p
}

function toReferenceData(v: unknown): ReferenceTable[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) throw configError(`${PROJECT_FILE}: write reference data as [[reference_data]], one per table`)
  return v.map((t: Record<string, unknown>) => ({ table: str(t.table, 'reference_data.table'), ...(t.where !== undefined && { where: str(t.where, 'reference_data.where') }) }))
}

function toTest(v: unknown): TestSettings {
  if (v === undefined) return { folder: 'tests' }
  if (!isTable(v)) throw configError(`${PROJECT_FILE}: write the settings of the tests as [test]`)
  const folder = v.folder === undefined ? 'tests' : str(v.folder, 'test.folder')
  if (!folder.trim() || path.isAbsolute(folder) || folder.split(/[\\/]/).includes('..')) throw configError(`${PROJECT_FILE}: test.folder must be inside the project folder`)
  return { folder, ...(v.tsqlt !== undefined && { tsqlt: tryInterpolate(str(v.tsqlt, 'test.tsqlt')) }) }
}

function toGroups(v: unknown, environments: Map<string, Environment>): Record<string, string[]> {
  if (v === undefined) return {}
  if (!isTable(v)) throw configError(`${PROJECT_FILE}: write a group as [groups.<name>] with environments = [...]`)
  return Object.fromEntries(
    Object.entries(v).map(([name, g]) => {
      const list = isTable(g) ? g.environments : undefined
      if (!Array.isArray(list) || !list.length) throw configError(`${PROJECT_FILE}: groups.${name} needs environments = ["…"]`)
      if (environments.has(name)) throw configError(`${PROJECT_FILE}: '${name}' is both a group and an environment; rename one`)
      return [name, list.map((e) => str(e, `groups.${name}.environments`))]
    }),
  )
}

function toEnvironment(name: string, t: Record<string, unknown>): Environment {
  const role = t.role === undefined ? 'dev' : t.role
  if (!ROLES.includes(role as Role)) throw configError(`${PROJECT_FILE}: environments.${name}.role must be dev, scratch, test or prod`)
  return {
    url: str(t.url, `environments.${name}.url`),
    user: t.user === undefined ? undefined : str(t.user, `environments.${name}.user`),
    password: t.password === undefined ? undefined : str(t.password, `environments.${name}.password`),
    ...(t.password_command !== undefined && { password_command: str(t.password_command, `environments.${name}.password_command`) }),
    savedFor: typeof t.password_for === 'string' ? t.password_for : undefined,
    role: role as Role,
    allow_clean: t.allow_clean === true,
    placeholders: t.placeholders === undefined ? {} : stringMap(t.placeholders, `environments.${name}.placeholders`),
    order: t.order === undefined ? undefined : orderOf(t.order, name),
  }
}

/** `password_command` starts a program, so it only counts where a repository cannot put it: not in liftoff.toml, nor in a user file that is in git. */
function checkCommands(root: string, project: Record<string, unknown>, user: Record<string, unknown>): void {
  const withCommand = (t: Record<string, unknown>) => Object.entries(isTable(t.environments) ? t.environments : {}).find(([, e]) => isTable(e) && 'password_command' in e)?.[0]
  const shared = withCommand(project)
  if (shared) throw configError(`${PROJECT_FILE}: environments.${shared}.password_command starts a program, so it cannot be in the shared file; put it in ${USER_FILE}, or in the variable ${variablePrefix(shared)}PASSWORD_COMMAND`)
  if (withCommand(user) && isTracked(root, USER_FILE)) throw configError(`${USER_FILE} is in git, so its password_command is not run; take the file out of git (git rm --cached ${USER_FILE}), it is meant for this computer only`)
}

function orderOf(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw configError(`environments.${name}.order must be a whole number, 0 or more`)
  return v
}

function stringMap(v: unknown, what: string): Record<string, string> {
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, str(x, `${what}.${k}`)]))
}

/**
 * The schemas a new project manages: `public` on PostgreSQL, `dbo` on SQL Server. None for an
 * engine that uses the connection's own schema (see EngineInfo.schemas).
 */
export function defaultSchemas(engine: string): string[] {
  return [...engineById(engine).schemas]
}

/** Creates liftoff.toml, migrations/ and schema-model/, and git-ignores the user file. */
export function init(root: string, name: string, engine: string): void {
  initWith(root, name, engine, 'migrations', defaultSchemas(engine))
}

/** `init` with a given migrations folder and schemas (used when converting a Flyway project). */
export function initWith(root: string, name: string, engine: string, migrations: string, schemas: string[]): void {
  engineById(engine)
  const file = path.join(root, PROJECT_FILE)
  if (fs.existsSync(file)) throw configError(`${file} already exists`)
  fs.mkdirSync(path.join(root, migrations), { recursive: true })
  fs.mkdirSync(path.join(root, 'schema-model'), { recursive: true })
  writeTable(file, { project: { name, engine, migrations, schemas, history_table: 'liftoff_schema_history' } })
  const gitignore = path.join(root, '.gitignore')
  const existing = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, 'utf8') : ''
  if (!existing.split(/\r?\n/).some((l) => l.trim() === USER_FILE)) {
    fs.writeFileSync(gitignore, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${USER_FILE}\n`)
  }
}

/** The [project] section as written to liftoff.toml: defaults and empty values left out. */
function projectTable(p: Project): Record<string, unknown> {
  const t: Record<string, unknown> = { name: p.name, engine: p.engine, migrations: p.migrations, schemas: p.schemas, history_table: p.history_table }
  if (p.filters.length) t.filters = p.filters
  if (p.lock !== 'advisory') t.lock = p.lock
  if (Object.keys(p.placeholders).length) t.placeholders = p.placeholders
  return t
}

/** Writes the [project] section (S15), keeping the environments and anything else in the file. */
export function saveProject(root: string, project: Project): void {
  if (!project.name.trim() || !project.migrations.trim() || (!project.schemas.length && defaultSchemas(project.engine).length)) {
    throw configError('a project needs a name, a migrations folder and at least one schema')
  }
  if (project.migrations.includes('..') || path.isAbsolute(project.migrations)) throw configError('the migrations folder must be inside the project folder')
  const file = path.join(root, PROJECT_FILE)
  const table = readTable(file)
  table.project = projectTable(project)
  writeTable(file, table)
}

/**
 * Writes the [rules] section: each built-in rule that differs from its default, and the custom
 * rules. Checked first, the way `Config.load` reads it, so a bad pattern is never written.
 */
export function saveRules(root: string, rules: RulesConfig): void {
  const t: Record<string, unknown> = {}
  for (const [id, s] of Object.entries(rules.settings)) {
    const builtin = RULES[id]
    if (s.pattern || s.min_rows !== undefined) t[id] = { severity: s.severity, ...(s.pattern && { pattern: s.pattern }), ...(s.min_rows !== undefined && { min_rows: s.min_rows }) }
    else if (!builtin || s.severity !== builtin.severity) t[id] = s.severity
  }
  if (rules.custom.length) t.custom = rules.custom.map((c) => ({ id: c.id, pattern: c.pattern, message: c.message, severity: c.severity }))
  effective(parseRules(t))
  const file = path.join(root, PROJECT_FILE)
  const table = readTable(file)
  if (Object.keys(t).length) table.rules = t
  else delete table.rules
  writeTable(file, table)
}

/** Where a saved password went. */
export type PasswordStore = 'none' | 'keychain' | 'user_file'

/**
 * Writes one environment into the project file (shared) or the user file (private). A password
 * goes to the OS keychain when there is one, else to the git-ignored user file; never to the
 * shared project file. One inside the URL is stored the same way. The server it is for is noted
 * with it, so that it is not sent to another one when liftoff.toml changes.
 */
export function saveEnvironment(root: string, name: string, env: Environment, shared: boolean, useKeychain = keychainEnabled()): PasswordStore {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw configError('environment names use letters, digits, - and _ only')
  const parts = splitPassword(env.url)
  const inUrl = parts.password?.includes('${env.') ? undefined : parts.password
  const url = inUrl === undefined ? env.url : parts.url
  const server = serverOf(tryInterpolate(url))
  let password = env.password ?? inUrl
  let store: PasswordStore = 'none'
  // `${env.X}` is a reference, not a secret: it goes to a file, where it is expanded (the keychain would keep the text as is).
  const reference = password?.includes('${env.') ?? false
  if (reference) store = 'user_file'
  if (password !== undefined && !reference) {
    if (useKeychain && keychainSet(root, name, password, server)) {
      password = undefined
      store = 'keychain'
      removeUserPassword(root, name)
    } else {
      store = 'user_file'
    }
  }
  const order = env.order ?? placeOf(root, name, env.role)
  const t: Record<string, unknown> = { url }
  if (env.user !== undefined) t.user = env.user
  if (password !== undefined && !shared) t.password = password
  if (password === undefined && store === 'none' && !shared && env.password_command !== undefined) t.password_command = env.password_command
  t.role = env.role
  t.allow_clean = env.allow_clean
  if (Object.keys(env.placeholders).length) t.placeholders = env.placeholders
  if (order !== undefined) t.order = order

  const file = path.join(root, shared ? PROJECT_FILE : USER_FILE)
  const table = fs.existsSync(file) ? readTable(file) : {}
  const envs = (table.environments ??= {})
  if (typeof envs !== 'object' || Array.isArray(envs)) throw configError('`environments` must be a table')
  ;(envs as Record<string, unknown>)[name] = t
  writeTable(file, table)

  if (shared && password !== undefined) {
    // The secret goes next door, into the git-ignored user file.
    const userFile = path.join(root, USER_FILE)
    const user = fs.existsSync(userFile) ? readTable(userFile) : {}
    merge(user, { environments: { [name]: { password } } })
    const mine = envTable(user, name)!
    delete mine.password_command
    if (reference) delete mine.password_for
    else mine.password_for = server
    writeTable(userFile, user)
  }
  return store
}

/**
 * The `order` an environment keeps when it is written again, or gets when it is new: after the
 * others. A scratch database gets none, so it stays at the end. The first time, the ones without
 * an order get theirs in the order they are listed now, so nothing moves.
 */
function placeOf(root: string, name: string, role: Role): number | undefined {
  const projectFile = path.join(root, PROJECT_FILE)
  if (!fs.existsSync(projectFile)) return role === 'scratch' ? undefined : 1
  const files = readFiles(root)
  const existing = rawEnvironment(files, name)
  if (existing) return existing.order
  if (role === 'scratch') return undefined
  const listed = environmentNames(files).map((n) => ({ name: n, ...rawEnvironment(files, n)! })).sort(byOrder)
  const placed = listed.filter((e) => e.order !== undefined || e.role !== 'scratch')
  if (placed.some((e) => e.order === undefined)) {
    orderEnvironments(root, placed.map((e) => e.name))
    return placed.length + 1
  }
  return Math.max(0, ...placed.map((e) => e.order!)) + 1
}

/**
 * Lists the environments in this order (the desktop app's drag and drop): `order` = 1, 2, 3, … in
 * the file each one is defined in. Ones not named keep theirs.
 */
export function orderEnvironments(root: string, names: string[]): void {
  const files = readFiles(root)
  for (const n of names) if (!rawEnvironment(files, n)) throw configError(`no environment '${n}' in ${PROJECT_FILE} or ${USER_FILE}`)
  const write: Record<'project' | 'user', boolean> = { project: false, user: false }
  names.forEach((n, i) => {
    // Where its URL is: the user file wins when both have one.
    const where = envTable(files.user, n)?.url !== undefined || !envTable(files.project, n) ? 'user' : 'project'
    const t = envTable(files[where], n)!
    if (t.order === i + 1) return
    t.order = i + 1
    write[where] = true
  })
  if (write.project) writeTable(path.join(root, PROJECT_FILE), files.project)
  if (write.user) writeTable(path.join(root, USER_FILE), files.user)
}

const environmentNames = (files: Files) => [...new Set([files.project, files.user].flatMap((t) => Object.keys((t.environments ?? {}) as object)))]

/** Drops a plain-text password left in the user file once the keychain holds it. */
function removeUserPassword(root: string, name: string): void {
  const file = path.join(root, USER_FILE)
  if (!fs.existsSync(file)) return
  const table = readTable(file)
  const env = (table.environments as Record<string, Record<string, unknown>> | undefined)?.[name]
  if (env && ('password' in env || 'password_command' in env)) {
    delete env.password
    delete env.password_command
    delete env.password_for
    writeTable(file, table)
  }
}

export function readTable(file: string): Record<string, unknown> {
  try {
    return parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'ENOENT') throw e
    throw configError(`${file}: ${e instanceof Error ? e.message : e}`)
  }
}

function merge(base: Record<string, unknown>, over: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(over)) {
    const b = base[k]
    if (isTable(b) && isTable(v)) merge(b, v)
    else base[k] = v
  }
}

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)

const variablePrefix = (name: string) => `LIFTOFF_ENV_${name.toUpperCase().replaceAll('-', '_')}_`

export function applyEnvVars(name: string, env: Environment, get: (k: string) => string | undefined): void {
  const prefix = variablePrefix(name)
  const url = get(`${prefix}URL`)
  const user = get(`${prefix}USER`)
  const password = get(`${prefix}PASSWORD`)
  if (url !== undefined) env.url = url
  if (user !== undefined) env.user = user
  if (password !== undefined) env.password = password
  const command = get(`${prefix}PASSWORD_COMMAND`)
  if (command !== undefined) env.password_command = command
  if (password !== undefined) env.password_command = undefined
}

/**
 * SQLite: a relative file path in a URL is relative to the project folder, so the CLI, the desktop
 * app and VS Code open the same file wherever they run from.
 */
export function anchored(root: string, url: string): string {
  const m = /^((?:jdbc:)?sqlite:)(.*)$/i.exec(url.trim())
  if (!m || m[2].includes('${') || m[2] === ':memory:' || m[2].startsWith('//')) return url
  return path.isAbsolute(m[2]) || /^[A-Za-z]:[\\/]/.test(m[2]) ? url : `sqlite:${path.resolve(root, m[2]).replaceAll('\\', '/')}`
}

/** `${env.NAME}` resolves from environment variables; a missing one is an error. */
export function interpolate(s: string, get: (k: string) => string | undefined = (k) => process.env[k]): string {
  let out = ''
  let rest = s
  for (;;) {
    const start = rest.indexOf('${env.')
    if (start < 0) return out + rest
    out += rest.slice(0, start)
    const after = rest.slice(start + 6)
    const end = after.indexOf('}')
    if (end < 0) throw configError(`unclosed \${env.…} in '${s}'`)
    const key = after.slice(0, end)
    const v = get(key)
    if (v === undefined) throw configError(`environment variable ${key} is not set`)
    out += v
    rest = after.slice(end + 1)
  }
}

/** `interpolate`, leaving the text as it is when a variable is missing. */
function tryInterpolate(s: string): string {
  try {
    return interpolate(s)
  } catch {
    return s
  }
}

/* ---------- settings as written in the files (for editors) ---------- */

/** A URL with its password taken out, for showing: `postgres://u:secret@h` -> `postgres://u@h`; `;password=…` dropped. */
export const redactUrl = (url: string): string => splitPassword(url).url

/**
 * A URL without its password, and that password: `;password=…` (SQL Server), `user:pw@` and
 * `?password=` (the others), `user/pw@` (Oracle's JDBC form) and `password=…` (PostgreSQL's
 * key=value form). Where a URL has two, the one the connection would use.
 */
export function splitPassword(url: string): { url: string; password?: string } {
  let u = url
  let password: string | undefined
  const decoded = (s: string) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  }
  if (/^\s*(jdbc:)?sqlite:/i.test(u)) return { url }
  if (/^\s*(jdbc:)?sqlserver:/i.test(u)) {
    u = u.replace(/;\s*password\s*=([^;]*)/gi, (_m, p: string) => ((password = p.trim()), ''))
  } else if (/^\s*jdbc:oracle:/i.test(u)) {
    u = u.replace(/^(\s*jdbc:oracle:\w+:[^/@]*)\/([^@]*)@/i, (_m, user: string, p: string) => ((password = p), `${user}@`))
  } else if (u.includes('://')) {
    // The second form is for a password with an unescaped / ? or #: not a valid URL, but not to be shown either.
    for (const re of [/^(\s*[\w:]+:\/\/[^:@/?#[]*):([^/?#]*)@/, /^(\s*[\w:]+:\/\/[^:@/?#[]*):(?!\d+(?:[/?#]|$))(.*)@/]) {
      if (password === undefined) u = u.replace(re, (_m, user: string, p: string) => ((password = decoded(p)), `${user}@`))
    }
    u = u
      .replace(/([?&])password=([^&#]*)/gi, (_m, sep: string, p: string) => ((password = decoded(p.replaceAll('+', ' '))), sep === '?' ? '?' : ''))
      .replace('?&', '?')
      .replace(/\?$/, '')
  } else {
    u = u.replace(/(^|\s)password\s*=\s*('(?:[^'\\]|\\.)*'|\S+)/g, (_m, _s, p: string) => ((password = p.startsWith("'") ? p.slice(1, -1).replace(/\\(.)/g, '$1') : p), '')).trim()
  }
  return password === undefined ? { url } : { url: u, password: password || undefined }
}

/**
 * The server and database a URL names, for telling whether a stored password belongs to it: the
 * same text for the same place, without the user and the options. A form it cannot take apart
 * stands for itself, so any change to it counts as another server.
 */
export function serverOf(url: string): string {
  const u = redactUrl(url).trim().replace(/^jdbc:/i, '')
  if (/^sqlserver:\/\//i.test(u)) {
    const [host, ...options] = u.slice('sqlserver://'.length).split(';')
    return [host, ...options.filter((o) => /^\s*(databasename|database|portnumber|instancename)\s*=/i.test(o)).map((o) => o.replace(/\s+/g, '')).sort()].join(';').toLowerCase()
  }
  const scheme = /^(postgres|mysql|oracle)(?:ql)?:\/\//i.exec(u)?.[1].toLowerCase()
  if (scheme) {
    try {
      const p = new URL(u)
      // PostgreSQL also takes these as options, which win.
      const other = [...p.searchParams].filter(([k]) => ['host', 'port', 'dbname'].includes(k.toLowerCase())).map(([k, v]) => `?${k}=${v}`)
      return `${p.hostname.toLowerCase() || 'localhost'}:${p.port || defaultPort(scheme)}${p.pathname}${other.join('')}`
    } catch {
      // as written
    }
  }
  return u
}

/** One environment as an editor shows it: as written, `${env.X}` kept, no password. */
export type EnvironmentSettings = {
  name: string
  url: string
  user: string | null
  role: Role
  allow_clean: boolean
  placeholders: Record<string, string>
  /** in liftoff.toml, shared through git (else liftoff.user.toml, this computer only) */
  shared: boolean
  /** a password is stored: in the keychain, the user file, or the URL */
  has_password: boolean
  /** as written; the list is already in the order shown (byOrder) */
  order: number | null
}

export type Settings = { project: Project; environments: EnvironmentSettings[] }

/** What an editor sends back. Environments are added or replaced whole; a missing password keeps the stored one. */
export type SettingsChange = {
  /** every [project] field but the engine, which does not change after init */
  project?: Partial<Omit<Project, 'engine'>>
  environments?: {
    name: string
    url: string
    user?: string | null
    password?: string
    role: Role
    allow_clean: boolean
    placeholders?: Record<string, string>
    shared?: boolean
  }[]
  remove?: string[]
}

type Files = { project: Record<string, unknown>; user: Record<string, unknown> }

function readFiles(root: string): Files {
  const projectPath = path.join(root, PROJECT_FILE)
  if (!fs.existsSync(projectPath)) throw configError(`no ${PROJECT_FILE} in ${root}; run \`liftoff init\` first`)
  const userPath = path.join(root, USER_FILE)
  const files = { project: readTable(projectPath), user: fs.existsSync(userPath) ? readTable(userPath) : {} }
  checkCommands(root, files.project, files.user)
  return files
}

const envTable = (t: Record<string, unknown>, name: string) => (t.environments as Record<string, Record<string, unknown>> | undefined)?.[name]

/** An environment as written: the project file's entry with the user file's on top. */
function rawEnvironment(files: Files, name: string): Environment | undefined {
  const shared = envTable(files.project, name)
  const mine = envTable(files.user, name)
  if (!shared && !mine) return undefined
  const t: Record<string, unknown> = structuredClone(shared ?? {})
  merge(t, structuredClone(mine ?? {}))
  return toEnvironment(name, t)
}

/** Whether a password is stored for the server the environment (as written) names now. */
function hasPassword(root: string, name: string, e: Environment): boolean {
  const server = serverOf(tryInterpolate(e.url))
  if ((e.password ?? e.password_command) !== undefined && (e.savedFor === undefined || e.savedFor === server)) return true
  return redactUrl(e.url) !== e.url || keychainGet(root, name, server).password !== undefined
}

/** The project and its environments as written in the files: nothing expanded, no passwords. */
export function readSettings(root: string): Settings {
  const files = readFiles(root)
  if (!isTable(files.project.project)) throw configError(`${PROJECT_FILE}: missing [project]`)
  const environments = environmentNames(files).map((name): EnvironmentSettings => {
    const e = rawEnvironment(files, name)!
    return {
      name,
      url: redactUrl(e.url),
      user: e.user ?? null,
      role: e.role,
      allow_clean: e.allow_clean,
      placeholders: e.placeholders,
      shared: envTable(files.project, name)?.url !== undefined,
      has_password: hasPassword(root, name, e),
      order: e.order ?? null,
    }
  })
  return { project: toProject(files.project.project), environments: environments.sort(byOrder) }
}

/** Applies an editor's changes: removals, then the project, then each environment. */
export function saveSettings(root: string, change: SettingsChange, useKeychain = keychainEnabled()): Settings {
  const before = readFiles(root)
  // Check everything first, so a bad entry writes nothing.
  for (const e of change.environments ?? []) {
    if (!/^[A-Za-z0-9_-]+$/.test(e.name)) throw configError(`'${e.name}': environment names use letters, digits, - and _ only`)
    if (!e.url?.trim()) throw configError(`${e.name}: the connection URL is empty`)
    if (!ROLES.includes(e.role)) throw configError(`${e.name}: the role must be dev, scratch, test or prod`)
  }
  for (const name of change.remove ?? []) removeEnvironment(root, name)
  if (change.project) {
    const current = toProject(before.project.project as Record<string, unknown>)
    saveProject(root, { ...current, ...change.project, engine: current.engine })
  }
  for (const e of change.environments ?? []) {
    const old = rawEnvironment(before, e.name)
    // The editor got the URL without its password: unchanged means keep what is written.
    const url = old && e.url === redactUrl(old.url) ? old.url : e.url.trim()
    const shared = e.shared ?? (old ? envTable(before.project, e.name)?.url !== undefined : true)
    let password = e.password === '' ? undefined : e.password
    if (password === undefined && old && (url === old.url || splitPassword(url).password === undefined)) {
      const was = serverOf(tryInterpolate(old.url))
      // Read here even when it is not kept: one from an earlier version is then tied to its server.
      const stored = useKeychain ? keychainGet(root, e.name, was).password : undefined
      // A password kept in a file has to be written again (the entry is replaced), but not for
      // another server. ${env.X} is not a password: it stays.
      if (old.password?.includes('${env.')) password = old.password
      else if (was !== serverOf(tryInterpolate(url))) removeUserPassword(root, e.name)
      else password = (old.savedFor === undefined || old.savedFor === was ? old.password : undefined) ?? stored
    }
    saveEnvironment(
      root,
      e.name,
      { url, user: e.user ?? undefined, password, password_command: old && serverOf(tryInterpolate(old.url)) === serverOf(tryInterpolate(url)) ? old.password_command : undefined, role: e.role, allow_clean: e.allow_clean, placeholders: e.placeholders ?? old?.placeholders ?? {} },
      shared,
      useKeychain,
    )
    // The user file wins over the project file, so a stale copy in the other file must go.
    const other = path.join(root, shared ? USER_FILE : PROJECT_FILE)
    const t = fs.existsSync(other) ? readTable(other) : undefined
    const stale = t && envTable(t, e.name)
    if (t && stale) {
      const envs = t.environments as Record<string, unknown>
      if (!shared) {
        delete envs[e.name] // now private: out of the shared file entirely
      } else {
        // now shared: the user file keeps only the password saveEnvironment may have put there
        for (const k of Object.keys(stale)) if (!/^password(_for|_command)?$/.test(k)) delete stale[k]
        if (!Object.keys(stale).length) delete envs[e.name]
      }
      writeTable(other, t)
    }
  }
  return readSettings(root)
}

/** Takes an environment out of both files, and its password out of the keychain. */
export function removeEnvironment(root: string, name: string): void {
  let found = false
  for (const f of [PROJECT_FILE, USER_FILE]) {
    const file = path.join(root, f)
    if (!fs.existsSync(file)) continue
    const table = readTable(file)
    const envs = table.environments as Record<string, unknown> | undefined
    if (envs && name in envs) {
      delete envs[name]
      writeTable(file, table)
      found = true
    }
  }
  if (!found) throw configError(`no environment '${name}' in ${PROJECT_FILE} or ${USER_FILE}`)
  keychainDelete(root, name)
}
