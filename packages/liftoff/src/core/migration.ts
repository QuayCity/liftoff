// Migration files on disk: naming, versions, checksums, the next version, placeholders, and
// splitting scripts into statements (PostgreSQL) or batches (SQL Server).

import * as fs from 'node:fs'
import * as path from 'node:path'
import { crc32 } from 'node:zlib'
import { configError } from './errors.ts'
import { mask, outsideRoutines, starts, tokenize } from './sql.ts'

export type Kind = 'versioned' | 'repeatable' | 'undo' | 'baseline'

/** `1.2`, `1_2`, `20261008.1104`. Trailing zero parts do not count: 1.0 equals 1. */
export type Version = { parts: bigint[]; text: string }

export function parseVersion(s: string): Version | undefined {
  const raw = s.split(/[._]/)
  if (raw.some((p) => !/^\d+$/.test(p))) return undefined
  const parts = raw.map((p) => BigInt(p))
  while (parts.length > 1 && parts[parts.length - 1] === 0n) parts.pop()
  return { parts, text: s }
}

/** Negative, zero or positive, like a sort comparator. A missing version sorts first. */
export function compareVersions(a: Version | undefined, b: Version | undefined): number {
  if (!a || !b) return (a ? 1 : 0) - (b ? 1 : 0)
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const x = a.parts[i]
    const y = b.parts[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** The same text for the same version: 1, 1.0 and 01 are one version. */
export const versionKey = (v: Version) => v.parts.join('.')

export const sameVersion = (a: Version | undefined, b: Version | undefined) => compareVersions(a, b) === 0 && !!a === !!b

export type Script = {
  kind: Kind
  version: Version | undefined
  description: string
  fileName: string
  path: string
  checksum: number
  sql: string
  /** how the file is saved, when that is not plain UTF-8 */
  encoding?: Encoding
  /** `-- liftoff:batch 5000 pause 2s`: its one UPDATE or DELETE is repeated until it changes nothing (batch.ts) */
  batch?: Batch
  /** a baseline script that starts the numbering again (`-- liftoff:restart` in it) */
  restart?: boolean
  /** `-- liftoff:for <expression>`: the environments it runs on (by name or role); none: all */
  for?: string
  /** `-- liftoff:topic a, b`: what it belongs to (a ticket, a feature), for `migrate --topic` */
  topics?: string[]
  /** `-- liftoff:require <query>`: the first value each returns must be true (or not 0) for the script to run */
  require?: string[]
  /** `-- liftoff:require-fail`: what happens when one does not hold */
  requireFail?: 'stop' | 'skip'
  /** `-- liftoff:timeout 10m`: seconds a statement of it may take */
  timeout?: number
}

/** The line that marks a baseline script as a numbering restart (liftoff rebaseline --restart). */
export const RESTART_MARK = '-- liftoff:restart'

/** `V1.2__add_orders.sql` -> versioned, "1.2", "add orders" */
export function parseName(name: string): { kind: Kind; version: string | undefined; description: string } | undefined {
  if (!name.endsWith('.sql')) return undefined
  const stem = name.slice(0, -4)
  const sep = stem.indexOf('__')
  if (sep < 0) return undefined
  const head = stem.slice(0, sep)
  const kinds: Record<string, Kind> = { V: 'versioned', R: 'repeatable', U: 'undo', B: 'baseline' }
  const kind = kinds[head[0] ?? '']
  if (!kind) return undefined
  const version = head.slice(1)
  if (kind === 'repeatable' ? version !== '' : version === '') return undefined
  return { kind, version: kind === 'repeatable' ? undefined : version, description: stem.slice(sep + 2).replaceAll('_', ' ') }
}

/** Every script under `dir` (sub-folders too): versioned by version, then repeatables by description. */
export function scan(dir: string): Script[] {
  const scripts: Script[] = []
  const files = fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]) : []
  for (const f of files) {
    if (!f.isFile()) continue
    const parsed = parseName(f.name)
    if (!parsed) continue
    let version: Version | undefined
    if (parsed.version !== undefined) {
      version = parseVersion(parsed.version)
      if (!version) throw configError(`${f.name}: version '${parsed.version}' must be numbers separated by . or _`)
    }
    // The history table's columns: a longer name would run the script and then fail to record it.
    for (const [what, value, max] of [['description', parsed.description, 200], ['version', parsed.version ?? '', 50], ['file name', f.name, 1000]] as const) {
      const n = [...value].length
      if (n > max) throw configError(`${f.name}: the ${what} is ${n} characters; the history table holds ${max}`)
    }
    const file = path.join(f.parentPath, f.name)
    const bytes = fs.readFileSync(file)
    const { sql, encoding } = decode(bytes, f.name)
    const restart = parsed.kind === 'baseline' && new RegExp(`^${RESTART_MARK}\\b`, 'm').test(sql)
    scripts.push({ kind: parsed.kind, version, description: parsed.description, fileName: f.name, path: file, checksum: checksum(Buffer.from(sql)), sql, ...(encoding && { encoding }), restart, ...marks(sql, f.name, parsed.kind) })
  }
  for (const kind of ['versioned', 'undo', 'baseline'] as const) {
    const same = scripts.filter((s) => s.kind === kind).sort((a, b) => compareVersions(a.version, b.version))
    for (let i = 1; i < same.length; i++) {
      if (compareVersions(same[i - 1].version, same[i].version) === 0) {
        throw configError(`two scripts share version ${same[i - 1].version!.text}: ${same[i - 1].fileName} and ${same[i].fileName}`)
      }
    }
  }
  return scripts.sort(
    (a, b) =>
      Number(a.kind === 'repeatable') - Number(b.kind === 'repeatable') ||
      compareVersions(a.version, b.version) ||
      (a.description < b.description ? -1 : a.description > b.description ? 1 : 0),
  )
}

