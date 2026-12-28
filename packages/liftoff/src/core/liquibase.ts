// Reads Liquibase changelogs whose changesets are SQL ("formatted SQL" files, and the XML, YAML or
// JSON changelogs that only include them), and makes LiftOff scripts of them. Written from the public
// documentation of the format. Changesets in XML, YAML or JSON have no SQL to take over.

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Engine } from './config.ts'
import { configError } from './errors.ts'
import { decode, holds, parseExpression } from './migration.ts'
import { isFormattedSql, walk } from './tools.ts'

export type ChangeSet = {
  id: string
  author: string
  /** as DATABASECHANGELOG has it: the path in the changelog, or logicalFilePath */
  file: string
  /** the file it is in, from the project's folder */
  from: string
  /** the lines of this changeset as they are in the file */
  before: string
  /** lower-case names */
  attributes: Record<string, string>
  comment?: string
  sql: string
  rollback?: string
  /** a `--rollback` that names another changeset */
  rollbackOf?: string
  preconditions: { kind: string; text: string }[]
  onFail: string
  /** the contexts of the include it came in by, with its own */
  contexts: string[]
}

export type Changelog = {
  /** the changelog it starts from */
  root: string
  /** the changelogs that no other one includes; more than one: which is it? */
  roots: string[]
  changeSets: ChangeSet[]
  properties: Record<string, string>
  /** every word used in a context */
  contexts: string[]
  /** changelogs with changesets that are not SQL */
  unsupported: string[]
  notes: string[]
}

const DBMS: Record<Engine, string[]> = { postgresql: ['postgresql'], sqlserver: ['mssql'], mysql: ['mysql'], oracle: ['oracle'], sqlite: ['sqlite'] }

