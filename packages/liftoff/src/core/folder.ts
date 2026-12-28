// The folder for a new project: may it go there? A project is never written over another one, and
// the person is told when the folder is in use, by what, and which folder to take instead.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { PROJECT_FILE, USER_FILE } from './config.ts'
import { recognise, toolById, walk } from './tools.ts'

/** What a moved project keeps about the old tool, until every database is recorded (move.ts). */
export const MOVE_FILE = 'liftoff.move.json'

export type Finding = {
  kind: 'liftoff' | 'tool' | 'project' | 'files' | 'inside' | 'taken' | 'not_a_folder' | 'no_rights' | 'path'
  message: string
  /** the files it is about */
  files: string[]
}

export type FolderCheck = {
  path: string
  /** ok: go on. warn: in use, only when the person says so. stop: not possible */
  state: 'ok' | 'warn' | 'stop'
  exists: boolean
  /** it is a git repository, or in one */
  git: boolean
  findings: Finding[]
  /** a folder inside it that is free, when it is in use */
  suggestion: string | null
}

/** Files every new repository has: they do not make a folder "in use". */
const HARMLESS = /^(\.git|\.gitignore|\.gitattributes|\.github|\.editorconfig|\.vscode|\.idea|\.DS_Store|Thumbs\.db|desktop\.ini|(README|LICEN[CS]E|CODEOWNERS|SECURITY|CONTRIBUTING)(\..*)?)$/i

const PROJECTS: [RegExp, string][] = [
  [/^package\.json$/, 'Node.js'],
  [/\.(slnx?|csproj|fsproj|vbproj)$/i, '.NET'],
  [/^(pom\.xml|build\.gradle(\.kts)?)$/, 'Java'],
  [/^go\.mod$/, 'Go'],
  [/^(pyproject\.toml|requirements\.txt|setup\.py|manage\.py)$/, 'Python'],
  [/^Cargo\.toml$/, 'Rust'],
  [/^composer\.json$/, 'PHP'],
  [/^Gemfile$/, 'Ruby'],
]

/** The path with links followed, also when its last part does not exist yet. */
function real(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    const up = path.dirname(p)
    return up === p ? p : path.join(real(up), path.basename(p))
  }
}

const same = (a: string, b: string) => path.relative(a, b) === ''
const inside = (child: string, parent: string) => {
  const r = path.relative(parent, child)
  return r !== '' && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)
}

/** Looks at the folder a new project should go in. `from`: the old project's folder. Writes nothing. */
export function checkFolder(to: string, from?: string): FolderCheck {
  const c: FolderCheck = { path: to.trim(), state: 'ok', exists: false, git: false, findings: [], suggestion: null }
  const add = (state: 'warn' | 'stop', kind: Finding['kind'], message: string, files: string[] = []) => {
    c.findings.push({ kind, message, files: files.slice(0, 5) })
    if (state === 'stop' || c.state === 'ok') c.state = state
  }
  if (!path.isAbsolute(c.path)) {
    add('stop', 'path', c.path ? 'Give the whole path of the folder.' : 'Choose a folder for the new project.')
    return c
  }
  c.path = path.resolve(c.path)
  const dir = real(c.path)
  const old = from ? real(path.resolve(from)) : undefined
  c.exists = fs.existsSync(dir)
  if (c.exists && !fs.statSync(dir).isDirectory()) {
    add('stop', 'not_a_folder', 'This is a file, not a folder.')
    return c
  }

  // Making (and removing) an empty folder is the only sure way to know, on Windows above all.
  let there = dir
  while (!fs.existsSync(there) && path.dirname(there) !== there) there = path.dirname(there)
  try {
    fs.rmdirSync(fs.mkdtempSync(path.join(there, '.liftoff-')))
  } catch {
    add('stop', 'no_rights', `You have no permission to write in ${there}.`)
    return c
  }

  const names = c.exists ? fs.readdirSync(dir) : []
  if (names.includes(PROJECT_FILE)) {
    add('stop', 'liftoff', 'This folder already has a LiftOff project. Open that one, or choose another folder.', [PROJECT_FILE])
    return c
  }

  const used = names.filter((n) => !HARMLESS.test(n))
  if (used.length) {
    // Not deep: a folder such as a home folder may hold anything.
    const files = walk(dir, 4, 5000).files
    const tools = recognise(dir, files)
    for (const t of tools) {
      const name = toolById(t.tool)!.name
      const isOld = old !== undefined && same(dir, old)
      add('warn', 'tool', isOld ? `This is the folder of the old project (${name}). A new folder keeps the two apart.` : `This folder is used by another project: ${name}.`, t.files)
    }
    if (!tools.length && old !== undefined && same(dir, old)) add('warn', 'tool', 'This is the folder of the old project. A new folder keeps the two apart.')
    const other = PROJECTS.map(([re, name]) => ({ name, files: names.filter((n) => re.test(n)) })).filter((p) => p.files.length)
    if (other.length) add('warn', 'project', `This folder is used by another project: ${other.map((p) => p.name).join(' and ')}.`, other.flatMap((p) => p.files))
    if (!c.findings.length) add('warn', 'files', `This folder is not empty: it has ${used.length === 1 ? '1 file or folder' : `${used.length} files and folders`}.`, used)
    const taken = [USER_FILE, MOVE_FILE, 'migrations', 'schema-model'].filter((n) => names.includes(n) && !emptyFolder(path.join(dir, n)))
    if (taken.length) add('stop', 'taken', `The new project needs the ${taken.length === 1 ? 'name' : 'names'} ${taken.join(', ')} here, and nothing of yours is ever replaced.`, taken)
    c.suggestion = ['database', 'liftoff', ...Array.from({ length: 8 }, (_, i) => `database-${i + 2}`)].filter((n) => !names.includes(n)).map((n) => path.join(c.path, n))[0] ?? null
  }

  if (old !== undefined && inside(dir, old)) add('warn', 'inside', `This folder is inside the old project (${from}). In git, the two get mixed up.`)
  for (let up = path.dirname(dir), prev = dir; up !== prev; prev = up, up = path.dirname(up)) {
    if (fs.existsSync(path.join(up, PROJECT_FILE))) {
      add('warn', 'inside', `This folder is inside another LiftOff project (${up}). In git, the two get mixed up.`, [PROJECT_FILE])
      break
    }
  }
  for (let up = dir, prev = ''; up !== prev && !c.git; prev = up, up = path.dirname(up)) c.git = fs.existsSync(path.join(up, '.git'))
  return c
}

function emptyFolder(p: string): boolean {
  try {
    return fs.readdirSync(p).length === 0
  } catch {
    return false
  }
}