/** UTF-8, or UTF-16 with its byte order mark (as SQL Server Management Studio saves). The mark is not part of the SQL. */
export function decode(bytes: Uint8Array, name: string): { sql: string; encoding?: Encoding } {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined
  try {
    const sql = new TextDecoder(utf16 ?? 'utf-8', { fatal: true }).decode(bytes)
    return { sql, encoding: utf16 ? 'UTF-16' : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'UTF-8 with a byte order mark' : undefined }
  } catch {
    throw configError(`${name} is not valid ${utf16 ? 'UTF-16' : 'UTF-8; save it as UTF-8 (an accent in an older encoding, such as Windows-1252, does this)'}`)
  }
}

export type Encoding = 'UTF-8 with a byte order mark' | 'UTF-16'

/** A warning that names the files not saved as plain UTF-8; undefined when there are none. A script can allow it (`-- liftoff:allow file-encoding`). */
export function encodingNote(files: Pick<Script, 'fileName' | 'encoding' | 'sql'>[]): string | undefined {
  const odd = files.filter((f) => f.encoding && !/--[ \t]*liftoff:allow[ \t][^\r\n:]*\bfile-encoding\b/.test(f.sql))
  if (!odd.length) return undefined
  const shown = odd.slice(0, 5).map((f) => `${f.fileName}${f.encoding === 'UTF-16' ? ' (UTF-16)' : ''}`)
  return (
    `saved with a byte order mark: ${shown.join(', ')}${odd.length > 5 ? ` and ${odd.length - 5} more` : ''}. LiftOff runs them, but other tools may not` +
    `${odd.some((f) => f.encoding === 'UTF-16') ? ', and git shows UTF-16 files as binary' : ''}. Save them as UTF-8 without signature; that is safe for scripts that ran already (their checksum stays the same)`
  )
}

export type Batch = { rows: number; pause: number }

