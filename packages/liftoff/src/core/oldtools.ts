// Reads the project of another migration tool: its scripts as LiftOff scripts, the connections in
// its settings, and what does not carry over. Only reads files; nothing is written, and no database
// is needed. Per tool from its public documentation (docs/guide/moving.md has the same by hand).

import * as fs from 'node:fs'
import * as path from 'node:path'
import { anchored, defaultSchemas, redactUrl, splitPassword, type Engine, type Filter, type Role } from './config.ts'
import { ENGINES, engineForUrl } from './db.ts'
import { configError } from './errors.ts'
import * as flyway from './flyway.ts'
import { convertChangeSets, propertiesOf, readChangelog, readChangelogRoots, slug, type NotCarried, type Planned } from './liquibase.ts'
import { callbackEvent, decode, parseName, parseVersion } from './migration.ts'
import { toolById, walk, type ToolId } from './tools.ts'

export type Connection = { name: string; url: string; user?: string; password?: string; role: Role; allow_clean?: boolean; placeholders?: Record<string, string>; /** one person's own: not in the shared settings */ personal?: boolean }

export type ReadOptions = {
  /** needed when no connection was found that tells it */
  engine?: Engine
  /** the old tool's table, when it has another name */
  table?: string
  /** Liquibase: the changelog to start from, when there are more */
  changelog?: string
  /** Liquibase: per environment, the contexts its updates ran with */
  contexts?: Record<string, string[]>
  /** DbUp: the values of `$name$` variables */
  variables?: Record<string, string>
  /** DbUp: the scripts in the order they ran, as its table has them */
  ran?: string[]
}

export type OldProject = {
  tool: ToolId
  /** its scripts can be kept; without: a new start only */
  keep: boolean
  engine?: Engine
  schemas: string[]
  table?: string
  scripts: Planned[]
  not_carried: NotCarried[]
  notes: string[]
  /** Liquibase: more than one changelog to start from, to choose one of */
  changelogs: string[]
  /** Liquibase contexts to say the environments of */
  contexts: string[]
  /** DbUp variables to give a value */
  variables: string[]
  placeholders: Record<string, string>
  filters: Filter[]
  connections: Connection[]
  /** the scripts are one capture of a database (a new start) */
  start?: boolean
}

type Found = Partial<Pick<OldProject, 'engine' | 'schemas' | 'table' | 'scripts' | 'not_carried' | 'notes' | 'changelogs' | 'contexts' | 'variables' | 'placeholders' | 'filters' | 'connections'>>
type Reader = (dir: string, files: string[], o: ReadOptions) => Found

const text = (dir: string, f: string) => decode(fs.readFileSync(path.join(dir, f)), f).sql
const base = (f: string) => path.posix.basename(f)
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
/** SQL with nothing in it but comments and spaces. */
const empty = (sql: string) => !sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '').replace(/[\s;]+/g, '')
const tidy = (sql: string) => `${sql.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()}\n`

export function readOld(tool: ToolId, from: string, o: ReadOptions = {}): OldProject {
  const t = toolById(tool)
  if (!t) throw configError(`LiftOff does not know the tool '${tool}'`)
  if (tool !== 'none' && !(fs.existsSync(from) && fs.statSync(from).isDirectory())) throw configError(`there is no folder ${from}`)
  const { files, whole } = tool === 'none' ? { files: [], whole: true } : walk(from)
  if (!whole) throw configError(`${from} has too many files to look through; choose the folder with the migrations`)
  const f: Found = READERS[tool]?.(from, files, o) ?? {}
  const connections = (f.connections ?? []).map((c) => ({ ...c, url: anchored(from, c.url) }))
  const engine = o.engine ?? f.engine ?? (connections.length ? engineForUrl(connections[0].url).id : undefined)
  const table = o.table ?? f.table ?? t.table
  const pattern = o.table && tool === 'liquibase' ? `${o.table}*` : table
  const schemas = [...(f.schemas ?? (engine ? defaultSchemas(engine) : []))]
  const notes = [...(f.notes ?? [])]
  if (engine) flyway.withCreated(schemas, (f.scripts ?? []).filter((s) => !s.name.startsWith('U')).map((s) => s.sql), engine, f.placeholders ?? {}, notes)
  return {
    tool,
    keep: t.keep,
    ...(engine && { engine }),
    schemas,
    ...(table && { table: table.replace(/\*$/, '') }),
    scripts: f.scripts ?? [],
    not_carried: f.not_carried ?? [],
    notes,
    changelogs: f.changelogs ?? [],
    contexts: f.contexts ?? [],
    variables: f.variables ?? [],
    placeholders: f.placeholders ?? {},
    // Filters look at capitals, and the same tool writes its table in other ones per engine.
    filters: f.filters ?? (pattern ? written(tool, engine, pattern).map((p) => ({ action: 'exclude', object: 'table', pattern: p })) : []),
    connections,
  }
}

