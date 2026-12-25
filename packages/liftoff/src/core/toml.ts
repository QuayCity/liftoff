// Writing liftoff.toml and liftoff.user.toml without losing what people wrote around the values:
// only the lines that change are touched; comments, order and layout stay.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'smol-toml'

type Table = Record<string, unknown>
const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)
const isTables = (v: unknown): v is Table[] => Array.isArray(v) && v.length > 0 && v.every(isTable)
const at = (t: Table, p: string[]): unknown => p.reduce<unknown>((x, k) => (isTable(x) ? x[k] : undefined), t)
const key = (p: string[]) => JSON.stringify(p)

/** `[a.b]` or `[[a.b]]` with the lines up to the next one; the first has no header. */
type Section = { path: string[]; list: boolean; lines: string[] }

/** The path a header or a key names: `a."b.c"` -> a, b.c */
function pathOf(text: string): string[] {
  const out: string[] = []
  for (let t: unknown = parse(`${text} = 0`); isTable(t); ) {
    const [k] = Object.keys(t)
    out.push(k)
    t = t[k]
  }
  return out
}

/** Where the comment at the end of a line starts; the line's length when it has none. */
function commentAt(line: string): number {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === '#') return i
  }
  return line.length
}

/** `text` with the values of `to`: a new text, or `to` written afresh when the layout is one this cannot edit. */
export function edited(text: string, to: Table): string {
  const fresh = `${stringify(to)}\n`
  const wanted = parse(fresh)
  try {
    const out = patch(text, parse(text) as Table, wanted as Table)
    if (isDeepStrictEqual(parse(out), wanted)) return out
  } catch {
    // written afresh
  }
  return fresh
}

function patch(text: string, from: Table, to: Table): string {
  if (isDeepStrictEqual(from, to)) return text
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const sections: Section[] = [{ path: [], list: false, lines: [] }]
  // Key by key: a value may take several lines, so lines are added until they parse.
  const seen = new Set<string>()
  const done = new Set<string>()
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    const header = /^\s*(\[\[?)(.*?)\]\]?\s*(#.*)?$/.exec(line)
    const section = sections.at(-1)!
    if (header) {
      // The comment right above a header belongs to it.
      const above: string[] = []
      while (section.lines.length && /^\s*#/.test(section.lines.at(-1)!)) above.unshift(section.lines.pop()!)
      sections.push({ path: pathOf(header[2]), list: header[1] === '[[', lines: [...above, line] })
      i++
      continue
    }
    if (!line.trim() || /^\s*#/.test(line)) {
      section.lines.push(line)
      i++
      continue
    }
    let n = 1
    for (; ; n++) {
      if (i + n > lines.length) throw new Error('unfinished value')
      try {
        parse(lines.slice(i, i + n).join('\n'))
        break
      } catch {
        // more lines
      }
    }
    const own = lines.slice(i, i + n)
    i += n
    const name = /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+))*)\s*=/.exec(own[0])
    if (!name) throw new Error('no key')
    const p = [...section.path, ...pathOf(name[1])]
    seen.add(key(p))
    // A list of tables is kept or written again as a whole, below.
    if (sections.some((s) => s.list && s.path.every((k, j) => p[j] === k))) {
      section.lines.push(...own)
      continue
    }
    const [was, now] = [at(from, p), at(to, p)]
    if (isDeepStrictEqual(was, now)) section.lines.push(...own)
    else if (now !== undefined) {
      if (isTable(now) || isTables(now)) throw new Error('a table in one line')
      const last = own.at(-1)!
      const comment = last.slice(commentAt(last))
      const value = stringify({ x: now }).trim().slice('x = '.length)
      const gap = /\s*$/.exec(last.slice(0, commentAt(last)))![0]
      section.lines.push(`${name[0].trimEnd()} ${value}${comment && `${gap || ' '}${comment}`}`)
    }
  }

  // Lists of tables ([[project.filters]]): one that changed goes to the end, after what stays.
  let kept = sections.filter((s) => {
    if (!s.list) return s.path.length === 0 || isTable(at(to, s.path)) || sections.some((l) => l.list && l.path.every((k, j) => s.path[j] === k))
    const [was, now] = [at(from, s.path), at(to, s.path)]
    if (isDeepStrictEqual(was, now)) done.add(key(s.path))
    return isDeepStrictEqual(was, now)
  })
  const comments = sections.filter((s) => s.list && !kept.includes(s) && at(to, s.path) !== undefined).flatMap((s) => s.lines.filter((l) => /^\s*#/.test(l)))

  // What is new: a key of a table that is there goes under its other keys, the rest to the end.
  const rest: Table = {}
  const add = (t: Table, p: string[]) => {
    for (const [k, v] of Object.entries(t)) {
      const q = [...p, k]
      if (seen.has(key(q)) || done.has(key(q))) continue
      if (isTable(v) && (Object.keys(v).length || kept.some((s) => key(s.path) === key(q)))) {
        add(v, q)
        continue
      }
      const home = isTable(v) || isTables(v) ? undefined : kept.find((s) => !s.list && key(s.path) === key(p) && (p.length || s.lines.length))
      if (home) {
        let end = home.lines.length
        while (end > 0 && (!home.lines[end - 1].trim() || /^\s*#/.test(home.lines[end - 1]))) end--
        home.lines.splice(end, 0, stringify({ [k]: v }).trim())
      } else {
        let t = rest
        for (const x of p) t = (t[x] ??= {}) as Table
        t[k] = v
      }
    }
  }
  add(to, [])
  kept = kept.filter((s) => s.lines.length)
  let out = kept.flatMap((s) => s.lines).join('\n')
  if (Object.keys(rest).length) out = `${out.trimEnd()}\n\n${comments.length ? `${comments.join('\n')}\n` : ''}${stringify(rest).trim()}\n`
  return out.trimStart() === out ? out.replaceAll('\n', eol) : out.trimStart().replaceAll('\n', eol)
}

/** Writes the file next to itself and moves it into place, so an interrupted save leaves the old one whole. */
export function writeToml(file: string, table: Table): void {
  const there = fs.existsSync(file)
  const text = there ? edited(fs.readFileSync(file, 'utf8'), table) : `${stringify(table)}\n`
  // Through a link, the file it points to is the one to replace.
  const real = there ? fs.realpathSync(file) : file
  const temporary = path.join(path.dirname(real), `.${path.basename(real)}.${process.pid}.tmp`)
  try {
    fs.writeFileSync(temporary, text, there ? { mode: fs.statSync(real).mode } : undefined)
    fs.renameSync(temporary, real)
  } catch {
    // The folder is read-only, or another program holds the file: written in place.
    fs.rmSync(temporary, { force: true })
    fs.writeFileSync(real, text)
  }
}