/** When a callback runs. */
export const EVENTS = ['before-migrate', 'before-each-script', 'after-each-script', 'after-migrate', 'after-migrate-error', 'before-undo', 'after-undo', 'before-clean', 'after-clean'] as const
export type Event = (typeof EVENTS)[number]

/** Flyway's file names for the same events, so the callbacks of an imported project run as they are. */
const FLYWAY_EVENTS: Record<string, Event> = {
  beforeMigrate: 'before-migrate',
  beforeEachMigrate: 'before-each-script',
  afterEachMigrate: 'after-each-script',
  afterMigrate: 'after-migrate',
  afterMigrateError: 'after-migrate-error',
  beforeUndo: 'before-undo',
  afterUndo: 'after-undo',
  beforeClean: 'before-clean',
  afterClean: 'after-clean',
}

/** A callback: SQL that runs at an event, never recorded in the history table. */
export type Callback = { event: Event; fileName: string; path: string; sql: string; encoding?: Encoding; for?: string; timeout?: number }

/** `after-migrate.sql` and `after-migrate__grants.sql` -> after-migrate; anything else: undefined. */
export function callbackEvent(name: string): Event | undefined {
  if (!name.endsWith('.sql')) return undefined
  const head = name.slice(0, -4).split('__')[0]
  return (EVENTS as readonly string[]).includes(head) ? (head as Event) : Object.hasOwn(FLYWAY_EVENTS, head) ? FLYWAY_EVENTS[head] : undefined
}

/** Every callback under `dir` (sub-folders too), by file name. */
export function scanCallbacks(dir: string): Callback[] {
  const files = fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]) : []
  const out: Callback[] = []
  for (const f of files) {
    const event = f.isFile() ? callbackEvent(f.name) : undefined
    if (!event) continue
    const file = path.join(f.parentPath, f.name)
    const { sql, encoding } = decode(fs.readFileSync(file), f.name)
    const { topics, ...rest } = marks(sql, f.name)
    if (topics) throw configError(`${f.name}: a callback runs at every ${event}; -- liftoff:topic does not apply (use -- liftoff:for to limit where it runs)`)
    out.push({ event, fileName: f.name, path: file, sql, ...(encoding && { encoding }), ...rest })
  }
  return out.sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0))
}

/** The SQL files under `dir` that never run, since their names are neither a script's nor a callback's. */
export function misnamed(dir: string): string[] {
  const files = fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]) : []
  return files
    .filter((f) => f.isFile() && /\.sql$/i.test(f.name) && !parseName(f.name) && !callbackEvent(f.name))
    .map((f) => path.relative(dir, path.join(f.parentPath, f.name)).replaceAll('\\', '/'))
    .sort()
}

/** `misnamed` as a warning; undefined when every SQL file has a name LiftOff reads. */
export function misnamedNote(dir: string): string | undefined {
  const files = misnamed(dir)
  if (!files.length) return undefined
  return `not run, as the name is not a migration's: ${files.join(', ')}. Names look like V0001__add_orders.sql (capital V, two underscores), R__view.sql, U0001__add_orders.sql or after-migrate.sql`
}

/** `90`, `90s`, `10m` or `2h` in seconds; undefined when it is none of these. */
export function parseSeconds(text: string): number | undefined {
  const m = /^(\d+)([smh]?)$/.exec(text.trim())
  return (m && Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600 }[m[2]]!) || undefined
}

type Marks = Pick<Script, 'for' | 'topics' | 'require' | 'requireFail' | 'timeout' | 'batch'>