/** How the tool's table is written on this engine. */
function written(tool: ToolId, engine: Engine | undefined, p: string): string[] {
  if (engine === 'postgresql' && (tool === 'dbup' || tool === 'liquibase')) return [p.toLowerCase()]
  // MySQL on Windows makes the letters small, on Linux it does not.
  return tool === 'liquibase' ? (engine === 'mysql' ? [p.toUpperCase(), p.toLowerCase()] : [p.toUpperCase()]) : [p]
}

/** A connection as other tools write it, as a LiftOff URL; undefined when it is not one, or has variables in it. */
export function urlFrom(written: string): Pick<Connection, 'url' | 'user' | 'password'> | undefined {
  const w = written.trim().replace(/^(["'])(.*)\1$/, '$2')
  if (/\$\{|\{\{|%\(/.test(w)) return undefined
  let u = flyway.jdbcToUrl(w) ?? w
  u = u.replace(/^postgres(ql)?\+\w+:/i, 'postgres:').replace(/^mysql\+\w+:/i, 'mysql:').replace(/^mariadb(\+\w+)?:/i, 'mysql:').replace(/^mssql(\+\w+)?:/i, 'sqlserver:').replace(/^sqlite3:/i, 'sqlite:').replace(/^(mysql:\/\/[^/]*@)tcp\(([^)]*)\)/i, '$1$2')
  // sqlite:///shop.db is a file next to the project; a fourth slash starts a whole path.
  u = u.replace(/^sqlite:\/\/\/([A-Za-z]:)/i, 'sqlite:$1').replace(/^sqlite:\/\/\/\//i, 'sqlite:/').replace(/^sqlite:\/\/\/?/i, 'sqlite:')
  if (/^sqlserver:\/\//i.test(u) && !u.includes(';')) {
    try {
      const p = new URL(u)
      const db = p.searchParams.get('database') ?? p.pathname.slice(1)
      return { url: `sqlserver://${p.host}${db ? `;databaseName=${db}` : ''};encrypt=true`, ...(p.username && { user: decodeURIComponent(p.username) }), ...(p.password && { password: decodeURIComponent(p.password) }) }
    } catch {
      return undefined
    }
  }
  if (!ENGINES.some((e) => e.matches(u))) return undefined
  const s = splitPassword(u)
  return { url: s.url, ...(s.password !== undefined && { password: s.password }) }
}

const roleOf = (name: string): Role => (/prod|live/i.test(name) ? 'prod' : /^dev/i.test(name) ? 'dev' : /shadow|scratch/i.test(name) ? 'scratch' : 'test')
const connection = (name: string, written: string | undefined, more: { user?: string; password?: string } = {}): Connection[] => {
  const u = written === undefined ? undefined : urlFrom(written)
  const clean = Object.fromEntries(Object.entries(more).filter(([, v]) => v && !v.includes('${')))
  return u ? [{ name: name.replace(/[^A-Za-z0-9_-]/g, '_'), role: roleOf(name), ...u, ...clean }] : []
}

/** The one folder these files are in. */
function oneFolder(files: string[], what: string): string[] {
  const folders = [...new Set(files.map((f) => path.posix.dirname(f)))]
  if (!files.length) throw configError(`no ${what} migrations found in this folder`)
  if (folders.length > 1) throw configError(`${what} migrations are in more than one folder (${folders.join(', ')}); choose one of them`)
  return [...files].sort(byName)
}

/** The tool's own versions when they are all numbers, else 0001, 0002, … in this order. */
function versions(own: string[]): string[] {
  return own.every((v) => parseVersion(v)) ? own : own.map((_, i) => String(i + 1).padStart(4, '0'))
}

const READERS: Partial<Record<ToolId, Reader>> = {
  'golang-migrate'(dir, files) {
    const ups = oneFolder(files.filter((f) => /^\d+_.*\.up\.sql$/.test(base(f))), 'golang-migrate')
    return {
      scripts: ups.map((f) => {
        const [, v, name] = /^(\d+)_(.*)\.up\.sql$/.exec(base(f))!
        const down = f.replace(/\.up\.sql$/, '.down.sql')
        const undo = files.includes(down) ? text(dir, down) : ''
        const sql = text(dir, f)
        return { id: v, name: `V${v}__${slug(name) || 'migration'}.sql`, sql, ...(!empty(undo) && { undo }), from: f, before: sql }
      }),
    }
  },

  dbmate(dir, files) {
    const list = oneFolder(files.filter((f) => /^\d+.*\.sql$/.test(base(f)) && /^--\s*migrate:up\b/m.test(text(dir, f))), 'dbmate')
    const env = files.find((f) => base(f) === '.env')
    const url = env && /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.+?)\s*$/m.exec(text(dir, env))?.[1]
    return {
      connections: connection('default', url),
      scripts: list.map((f) => {
        const before = text(dir, f)
        const part = { up: [] as string[], down: [] as string[] }
        let now: 'up' | 'down' = 'up'
        for (const line of before.split(/\r?\n/)) {
          const m = /^--\s*migrate:(up|down)\b/.exec(line)
          if (m) now = m[1] as 'up' | 'down'
          else if (line.trim() || part[now].at(-1)?.trim()) part[now].push(line)
        }
        const [, v, name] = /^(\d+)_?(.*)\.sql$/.exec(base(f))!
        const undo = part.down.join('\n')
        return { id: v, name: `V${v}__${slug(name) || 'migration'}.sql`, sql: tidy(part.up.join('\n')), ...(!empty(undo) && { undo: tidy(undo) }), from: f, before }
      }),
    }
  },

  atlas(dir, files) {
    const config = files.find((f) => base(f) === 'atlas.hcl')
    const hcl = config ? text(dir, config).replace(/^\s*(#|\/\/).*$/gm, '') : ''
    const named = /dir\s*=\s*"file:\/\/([^"?]+)/.exec(hcl)?.[1]
    const sum = files.filter((f) => base(f) === 'atlas.sum').map((f) => path.posix.dirname(f))
    const folder = named ? path.posix.join(path.posix.dirname(config!), named) : sum.length === 1 ? sum[0] : undefined
    if (folder === undefined && sum.length > 1) throw configError(`Atlas migrations are in more than one folder (${sum.join(', ')}); choose one of them`)
    const connections = [...hcl.matchAll(/^env\s+"([^"]+)"\s*\{([\s\S]*?)^\}/gm)].flatMap((m) => connection(m[1], /^\s*url\s*=\s*"([^"]+)"/m.exec(m[2])?.[1]))
    const list = files.filter((f) => /\.sql$/.test(f) && folder !== undefined && path.posix.dirname(f) === path.posix.normalize(folder)).sort(byName)
    if (!list.length) return { connections, notes: ['There are no versioned migrations here: Atlas works out the changes from a description of the schema. Take the new start; the schema model then describes the schema, in SQL.'] }
    const not_carried: NotCarried[] = []
    const keep = list.filter((f) => {
      const t = text(dir, f)
      if (/^--\s*atlas:checkpoint\b/m.test(t)) not_carried.push({ what: f, why: 'a checkpoint sums up the scripts before it, which are all here' })
      else if (/^--\s*atlas:txtar\b/m.test(t)) not_carried.push({ what: f, why: 'it has more than one part (checks, a down script); copy the part with the migration into a script yourself' })
      else return true
      return false
    })
    const own = keep.map((f) => base(f).slice(0, -4).split('_')[0])
    const v = versions(own)
    return {
      connections,
      not_carried,
      scripts: keep.map((f, i) => {
        const sql = text(dir, f)
        return { id: own[i], name: `V${v[i]}__${slug(base(f).slice(0, -4).split('_').slice(1).join('_')) || 'migration'}.sql`, sql, from: f, before: sql }
      }),
    }
  },

  dbup(dir, files, o) {
    const sqls = files.filter((f) => /\.sql$/i.test(f)).sort(byName)
    if (!sqls.length) throw configError('no SQL scripts found in this folder')
    const left = [...sqls]
    const order: { f: string; id: string }[] = []
    for (const id of o.ran ?? []) {
      const f = matchDbUp(id, left)
      if (!f) continue
      left.splice(left.indexOf(f), 1)
      order.push({ f, id })
    }
    order.push(...left.map((f) => ({ f, id: f })))
    const values = o.variables ?? {}
    const variables = new Set<string>()
    const not_carried: NotCarried[] = files.filter((f) => /\.cs$/i.test(f) && /:\s*(?:\w+\s*,\s*)*IScript\b/.test(text(dir, f))).map((f) => ({ what: f, why: 'a script in C#; write it as SQL, or take the new start' }))
    const scripts = order.map(({ f, id }, i) => {
      const before = text(dir, f)
      for (const m of before.matchAll(/\$([A-Za-z_]\w*)\$/g)) variables.add(m[1])
      const sql = before.replace(/\$([A-Za-z_]\w*)\$/g, (all, n: string) => (n in values ? `\${${n}}` : all))
      return { id, name: `V${String(i + 1).padStart(4, '0')}__${slug(base(f).slice(0, -4)) || 'migration'}.sql`, sql, from: f, before }
    })
    return {
      scripts,
      not_carried,
      variables: [...variables].sort(),
      placeholders: Object.fromEntries(Object.entries(values).filter(([k]) => variables.has(k))),
      notes: [
        ...(order.length > left.length ? [] : ['The numbers follow the names of the files. With a database, LiftOff takes the order in which they ran there.']),
        'Every SQL file in the folder is taken. Scripts of the type RunAlways, or without a journal, belong in a repeatable script or a callback: move those yourself.',
      ],
    }
  },

  liquibase(dir, files, o) {
    const settings = files.find((f) => /^liquibase\.properties$/i.test(base(f)))
    const p = settings ? propertiesOf(text(dir, settings)) : {}
    const connections = connection('default', p.url, { user: p.username, password: p.password })
    const engine = o.engine ?? (connections.length ? engineForUrl(connections[0].url).id : undefined)
    const log = readChangelog(dir, o.changelog)
    const all = o.changelog ? readChangelogRoots(dir) : log.roots
    const found: Found = { connections, changelogs: all.length > 1 ? all : [], contexts: log.contexts, placeholders: log.properties, notes: log.notes }
    if (log.unsupported.length) {
      const why = 'its changesets are not SQL, so there is nothing to keep yet. Take the new start, or let Liquibase write the SQL (see the guide)'
      return { ...found, not_carried: log.unsupported.map((what) => ({ what, why })) }
    }
    return { ...found, ...convertChangeSets(log, { engine: engine ?? 'postgresql', contexts: o.contexts ?? {} }) }
  },

  flyway(dir, files) {
    const configured = flyway.detect(dir).length > 0
    const p = configured ? flyway.readProject(dir, {}, true) : undefined
    const naming = p?.naming ?? {}
    const starts: [string, string][] = [
      [naming.sqlMigrationPrefix ?? 'V', 'V'], [naming.undoSqlMigrationPrefix ?? 'U', 'U'],
      [naming.baselineMigrationPrefix ?? 'B', 'B'], [naming.repeatableSqlMigrationPrefix ?? 'R', 'R'],
    ]
    const separator = naming.sqlMigrationSeparator ?? '__'
    const suffixes = (naming.sqlMigrationSuffixes ?? '.sql').split(',').map((s) => s.trim())
    const rename = (name: string): string | undefined => {
      const suffix = suffixes.find((s) => name.endsWith(s))
      if (!suffix) return undefined
      const stem = name.slice(0, -suffix.length)
      const at = stem.indexOf(separator)
      for (const [prefix, ours] of at < 0 ? [] : starts) {
        const made = stem.startsWith(prefix) && `${ours}${stem.slice(prefix.length, at)}__${stem.slice(at + separator.length)}.sql`
        const n = made ? parseName(made) : undefined
        if (made && n && (n.version === undefined || parseVersion(n.version))) return made
      }
      return callbackEvent(name) ? name : undefined
    }
    const places = (p?.folders ?? [...new Set(files.filter((f) => /^V\d[\d._]*__.+\.sql$/.test(base(f))).map((f) => path.posix.dirname(f)))]).map((f) => path.posix.normalize(f.replaceAll('\\', '/')).replace(/\/$/, ''))
    const outside = places.filter((f) => f.startsWith('..') || path.isAbsolute(f))
    if (outside.length) throw configError(`the scripts are in ${outside.join(', ')}, outside this folder; choose the folder that holds them both`)
    const list = [...new Set(places.flatMap((d) => files.filter((f) => d === '.' || f.startsWith(`${d}/`)).sort(byName)))]
    const not_carried: NotCarried[] = (p?.report.not_converted ?? []).map((n) => ({ what: n.slice(0, n.indexOf(': ')), why: n.slice(n.indexOf(': ') + 2) }))
    const scripts: Planned[] = []
    for (const f of list) {
      const name = rename(base(f))
      if (name) {
        const sql = text(dir, f)
        scripts.push({ id: '', name, sql, from: f, before: sql })
      } else if (starts.some(([p]) => base(f).startsWith(p)) && base(f).includes(separator) || /\.sql(\.conf)?$/i.test(f)) {
        not_carried.push({ what: f, why: /\.sql$/i.test(f) ? 'its name is not one that runs' : 'only .sql files run' })
      }
    }
    const main = p?.engine === 'postgresql' ? p.schemas[0] : 'public'
    // What these two set holds for the script that follows.
    if (main !== 'public') for (const when of ['before-each-script', 'before-undo']) scripts.push({ id: '', name: `${when}__default_schema.sql`, sql: `-- Names without a schema are in ${main}, as they were for the old scripts.\nSET search_path TO "${main.replaceAll('"', '""')}", public;\n`, from: 'the default schema', before: '' })
    if (!p) return { scripts, not_carried, notes: ['No flyway.toml or flyway.conf was found, so the connections and settings are not known.'] }
    return {
      engine: p.engine, schemas: p.schemas, table: p.report.flyway_table, placeholders: p.placeholders, filters: p.filters, scripts, not_carried,
      notes: p.report.notes.filter((n) => !n.includes('history import')),
      connections: p.environments.map(({ name, env, personal }) => ({ name, personal, url: env.url, user: env.user, password: env.password, role: env.role, allow_clean: env.allow_clean, placeholders: env.placeholders })),
    }
  },

  alembic(dir, files) {
    const ini = files.find((f) => base(f) === 'alembic.ini')
    return { connections: connection('default', ini && /^\s*sqlalchemy\.url\s*=\s*(.+?)\s*$/m.exec(text(dir, ini))?.[1]) }
  },
}

/**
 * DbUp's name for a script: a file name, a path, or an embedded resource such as
 * `Shop.Scripts.Script0001 - Customers.sql` (dots for slashes, odd characters as `_`).
 */
export function matchDbUp(id: string, files: string[]): string | undefined {
  const flat = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '_').toLowerCase()
  const want = flat(id)
  const ends = files.filter((f) => want === flat(base(f)) || want.endsWith(`_${flat(base(f))}`))
  if (ends.length < 2) return ends[0]
  // The same name in more than one folder: the one whose folders are in the id too.
  const score = (f: string) => {
    let n = 0
    for (const part of path.posix.dirname(f).split('/').reverse()) if (want.includes(`${flat(part)}_`)) n++
    return n * 1000 + base(f).length
  }
  const best = ends.sort((a, b) => score(b) - score(a))
  return score(best[0]) === score(best[1]) ? undefined : best[0]
}

/** What a screen or a printed preview may show of a connection. */
export const shown = (c: Connection) => ({ name: c.name, url: redactUrl(c.url), user: c.user ?? null, role: c.role, has_password: c.password !== undefined || redactUrl(c.url) !== c.url })
