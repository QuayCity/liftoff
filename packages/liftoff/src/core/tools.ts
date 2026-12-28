// The migration tools LiftOff can take a project over from: what they are called, the tables they
// keep in the databases, and how to tell from a folder's files which one it belongs to.

import * as fs from 'node:fs'
import * as path from 'node:path'

export type ToolId = 'flyway' | 'liquibase' | 'atlas' | 'dbup' | 'golang-migrate' | 'dbmate' | 'efcore' | 'alembic' | 'ssdt' | 'pgroll' | 'bytebase' | 'none'

export type Tool = {
  id: ToolId
  name: string
  /** its own tables, left out of comparisons (the pattern of a filter) */
  table?: string
  /** its migrations can become LiftOff scripts; without: a new start only, and why */
  keep: boolean
  why?: string
}

export const TOOLS: Tool[] = [
  { id: 'flyway', name: 'Flyway', table: 'flyway_schema_history', keep: true },
  { id: 'liquibase', name: 'Liquibase', table: 'databasechangelog*', keep: true },
  { id: 'atlas', name: 'Atlas', table: 'atlas_schema_revisions', keep: true },
  { id: 'dbup', name: 'DbUp', table: 'SchemaVersions', keep: true },
  { id: 'golang-migrate', name: 'golang-migrate', table: 'schema_migrations', keep: true },
  { id: 'dbmate', name: 'dbmate', table: 'schema_migrations', keep: true },
  { id: 'efcore', name: 'EF Core', table: '__EFMigrationsHistory', keep: false, why: 'its migrations are C# code, not SQL' },
  { id: 'alembic', name: 'Alembic', table: 'alembic_version', keep: false, why: 'its migrations are Python code, not SQL' },
  { id: 'ssdt', name: 'SQL database project', table: '__RefactorLog', keep: false, why: 'it describes the database and has no migrations' },
  { id: 'pgroll', name: 'pgroll', keep: false, why: 'its migrations are not SQL' },
  { id: 'bytebase', name: 'Bytebase', keep: false, why: 'it keeps its migrations outside your files' },
  { id: 'none', name: 'No tool', keep: false, why: 'there are no scripts to keep' },
]

export const toolById = (id: string): Tool | undefined => TOOLS.find((t) => t.id === id)

const SKIP = new Set(['node_modules', '.git', 'bin', 'obj', 'dist', 'target', 'vendor', 'venv', '.venv', '__pycache__'])

/**
 * The files under a folder, as `a/b.sql`, in order of name. Folders of packages and builds are left
 * out. `whole` is false when there was more than it looks at.
 */
export function walk(dir: string, depth = 8, limit = 20_000): { files: string[]; whole: boolean } {
  const files: string[] = []
  let whole = true
  const visit = (rel: string, left: number): void => {
    let list: fs.Dirent[]
    try {
      list = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return // a folder we may not read
    }
    for (const e of list.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (files.length >= limit) {
        whole = false
        return
      }
      const f = rel ? `${rel}/${e.name}` : e.name
      if (e.isFile()) files.push(f)
      else if (e.isDirectory() && !SKIP.has(e.name)) {
        if (left) visit(f, left - 1)
        else whole = false
      }
    }
  }
  visit('', depth)
  return { files, whole }
}

function head(file: string, bytes = 4096): string {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const b = Buffer.alloc(bytes)
    const text = b.subarray(0, fs.readSync(fd, b, 0, bytes, 0))
    return (text[0] === 0xff && text[1] === 0xfe ? text.toString('utf16le') : text.toString('utf8')).replace(/^\uFEFF/, '')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export const isFormattedSql = (text: string) => /^\s*--\s*liquibase\s+formatted\s+sql\b/i.test(text)

/** Which tool one file belongs to. */
function toolOf(dir: string, f: string): ToolId | undefined {
  const name = f.slice(f.lastIndexOf('/') + 1)
  const text = (n?: number) => head(path.join(dir, f), n)
  if (/^flyway\.(toml|conf)$/i.test(name)) return 'flyway'
  if (/^liquibase\.properties$/i.test(name)) return 'liquibase'
  if (/^atlas\.(sum|hcl)$/.test(name)) return 'atlas'
  if (/^\d+_.*\.up\.sql$/.test(name)) return 'golang-migrate'
  if (/^V\d[\d._]*__.+\.sql$/.test(name)) return 'flyway'
  if (/ModelSnapshot\.cs$/.test(name)) return 'efcore'
  if (name === 'alembic.ini') return 'alembic'
  if (/\.sqlproj$/i.test(name)) return 'ssdt'
  if (/\.(cs|fs|vb)proj$/i.test(name)) return /Include="dbup/i.test(text(200_000)) ? 'dbup' : undefined
  if (/\.sql$/i.test(name)) {
    const t = text()
    return isFormattedSql(t) ? 'liquibase' : /^--\s*migrate:up\b/m.test(t) ? 'dbmate' : undefined
  }
  if (/\.xml$/i.test(name)) return /<databaseChangeLog\b/.test(text()) ? 'liquibase' : undefined
  if (/\.(ya?ml|json)$/i.test(name)) {
    const t = text()
    if (/^\s*[{"]*databaseChangeLog"?\s*:/m.test(t)) return 'liquibase'
    if (/"?operations"?\s*:/.test(t) && /"?(create_table|add_column|alter_column|drop_table|drop_column|create_index|sql|rename_table)"?\s*:/.test(t)) return 'pgroll'
  }
  return undefined
}

export type Recognised = { tool: ToolId; /** the files it was recognised by, as `a/b.sql` */ files: string[] }

/** The tools a folder's files belong to, the one with the most to go by first. A LiftOff project has none. */
export function recognise(dir: string, files = walk(dir).files): Recognised[] {
  const found = new Map<ToolId, string[]>()
  const ours = files.filter((f) => /(^|\/)liftoff\.toml$/.test(f)).map((f) => f.slice(0, -'liftoff.toml'.length))
  for (const f of files) {
    if (ours.some((o) => f.startsWith(o))) continue
    const t = toolOf(dir, f)
    if (t) found.set(t, [...(found.get(t) ?? []), f])
  }
  return [...found].map(([tool, files]) => ({ tool, files })).sort((a, b) => b.files.length - a.files.length)
}