/** The `-- liftoff:…` lines of a script (or, without `kind`, a callback), checked. */
function marks(sql: string, file: string, kind?: Kind): Marks {
  const out: Marks = {}
  const lines = (mark: string) => [...sql.matchAll(new RegExp(`^[ \\t]*--[ \\t]*liftoff:${mark}[ \\t]+(.*?)[ \\t]*\\r?$`, 'gm'))].map((m) => m[1])
  const fors = lines('for')
  if (fors.length > 1) throw configError(`${file}: one -- liftoff:for line per script (combine them with and / or)`)
  if (fors.length) {
    parseExpression(fors[0], `${file}: liftoff:for`)
    out.for = fors[0]
  }
  const topics = [...sql.matchAll(/^[ \t]*--[ \t]*liftoff:topics?[ \t]+(.*?)[ \t]*\r?$/gm)].flatMap((m) => m[1].split(/[\s,]+/).filter(Boolean))
  for (const t of topics) if (!WORD.test(t) || OPERATORS.has(t.toLowerCase())) throw configError(`${file}: '${t}' cannot be a topic (letters, digits, - _ . and no and / or / not)`)
  if (topics.length) out.topics = [...new Set(topics)]
  const require = lines('require').map((q) => q.replace(/[;\s]+$/, ''))
  const [onFail] = lines('require-fail')
  if (onFail !== undefined && onFail !== 'stop' && onFail !== 'skip') throw configError(`${file}: -- liftoff:require-fail is stop or skip, not '${onFail}'`)
  if (onFail && !require.length) throw configError(`${file}: it has -- liftoff:require-fail but no -- liftoff:require`)
  if (require.length) {
    if (kind !== 'versioned' && kind !== 'repeatable') throw configError(`${file}: -- liftoff:require is for versioned and repeatable scripts`)
    out.require = require
    out.requireFail = onFail ?? 'stop'
  }
  const [timeout] = lines('timeout')
  if (timeout !== undefined) {
    out.timeout = parseSeconds(timeout)
    if (!out.timeout) throw configError(`${file}: -- liftoff:timeout takes a time like 90s, 10m or 2h, not '${timeout}'`)
  }
  const batches = lines('batch')
  if (batches.length) {
    const [, rows, pause] = /^(\d+)(?:[ \t]+pause[ \t]+(\S+))?$/.exec(batches[0]) ?? []
    const seconds = pause === undefined ? 0 : parseSeconds(pause)
    if (batches.length > 1 || !Number(rows) || seconds === undefined) throw configError(`${file}: -- liftoff:batch takes a number of rows, and a pause if you like: -- liftoff:batch 5000 pause 2s`)
    if (kind !== 'versioned') throw configError(`${file}: -- liftoff:batch is for versioned scripts`)
    out.batch = { rows: Number(rows), pause: seconds }
  }
  return out
}

/** A word in a `for` or `topic` expression: an environment name, a role or a topic. */
const WORD = /^[\p{L}\p{N}_.-]+$/u
const OPERATORS = new Set(['and', 'or', 'not'])

type Expr = { word: string } | { not: Expr } | { and: Expr[] } | { or: Expr[] }

/**
 * `prod or test`, `not prod`, `dev, test` (a comma is or), `(eu or us) and not prod`. `not` binds
 * tightest, then `and`, then `or`. Words compare without case.
 */
export function parseExpression(text: string, what: string): Expr {
  const tokens = text.match(/[()!,]|[^\s()!,]+/g) ?? []
  let i = 0
  const fail = (msg: string): never => {
    throw configError(`${what} '${text}': ${msg}`)
  }
  const or = (): Expr => {
    const parts = [and()]
    while (tokens[i] === ',' || tokens[i]?.toLowerCase() === 'or') (i++, parts.push(and()))
    return parts.length === 1 ? parts[0] : { or: parts }
  }
  const and = (): Expr => {
    const parts = [not()]
    while (tokens[i]?.toLowerCase() === 'and') (i++, parts.push(not()))
    return parts.length === 1 ? parts[0] : { and: parts }
  }
  const not = (): Expr => {
    const t = tokens[i++]
    if (t === undefined) return fail('it ends too early')
    if (t === '!' || t.toLowerCase() === 'not') return { not: not() }
    if (t === '(') {
      const e = or()
      if (tokens[i++] !== ')') fail('a ( has no )')
      return e
    }
    if (!WORD.test(t) || OPERATORS.has(t.toLowerCase())) return fail(`unexpected '${t}'`)
    return { word: t.toLowerCase() }
  }
  const e = or()
  if (i < tokens.length) fail(`unexpected '${tokens[i]}'`)
  return e
}