const unquote = (s: string) => s.trim().replace(/^(["'])([\s\S]*)\1$/, '$2')

/** `name:value name:"a value"`, with the names in lower case. */
function attributes(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/([\w-]+)\s*:\s*("[^"]*"|'[^']*'|\S*?(?=\s+[\w-]+\s*:)|.*?(?=\s+[\w-]+\s*:)|.*$)/g)].map((m) => [m[1].toLowerCase(), unquote(m[2])]))
}

/** The changesets of one formatted SQL file. */
export function parseFormatted(text: string, from: string, file = from): { changeSets: ChangeSet[]; properties: [string, Record<string, string>][] } {
  const changeSets: ChangeSet[] = []
  const properties: [string, Record<string, string>][] = []
  let logical = file
  let c: ChangeSet | undefined
  let sql: string[] = []
  let undo: string[] = []
  let lines: string[] = []
  let block = false
  const done = () => {
    if (!c) return
    c.sql = sql.join('\n').trim()
    c.before = lines.join('\n').trim()
    const back = undo.join('\n').trim()
    if (back && !/^(empty|not required)$/i.test(back)) c.rollback = back
    changeSets.push(c)
    ;[sql, undo, lines, c] = [[], [], [], undefined]
  }
  for (const line of text.split(/\r?\n/)) {
    if (block) {
      lines.push(line)
      const end = line.indexOf('*/')
      if (end < 0) undo.push(line)
      else {
        undo.push(line.slice(0, end))
        block = false
      }
      continue
    }
    const set = /^\s*--\s*changeset\s+("[^"]+"|'[^']+'|[^:]+):("[^"]+"|'[^']+'|\S+)(.*)$/i.exec(line)
    if (set) {
      done()
      const a = attributes(set[3])
      const own = a.contextfilter ?? a.context
      c = { id: unquote(set[2]), author: unquote(set[1]), file: a.logicalfilepath ?? logical, from, before: '', attributes: a, sql: '', preconditions: [], onFail: 'halt', contexts: own ? [own] : [] }
      lines.push(line)
      continue
    }
    if (!c) {
      const p = /^\s*--\s*property\s+(.*)$/i.exec(line)
      if (p) {
        const a = attributes(p[1])
        if (a.name) properties.push([a.name, a])
      }
      const head = /^\s*--\s*liquibase\s+formatted\s+sql\s+(.*)$/i.exec(line)
      if (head) logical = attributes(head[1]).logicalfilepath ?? logical
      continue
    }
    lines.push(line)
    if (/^\s*\/\*\s*liquibase\s+rollback\s*$/i.test(line)) {
      block = true
      continue
    }
    const mark = /^\s*--\s*(rollback|comment|preconditions|precondition-[\w-]+|validchecksum|ignorelines)\b:?\s*(.*)$/i.exec(line)
    if (!mark) {
      sql.push(line)
      continue
    }
    const [word, rest] = [mark[1].toLowerCase(), mark[2]]
    if (word === 'rollback') {
      const other = attributes(rest)
      if (other.changesetid) c.rollbackOf = other.changesetid
      else undo.push(rest)
    } else if (word === 'comment') c.comment = rest.trim()
    else if (word === 'preconditions') c.onFail = (attributes(rest).onfail ?? 'halt').toLowerCase()
    else if (word.startsWith('precondition-')) c.preconditions.push({ kind: word.slice('precondition-'.length), text: rest.trim() })
  }
  done()
  return { changeSets, properties }
}

type Include = { file?: string; path?: string; relative: boolean; context?: string } | { property: Record<string, string> }

const xmlText = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e]!)

/** What an XML, YAML or JSON changelog includes; `changeSets`: it also has changesets of its own. */
function includesOf(text: string, file: string): { includes: Include[]; changeSets: boolean } {
  const of = (kind: string, a: Record<string, string>): Include =>
    kind === 'property' ? { property: a } : { ...(kind === 'includeAll' ? { path: a.path } : { file: a.file }), relative: a.relativeToChangelogFile === 'true', context: a.contextFilter ?? a.context }
  if (/\.xml$/i.test(file)) {
    const t = text.replace(/<!--[\s\S]*?-->/g, '')
    const includes = [...t.matchAll(/<(?:\w+:)?(include|includeAll|property)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g)].map((m) =>
      of(m[1], Object.fromEntries([...m[2].matchAll(/([\w:]+)\s*=\s*("[^"]*"|'[^']*')/g)].map((a) => [a[1], xmlText(a[2].slice(1, -1))]))),
    )
    return { includes, changeSets: /<(?:\w+:)?changeSet\b/.test(t) }
  }
  if (/\.json$/i.test(file)) {
    let list: unknown
    try {
      list = (JSON.parse(text) as { databaseChangeLog?: unknown }).databaseChangeLog
    } catch (e) {
      throw configError(`${file}: ${e instanceof Error ? e.message : e}`)
    }
    const items = (Array.isArray(list) ? list : []) as Record<string, Record<string, unknown>>[]
    return {
      includes: items.flatMap((i) => Object.entries(i).filter(([k]) => ['include', 'includeAll', 'property'].includes(k)).map(([k, v]) => of(k, Object.fromEntries(Object.entries(v).map(([a, b]) => [a, String(b)]))))),
      changeSets: items.some((i) => 'changeSet' in i),
    }
  }
  // YAML: a list of `- include:` with `name: value` lines below it, which is all an including changelog has.
  // ponytail: no YAML reader; the short form `- include: {file: x}` is read too, other ways to write it are not.
  const includes: Include[] = []
  let kind = ''
  let a: Record<string, string> = {}
  const end = () => {
    if (kind) includes.push(of(kind, a))
    ;[kind, a] = ['', {}]
  }
  const value = (s: string) => unquote(s.replace(/\s+#.*$/, ''))
  for (const line of text.split(/\r?\n/)) {
    const item = /^\s*-\s*(\w+)\s*:\s*(.*)$/.exec(line)
    if (item) {
      end()
      if (!['include', 'includeAll', 'property'].includes(item[1])) continue
      kind = item[1]
      const short = /^\{(.*)\}/.exec(item[2])
      if (short) a = Object.fromEntries(short[1].split(',').map((p) => [p.slice(0, p.indexOf(':')).trim(), value(p.slice(p.indexOf(':') + 1))]))
      continue
    }
    const pair = /^\s+(\w+)\s*:\s*(.+)$/.exec(line)
    if (pair && kind) a[pair[1]] = value(pair[2])
  }
  end()
  return { includes, changeSets: /^\s*-\s*changeSet\s*:/m.test(text) }
}

const isChangelog = (f: string) => /\.(sql|xml|ya?ml|json)$/i.test(f)

/** The changelog in `dir`, from `root` (or the one its files point to). */
export function readChangelog(dir: string, root?: string, search: string[] = []): Changelog {
  const log: Changelog = { root: '', roots: [], changeSets: [], properties: {}, contexts: [], unsupported: [], notes: [] }
  const all = walk(dir).files
  const read = (f: string) => decode(fs.readFileSync(path.join(dir, f)), f).sql
  const relative = (abs: string, what: string) => {
    const r = path.relative(dir, abs).replaceAll('\\', '/')
    if (r.startsWith('..') || path.isAbsolute(r)) throw configError(`${what} is outside the project's folder; choose the folder that holds them both`)
    return r
  }
  let props: Record<string, string> = {}
  const settings = all.find((f) => /(^|\/)liquibase\.properties$/i.test(f))
  if (settings) props = propertiesOf(read(settings))
  const base = settings ? path.posix.dirname(settings) : '.'
  const places = [base, '.', ...search, ...(props.searchpath ?? '').split(',').map((s) => path.posix.join(base, s.trim())), 'src/main/resources']

  /** A path in a changelog, as a file of the project. */
  const find = (name: string, from?: string): string => {
    const clean = name.replaceAll('\\', '/').replace(/^classpath\*?:/, '').replace(/^\/+/, '')
    const tried = [...(from === undefined ? [] : [path.posix.join(path.posix.dirname(from), clean)]), ...places.map((p) => path.posix.join(p, clean))]
    for (const t of tried) if (!t.startsWith('..') && fs.existsSync(path.join(dir, t))) return relative(path.join(dir, t), name)
    const end = all.filter((f) => f.endsWith(`/${clean}`))
    if (end.length === 1) return end[0]
    throw configError(`the changelog includes ${name}, and it is not in the project's folder`)
  }

  const start = root ?? props.changelogfile ?? props['changelog-file']
  let roots: string[]
  if (start) roots = [find(start)]
  else {
    // The changelog no other one includes. Several of them: in order of their names.
    const logs = all.filter(isChangelog).filter((f) => (/\.sql$/i.test(f) ? isFormattedSql(read(f)) : /databaseChangeLog/.test(read(f))))
    const included = new Set<string>()
    for (const f of logs.filter((f) => !/\.sql$/i.test(f))) {
      for (const i of includesOf(read(f), f).includes) {
        if ('property' in i) continue
        try {
          if (i.file) included.add(find(i.file, i.relative ? f : undefined))
          else if (i.path) for (const x of under(find(i.path, i.relative ? f : undefined))) included.add(x)
        } catch {
          // said when it is read, below
        }
      }
    }
    roots = logs.filter((f) => !included.has(f))
    if (!roots.length) throw configError('no Liquibase changelog found in this folder')
    log.roots = roots
    if (roots.length > 1) log.notes.push(`No changelog includes the others, so all are taken, in order of their names: ${roots.join(', ')}. If one of them is the changelog you run, choose that one`)
  }
  function under(folder: string): string[] {
    return all.filter((f) => f.startsWith(`${folder.replace(/\/$/, '')}/`) && isChangelog(f))
  }

  const seen = new Set<string>()
  const context = (c: string | undefined) => (c?.trim() ? [c.trim()] : [])
  const visit = (f: string, name: string, contexts: string[]) => {
    if (seen.has(f)) return
    seen.add(f)
    const text = read(f)
    if (/\.sql$/i.test(f)) {
      if (!isFormattedSql(text)) {
        // A plain SQL file that is included is one changeset.
        log.changeSets.push({ id: 'raw', author: 'includeAll', file: name, from: f, before: text, attributes: {}, sql: text.trim(), preconditions: [], onFail: 'halt', contexts })
        return
      }
      const r = parseFormatted(text, f, name)
      for (const [k, a] of r.properties) property(k, a, f)
      log.changeSets.push(...r.changeSets.map((c) => ({ ...c, contexts: [...contexts, ...c.contexts] })))
      return
    }
    const r = includesOf(text, f)
    if (r.changeSets) log.unsupported.push(f)
    for (const i of r.includes) {
      if ('property' in i) {
        if (i.property.name) property(i.property.name, i.property, f)
      } else if (i.file) {
        const file = find(i.file, i.relative ? f : undefined)
        visit(file, i.relative ? file : i.file, [...contexts, ...context(i.context)])
      } else if (i.path) {
        const folder = find(i.path, i.relative ? f : undefined)
        for (const file of under(folder)) visit(file, file, [...contexts, ...context(i.context)])
      }
    }
  }
  function property(name: string, a: Record<string, string>, f: string): void {
    if (a.file) log.notes.push(`${f}: the properties in ${a.file} are not read; add the ones the scripts use to [project.placeholders]`)
    if (a.dbms || a.context) log.notes.push(`${f}: the property ${name} is for ${a.dbms ?? a.context} only; check its value in [project.placeholders]`)
    log.properties[name] ??= a.value ?? ''
  }
  log.root = roots[0]
  for (const r of roots) visit(r, r, [])
  const words = new Set<string>()
  for (const c of log.changeSets) for (const x of c.contexts) for (const w of x.match(/[^\s()!,]+/g) ?? []) if (!/^(and|or|not)$/i.test(w)) words.add(w.toLowerCase())
  log.contexts = [...words].sort()
  return log
}

/** A Java properties file, with the names in lower case. */
export function propertiesOf(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split(/\r?\n/).filter((l) => /^\s*[^#!\s][^=:]*[=:]/.test(l)).map((l) => {
      const i = l.search(/[=:]/)
      return [l.slice(0, i).trim().replace(/^liquibase\.(command\.)?/i, '').toLowerCase(), l.slice(i + 1).trim().replace(/\\([\\:=])/g, '$1')]
    }),
  )
}

export type NotCarried = { what: string; why: string }
/** One LiftOff script and the old one it comes from. */
export type Planned = {
  /** what the old tool's table knows it by */
  id: string
  name: string
  sql: string
  undo?: string
  /** the old file, and what it had */
  from: string
  before: string
}

/** Words for a file name. */
export const slug = (s: string) => s.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 100)

/** `CREATE TABLE customers …` gives create_customers; undefined when the first statement says less. */
export function describe(sql: string): string | undefined {
  const m = /^(?:\s|--.*\n|\/\*[\s\S]*?\*\/)*(create|alter|drop)\s+(?:or\s+(?:replace|alter)\s+)?(?:unique\s+)?(?:table|view|index|function|procedure|trigger|sequence|type|schema)\s+(?:if\s+(?:not\s+)?exists\s+)?([\w."`[\]]+)/i.exec(sql)
  const name = m?.[2].split('.').at(-1)
  return m && name ? slug(`${m[1].toLowerCase()} ${name}`) : undefined
}

export type ConvertOptions = {
  engine: Engine
  /** per environment, the contexts its updates ran with (none: every changeset ran) */
  contexts: Record<string, string[]>
}

export function convertChangeSets(log: Changelog, o: ConvertOptions): { scripts: Planned[]; not_carried: NotCarried[] } {
  const scripts: Planned[] = []
  const not_carried: NotCarried[] = []
  const names = new Set<string>()
  let n = 0
  for (const c of log.changeSets) {
    const who = c.author === 'includeAll' && c.id === 'raw' ? c.from : `${c.author}:${c.id}`
    const lose = (why: string) => not_carried.push({ what: who, why })
    const a = c.attributes
    if (a.dbms && !runsOn(a.dbms, o.engine)) {
      lose(`only for ${a.dbms}`)
      continue
    }
    if (a.ignore?.toLowerCase() === 'true') {
      lose('it has ignore:true, so Liquibase does not run it either')
      continue
    }
    const marks: string[] = []
    const envs = Object.entries(o.contexts)
    if (c.contexts.length && envs.length) {
      const exprs = c.contexts.map((x) => parseExpression(x, `${who}: context`))
      const on = envs.filter(([, words]) => !words.length || exprs.every((e) => holds(e, new Set(words.map((w) => w.toLowerCase()))))).map(([e]) => e)
      if (!on.length) {
        lose(`its context (${c.contexts.join(' and ')}) is used on none of the environments`)
        continue
      }
      if (on.length < envs.length) marks.push(`-- liftoff:for ${on.join(' or ')}`)
    }
    if (a.labels) {
      const topics = a.labels.split(/[\s,]+/).filter((t) => /^[\p{L}\p{N}_.-]+$/u.test(t) && !/^(and|or|not)$/i.test(t))
      if (topics.length) marks.push(`-- liftoff:topic ${topics.join(', ')}`)
    }
    const checks = c.preconditions.filter((p) => p.kind === 'sql-check' && c.onFail !== 'warn')
    for (const p of c.preconditions) {
      if (p.kind !== 'sql-check') lose(`its precondition ${p.kind} (${p.text}) has no counterpart; write it as a query with -- liftoff:require`)
      else if (c.onFail === 'warn') lose('its precondition only warns, and is left out')
    }
    for (const p of checks) {
      const m = /^expectedResult:("[^"]*"|'[^']*'|\S+)\s+([\s\S]+?);?\s*$/i.exec(p.text)
      if (!m) {
        lose(`its precondition could not be read: ${p.text}`)
        continue
      }
      const want = unquote(m[1])
      marks.push(`-- liftoff:require SELECT CASE WHEN (${m[2]}) = ${/^-?\d+(\.\d+)?$/.test(want) ? want : `'${want.replaceAll("'", "''")}'`} THEN 1 ELSE 0 END${o.engine === 'oracle' ? ' FROM dual' : ''}`)
    }
    if (marks.some((m) => m.startsWith('-- liftoff:require ')) && c.onFail !== 'halt') marks.push('-- liftoff:require-fail skip')
    if (a.failonerror?.toLowerCase() === 'false') lose('failOnError:false is left out: a script that fails stops the run')
    const always = a.runalways?.toLowerCase() === 'true'
    if (always) lose('it ran every time; now it is a repeatable script, which runs when it changes. Use a callback for something that must run every time')
    const repeatable = always || a.runonchange?.toLowerCase() === 'true'
    const sql = delimited(c.sql, a.enddelimiter, o.engine)
    let undo = c.rollback === undefined ? undefined : delimited(c.rollback, a.rollbackenddelimiter ?? a.enddelimiter, o.engine)
    if (c.rollbackOf) lose(`its rollback runs the changeset ${c.rollbackOf} again; copy that SQL into an undo script`)
    if (undo && repeatable) {
      lose('its rollback is left out: a repeatable script has no undo script')
      undo = undefined
    }
    const about = slug(c.comment ?? '') || (/\p{L}/u.test(c.id) && c.id !== 'raw' ? slug(c.id) : c.id === 'raw' ? slug(path.posix.basename(c.from, '.sql')) : describe(c.sql)) || `changeset_${slug(c.id) || n + 1}`
    let name = repeatable ? `R__${about}.sql` : `V${String(++n).padStart(4, '0')}__${about}.sql`
    for (let i = 2; names.has(name.toLowerCase()); i++) name = `R__${about}_${i}.sql`
    names.add(name.toLowerCase())
    scripts.push({ id: `${c.id}::${c.author}::${c.file}`, name, sql: [...marks, sql].join('\n') + (sql.endsWith('\n') ? '' : '\n'), ...(undo && { undo: `${undo.trimEnd()}\n` }), from: c.from, before: c.before })
  }
  return { scripts, not_carried }
}

function runsOn(dbms: string, engine: Engine): boolean {
  const list = dbms.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean)
  const has = (names: string[]) => names.some((d) => DBMS[engine].includes(d))
  const no = list.filter((d) => d.startsWith('!')).map((d) => d.slice(1))
  const yes = list.filter((d) => !d.startsWith('!'))
  if (yes.includes('none') || has(no)) return false
  return !yes.length || yes.includes('all') || has(yes)
}

/** SQL with statements that end in Liquibase's `endDelimiter`, the way this engine separates them. */
function delimited(sql: string, delimiter: string | undefined, engine: Engine): string {
  const d = delimiter?.replace(/^\\n/, '').trim()
  if (!d || d === ';' || (d.toUpperCase() === 'GO' && engine === 'sqlserver') || (d === '/' && engine === 'oracle')) return sql
  if (engine === 'mysql') return `DELIMITER ${d}\n${sql}\nDELIMITER ;\n`
  const parts = sql.split(new RegExp(`${d.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}[ \\t]*(?=\\r?\\n|$)`)).map((p) => p.trim()).filter(Boolean)
  if (engine === 'sqlserver') return parts.map((p) => `${p}\nGO\n`).join('')
  if (engine === 'oracle') return parts.map((p) => `${p}\n/\n`).join('')
  return parts.map((p) => (p.endsWith(';') ? p : `${p};`)).join('\n')
}

/** The changelogs that no other one includes. */
export function readChangelogRoots(dir: string): string[] {
  return readChangelog(dir).roots
}