/** Whether the expression holds when exactly `words` are true. */
export function holds(e: Expr, words: Set<string>): boolean {
  if ('word' in e) return words.has(e.word)
  if ('not' in e) return !holds(e.not, words)
  if ('and' in e) return e.and.every((x) => holds(x, words))
  return e.or.some((x) => holds(x, words))
}

/** Whether a script runs on an environment: its `for` expression against the name and the role. */
export function isFor(s: Pick<Script, 'for' | 'fileName'>, env: { name: string; role: string }): boolean {
  return s.for === undefined || holds(parseExpression(s.for, `${s.fileName}: liftoff:for`), new Set([env.name.toLowerCase(), env.role.toLowerCase()]))
}

/**
 * CRC32 over the script's lines without their line endings (`\n`, `\r\n` or a lone `\r`), with a
 * UTF-8 BOM removed, so checkouts with different line endings match. Equals the checksum Flyway
 * stores; pinned by the black-box fixtures in test/fixtures/checksum.
 */
export function checksum(bytes: Uint8Array): number {
  let b = bytes
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3)
  let crc = 0
  let start = 0
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x0a || b[i] === 0x0d) {
      crc = crc32(b.subarray(start, i), crc)
      if (b[i] === 0x0d && b[i + 1] === 0x0a) i++
      start = i + 1
    }
  }
  crc = crc32(b.subarray(start), crc)
  return crc | 0 // stored as a signed 32-bit integer
}

/**
 * The next number, four digits: V0001, V0002, V0003 (after V9999 it keeps counting). A dotted version
 * goes up in its last part (`1.9` -> `1.10`). Baseline scripts count too: after B0150 comes V0151.
 * Projects that already use timestamp versions (UTC `yyyyMMdd.HHmm`, often from Flyway) keep getting
 * timestamps, since a small number would sort before them.
 */
export function nextVersion(existing: Script[], now: Date): string {
  const versions = existing.filter((s) => (s.kind === 'versioned' || s.kind === 'baseline') && s.version).map((s) => s.version!)
  const latest = versions.sort(compareVersions).at(-1)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const stamp = `${p(now.getUTCFullYear(), 4)}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}.${p(now.getUTCHours())}${p(now.getUTCMinutes())}`
  if (!latest) return '0001'
  const firstPart = latest.text.split(/[._]/)[0]
  if (firstPart.length >= 8) return compareVersions(parseVersion(stamp), latest) > 0 ? stamp : bump(latest.text)
  return bump(latest.text)
}

/** From V9990 on: time to rebaseline with a restart, before four digits run out. */
export function versionNote(scripts: Script[]): string | undefined {
  const latest = scripts.filter((s) => (s.kind === 'versioned' || s.kind === 'baseline') && s.version).map((s) => s.version!).sort(compareVersions).at(-1)
  if (!latest || !/^\d{1,7}$/.test(latest.text) || Number(latest.text) < 9990) return undefined
  return `the scripts have reached version ${latest.text}; rebaseline with a restart (liftoff rebaseline --restart) so the numbering starts again at 0001`
}

function bump(text: string): string {
  const cut = Math.max(text.lastIndexOf('.'), text.lastIndexOf('_')) + 1
  const last = text.slice(cut)
  const n = (BigInt(last || '0') + 1n).toString()
  // A plain counter has at least four digits; a part of a dotted version keeps its own width.
  return text.slice(0, cut) + n.padStart(cut === 0 ? Math.max(4, last.length) : last.length, '0')
}

/**
 * Replaces `${name}` with its value. When the project uses placeholders (`strict`), a `${name}`
 * without a value is an error naming it; projects without placeholders run their scripts untouched.
 */
export function applyPlaceholders(sql: string, values: Map<string, string>, strict: boolean, script: string): string {
  const missing: string[] = []
  const out = sql.replace(/\$\{([\p{L}\p{N}_.:-]+)\}/gu, (whole, name: string) => {
    const v = values.get(name)
    if (v !== undefined) return v
    if (strict && !missing.includes(name)) missing.push(name)
    return whole
  })
  if (missing.length) throw configError(`${script} uses placeholders with no value: ${missing.join(', ')}`)
  return out
}

/** PostgreSQL statements that cannot run inside a transaction. */
export function needsNoTransaction(sql: string): boolean {
  const [t, s] = [tokenize(sql, 'postgresql'), [] as string[][]]
  for (const x of t) {
    if (x.up === ';' || !s.length) s.push([])
    if (x.up !== ';') s.at(-1)!.push(x.up)
  }
  return s.some(([a, b, ...rest]) => {
    const concurrently = b === 'CONCURRENTLY' || rest.includes('CONCURRENTLY')
    if (a === 'VACUUM') return true
    if (a === 'CREATE' || a === 'DROP') return b === 'DATABASE' || b === 'TABLESPACE' || ((b === 'INDEX' || rest[0] === 'INDEX') && concurrently)
    if (a === 'ALTER') return b === 'SYSTEM' || (b === 'DATABASE' && rest.includes('TABLESPACE')) || (b === 'TABLE' && rest.includes('DETACH') && concurrently)
    return a === 'REINDEX' && (concurrently || b === 'DATABASE' || b === 'SYSTEM' || b === 'SCHEMA')
  })
}

const noComments = (sql: string) => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '')

/**
 * MySQL commits DDL at once, so a script with DDL cannot be rolled back: it runs outside a
 * transaction (a failure is then recorded for repair). Data changes alone run in one.
 */
export function mysqlNeedsNoTransaction(sql: string): boolean {
  // PREPARE: the statement is in a string, so anything may run.
  return starts(sql, 'mysql').some(([a, b]) => /^(CREATE|ALTER|DROP|RENAME|TRUNCATE|GRANT|REVOKE|PREPARE)$/.test(a) || (a === 'LOCK' && /^TABLES?$/.test(b)))
}

/**
 * Oracle commits DDL at once (and creating a PL/SQL unit is DDL), so a script with DDL cannot be
 * rolled back: it runs outside a transaction (a failure is then recorded for repair).
 */
export function oracleNeedsNoTransaction(sql: string): boolean {
  if (starts(sql, 'oracle').some(([a, b]) => /^(CREATE|ALTER|DROP|RENAME|TRUNCATE|GRANT|REVOKE|PURGE|FLASHBACK|ANALYZE|AUDIT|NOAUDIT)$/.test(a) || (a === 'COMMENT' && b === 'ON'))) return true
  // EXECUTE IMMEDIATE, DBMS_UTILITY.EXEC_DDL_STATEMENT: the statement is in a string, so anything may run.
  return tokenize(sql, 'oracle').some((t, i, all) => (t.up === 'EXECUTE' && all[i + 1]?.up === 'IMMEDIATE') || t.up === 'EXEC_DDL_STATEMENT' || t.up === 'DBMS_SQL')
}

/**
 * SQLite: VACUUM, and the pragmas that are ignored inside a transaction (switching foreign keys off
 * to rebuild a table, the journal mode), need a script that runs outside one.
 */
export function sqliteNeedsNoTransaction(sql: string): boolean {
  return starts(sql, 'sqlite').some(([a, b]) => a === 'VACUUM' || (a === 'PRAGMA' && /^(FOREIGN_KEYS|JOURNAL_MODE|LEGACY_ALTER_TABLE)$/.test(b)))
}

/** SQL Server statements that cannot run inside a transaction. */
export function tsqlNeedsNoTransaction(sql: string): boolean {
  // T-SQL needs no `;`, so a statement can start anywhere.
  const t = outsideRoutines(sql, 'sqlserver')
  const MEDIA = /^(DATABASE|LOG|CERTIFICATE|SERVICE|MASTER|SYMMETRIC|FILELISTONLY|HEADERONLY|LABELONLY|VERIFYONLY|REWINDONLY)$/
  const found = t.some(({ up }, i) => {
    const next = t[i + 1]?.up ?? ''
    if (/^(GRANT|DENY|REVOKE|,)$/.test(t[i - 1]?.up ?? '')) return false // a permission of that name
    if (/^(CREATE|ALTER|DROP)$/.test(up)) return next === 'DATABASE' || next === 'FULLTEXT'
    return up === 'RECONFIGURE' || (/^(BACKUP|RESTORE)$/.test(up) && MEDIA.test(next))
  })
  if (found) return true
  // EXEC('…') and sp_executesql: the statement is in a string.
  const dynamic = t.some(({ up }, i) => (/^EXEC(UTE)?$/.test(up) && t[i + 1]?.up === '(') || up === 'SP_EXECUTESQL')
  return dynamic && /\b((CREATE|ALTER|DROP)\s+(DATABASE|FULLTEXT)|BACKUP|RESTORE|RECONFIGURE)\b/i.test(noComments(sql))
}

/**
 * Splits a SQL Server script into batches on `GO` lines, as sqlcmd and SSMS do; `GO 3` runs the
 * batch three times. A GO inside a string or a block comment does not count.
 */
export function splitBatches(sql: string): { sql: string; times: number }[] {
  const out: { sql: string; times: number }[] = []
  let cur = ''
  let inString = false
  let commentDepth = 0
  let name = '' // the end of the [name] or "name" this is in: a quote there starts no string
  for (const line of sql.split(/(?<=\n)/)) {
    if (!inString && !name && commentDepth === 0) {
      const words = line.trim().split('--')[0].trim().split(/\s+/).filter(Boolean)
      const count = words[1]
      if (words[0]?.toLowerCase() === 'go' && words.length <= 2 && (count === undefined || /^\d+$/.test(count))) {
        if (cur.trim()) out.push({ sql: cur, times: count === undefined ? 1 : Number(count) })
        cur = ''
        continue
      }
    }
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      const next = line[i + 1]
      if (name) {
        if (c === name) name = ''
      } else if (!inString && commentDepth === 0 && (c === '[' || c === '"')) name = c === '[' ? ']' : c
      else if (c === "'" && commentDepth === 0) inString = !inString
      else if (c === '-' && next === '-' && !inString && commentDepth === 0) break
      else if (c === '/' && next === '*' && !inString) {
        commentDepth++
        i++
      } else if (c === '*' && next === '/' && !inString && commentDepth > 0) {
        commentDepth--
        i++
      }
    }
    cur += line
  }
  if (cur.trim()) out.push({ sql: cur, times: 1 })
  return out
}

/**
 * Splits a PostgreSQL script into statements on `;`, respecting quotes, dollar quotes, comments,
 * parentheses and BEGIN ATOMIC … END bodies. Only needed for scripts that run outside a transaction
 * (each statement is then its own implicit one).
 */
export function splitStatements(sql: string): string[] {
  const { text } = mask(sql, 'postgresql')
  const out: string[] = []
  let start = 0
  let parens = 0
  let body = 0
  const push = (end: number) => {
    if (text.slice(start, end).trim()) out.push(sql.slice(start, end).trim())
    start = end + 1
  }
  for (const m of text.matchAll(/[;()]|\bBEGIN\s+ATOMIC\b|\bCASE\b|\bEND\b/gi)) {
    const w = m[0].toUpperCase()
    if (w === '(') parens++
    else if (w === ')') parens = Math.max(0, parens - 1)
    else if (w === ';') {
      if (!parens && !body) push(m.index)
    } else if (w.startsWith('BEGIN')) body = 1
    else if (body) body += w === 'CASE' ? 1 : -1
  }
  push(sql.length)
  return out
}
