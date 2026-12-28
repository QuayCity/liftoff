// Reading SQL without a parser: comments and strings blanked out (offsets kept), the rest split into
// words. For the rules (rules.ts), and for how a script runs (migration.ts, runner.ts).

import type { Engine } from './config.ts'

/**
 * The schemas that scripts make (and do not drop again), in order, also inside EXEC('…').
 * ponytail: found by reading, not by parsing; a name put together at run time is missed.
 */
export function createdSchemas(sqls: string[], engine: Engine): string[] {
  if (engine !== 'postgresql' && engine !== 'sqlserver') return []
  const found = new Map<string, string>()
  for (const sql of sqls) {
    const text = sql.replace(/\/\*[\s\S]*?\*\/|--.*$|^\s*(?:PRINT|RAISERROR|RAISE)\b.*$/gim, '')
    for (const [, verb, raw] of text.matchAll(/\b(CREATE|DROP)\s+SCHEMA\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?!AUTHORIZATION\b)(\[(?:[^\]]|\]\])+\]|"(?:[^"]|"")+"|[\p{L}_][\p{L}\w$]*)/giu)) {
      const plain = raw[0] === '[' ? raw.slice(1, -1).replaceAll(']]', ']') : raw[0] === '"' ? raw.slice(1, -1).replaceAll('""', '"') : engine === 'postgresql' ? raw.toLowerCase() : raw
      if (plain.includes('${')) continue
      const key = engine === 'sqlserver' ? plain.toLowerCase() : plain
      if (verb.toUpperCase() === 'DROP') found.delete(key)
      else if (!found.has(key)) found.set(key, plain)
    }
  }
  return [...found.values()]
}

export type Token = { up: string; raw: string; at: number; line: number; depth: number }

/** `COPY … FROM stdin;` and the rows after it: where the statement starts, its `;`, the rows, and what follows the `\.` line. */
export type CopyBlock = { from: number; semi: number; data: number; dataEnd: number; end: number }

/**
 * How much of `rest`, the start of a line between two statements, is a SQL*Plus command that only
 * formats output or asks for what LiftOff does anyway (stop at the first error); 0 when it is not one.
 */
export function sqlplusNoise(rest: string): number {
  const m =
    /^[ \t]*(?:(?:prompt|pro|rem|remark|spool|ttitle|btitle|column|col|break|compute|clear|timing)(?=[ \t;\r\n]|$)(?![ \t]*(?::=|\.|\())|set[ \t]+(?!transaction\b|constraints?\b|role\b)\w+[ \t]+\S|show?[ \t]+err|whenever[ \t]+(?:sqlerror|oserror)[ \t]+exit\b)[^\n]*/i.exec(rest) ??
    /^[ \t]*(?:exit|quit)(?:[ \t]+[\w.]+)?[ \t]*;?\s*$/i.exec(rest)
  return m ? m[0].length : 0
}

/** The SQL with comments, string contents, the rows of a COPY and SQL*Plus output commands replaced by spaces (newlines kept), and quoted identifiers. */
export function mask(sql: string, engine: Engine): { text: string; quoted: Map<number, string>; copies: CopyBlock[] } {
  const copies: CopyBlock[] = []
  /** where the current statement starts, and whether it has begun */
  let from = 0
  let begun = false
  const out = sql.split('')
  const quoted = new Map<number, string>()
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '
  }
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    const next = sql[i + 1]
    if (engine === 'oracle' && (i === 0 || sql[i - 1] === '\n')) {
      const line = sql.slice(i, sql.indexOf('\n', i) < 0 ? undefined : sql.indexOf('\n', i))
      if (/^[ \t]*\/[ \t]*\r?$/.test(line)) begun = false
      else if (!begun) {
        const skip = sqlplusNoise(/^[ \t]*(exit|quit)\b/i.test(line) ? sql.slice(i) : line)
        if (skip) {
          blank(i, i + skip)
          i += skip
          continue
        }
      }
    }
    // pg_dump writes \restrict and \unrestrict around a dump, for psql.
    if ((c === '-' && next === '-') || (c === '\\' && engine === 'postgresql' && /^\\(un)?restrict\b/.test(sql.slice(i, i + 12))) || (c === '#' && engine === 'mysql')) {
      const end = sql.indexOf('\n', i)
      const stop = end < 0 ? sql.length : end
      blank(i, stop)
      i = stop
    } else if (c === '/' && next === '*') {
      let depth = 0
      let j = i
      do {
        if (sql[j] === '/' && sql[j + 1] === '*') (depth++, (j += 2))
        else if (sql[j] === '*' && sql[j + 1] === '/') (depth--, (j += 2))
        else j++
      } while (depth > 0 && j < sql.length)
      blank(i, j)
      i = j
    } else if ((c === 'q' || c === 'Q') && next === "'" && engine === 'oracle' && !/[\p{L}\p{N}_$#]/u.test(sql[i - 1] ?? '')) {
      // Oracle's q'[ … ]': up to the closing delimiter and a quote.
      const close = ({ '[': ']', '{': '}', '(': ')', '<': '>' } as Record<string, string>)[sql[i + 2]] ?? sql[i + 2]
      const end = sql.indexOf(`${close}'`, i + 3)
      const stop = end < 0 ? sql.length : end + 2
      blank(i + 3, stop - 2)
      i = stop
    } else if (c === "'") {
      // MySQL strings always take backslash escapes; PostgreSQL's only as E'…'.
      const backslash = engine === 'mysql' || (engine === 'postgresql' && /[eE]/.test(sql[i - 1] ?? '') && !/[\p{L}\p{N}_]/u.test(sql[i - 2] ?? ''))
      let j = i + 1
      while (j < sql.length) {
        if (backslash && sql[j] === '\\') j += 2
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2
        else if (sql[j] === "'") break
        else j++
      }
      blank(i + 1, j)
      i = j + 1
    } else if (c === '"' || (c === '[' && engine === 'sqlserver') || (c === '`' && engine === 'mysql')) {
      const close = c === '[' ? ']' : c
      let j = i + 1
      let name = ''
      while (j < sql.length) {
        if (sql[j] === close && sql[j + 1] === close) (name += close, (j += 2))
        else if (sql[j] === close) break
        else name += sql[j++]
      }
      // A quoted name is one word: underscores keep keywords inside it from matching.
      for (let k = i; k <= j && k < sql.length; k++) if (out[k] !== '\n') out[k] = '_'
      quoted.set(i, name)
      i = j + 1
    } else if (c === '$' && engine === 'postgresql') {
      const m = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(i))
      const close = m ? sql.indexOf(m[0], i + m[0].length) : -1
      if (m && close >= 0 && !/[\p{L}\p{N}_$]/u.test(sql[i - 1] ?? '')) {
        blank(i + m[0].length, close)
        i = close + m[0].length
      } else i++
      begun = true
    } else {
      if (c === ';') {
        if (engine === 'postgresql' && /^\s*copy\b[\s\S]*\bfrom\s+stdin\b/i.test(out.slice(from, i).join(''))) {
          const eol = sql.indexOf('\n', i)
          const data = eol < 0 ? sql.length : eol + 1
          const stop = /^\\\.[ \t]*\r?(?:\n|$)/m.exec(sql.slice(data))
          const b = { from, semi: i, data, dataEnd: stop ? data + stop.index : sql.length, end: stop ? data + stop.index + stop[0].length : sql.length }
          copies.push(b)
          blank(b.data, b.end)
          i = b.end - 1
        }
        from = i + 1
        begun = false
      } else if (/\S/.test(c) && !(c === '/' && engine === 'oracle' && !begun)) begun = true
      i++
    }
  }
  return { text: out.join(''), quoted, copies }
}

/** Where a PostgreSQL script has `COPY … FROM stdin` with its rows. */
export const copyBlocks = (sql: string): CopyBlock[] => mask(sql, 'postgresql').copies

/** A line in a script that only a client program understands, not the database. */
export type ClientCommand = { line: number; command: string; tool: string; hint: string }

const INCLUDE = "put that file's SQL in this script, or in a script of its own"
const VALUE = 'use a placeholder: ${name} in the script, with its value in liftoff.toml or --placeholder'
const ENVIRONMENT = 'leave it out: the environment decides which database it is'
/** What to do instead, by the command's name in lower case. */
const INSTEAD: [RegExp, string][] = [
  [/^(\\(i|ir|include|include_relative|\.)|:r|source|\.read|start|@.*)$/, INCLUDE],
  [/^(\\(set|unset|gset|prompt)|:setvar|define|def|undefine|accept|variable|var|\.parameter)$/, VALUE],
  [/^(\\(c|connect)|:connect|connect|conn|\.open)$/, ENVIRONMENT],
  [/^exec(ute)?$/, 'write BEGIN … END; with a line with only / after it'],
  [/^(\\copy|\.import)$/, 'write the rows as INSERT statements (on PostgreSQL also COPY … FROM stdin; with the rows after it)'],
  [/^whenever$/, 'leave it out: LiftOff always stops at the first error'],
]
/** At the start of a line, whatever comes before: no SQL looks like that. `first`: only where a statement starts. */
const CLIENTS: Partial<Record<Engine, { tool: string; line?: RegExp; first?: RegExp }>> = {
  postgresql: { tool: 'psql', line: /^[ \t]*(\\[a-z!?]\w*)/i },
  sqlserver: { tool: 'sqlcmd', line: /^[ \t]*(:(?:setvar|r|connect|on|out|error|exit|quit|list|reset|listvar|xml|serverlist|help|perftrace|ed)\b|!!)/i },
  mysql: { tool: 'the mysql client', line: /^[ \t]*(\\[.!a-z])/i, first: /^[ \t]*(source|system|tee|notee|pager|nopager|prompt|rehash)(?=[ \t;\r]|$)/i },
  sqlite: { tool: 'the sqlite3 shell', first: /^[ \t]*(\.[a-z]\w*)/i },
}
const SQLPLUS = /^(@.*|EXEC|EXECUTE|DEFINE|DEF|UNDEFINE|ACCEPT|CONNECT|CONN|START|HOST|VARIABLE|VAR|PRINT|EXIT|QUIT|WHENEVER)$/

/** The lines of a script that psql, sqlcmd, SQL*Plus or another client would act on and the database refuses. */
export function clientCommands(sql: string, engine: Engine): ClientCommand[] {
  const out: ClientCommand[] = []
  const found = (line: number, command: string, tool: string) =>
    out.push({ line, command, tool, hint: INSTEAD.find(([re]) => re.test(command.toLowerCase()))?.[1] ?? 'leave the line out' })
  if (engine === 'oracle') {
    const t = outsideRoutines(sql, engine)
    for (let i = 0; i < t.length; i++) {
      if (i > 0 && t[i - 1].up !== ';') continue
      if (t[i].up === 'DECLARE' || t[i].up === 'BEGIN') {
        while (i < t.length && !(t[i].up === ';' && t[i].raw === '/')) i++
      }
      // A SQL*Plus command ends with its line, without a ;
      while (i < t.length && SQLPLUS.test(t[i].up)) {
        const { line } = t[i]
        found(line, t[i].raw, 'SQL*Plus')
        while (i < t.length && t[i].line === line) i++
        if (t[i]?.up === 'DECLARE' || t[i]?.up === 'BEGIN') while (i < t.length && !(t[i].up === ';' && t[i].raw === '/')) i++
      }
    }
    return out
  }
  const client = CLIENTS[engine]!
  let open = false
  mask(sql, engine).text.split('\n').forEach((text, n) => {
    const m = client.line?.exec(text) ?? (open ? null : client.first?.exec(text))
    if (m) found(n + 1, m[1], client.tool)
    else if (text.trim()) open = !/;\s*$/.test(text)
  })
  return out
}

export function tokenize(sql: string, engine: Engine): Token[] {
  const { text, quoted } = mask(sql, engine)
  const lineAt: number[] = []
  let line = 1
  for (let k = 0; k < text.length; k++) {
    lineAt.push(line)
    if (text[k] === '\n') line++
  }
  const tokens: Token[] = []
  let depth = 0
  const re = /[\p{L}\p{N}_@#$]+|\S/gu
  // SQL Server batches end at a GO line, Oracle's PL/SQL blocks at a / line; treat them as a statement end.
  const go = engine === 'sqlserver' ? /^[ \t]*go(?:[ \t]+\d+)?[ \t]*\r?$/gim : engine === 'oracle' ? /^[ \t]*\/[ \t]*\r?$/gm : undefined
  const goAt = new Set<number>()
  if (go) for (const m of text.matchAll(go)) goAt.add(m.index + m[0].search(/\S/))
  for (const m of text.matchAll(re)) {
    const at = m.index
    const raw = m[0]
    if (goAt.has(at)) {
      tokens.push({ up: ';', raw, at, line: lineAt[at], depth: 0 })
      depth = 0
      continue
    }
    if (raw === ')') depth = Math.max(0, depth - 1)
    const q = quoted.get(at)
    tokens.push({ up: q === undefined ? raw.toUpperCase() : `"${q}`, raw: q ?? raw, at, line: lineAt[at], depth })
    if (raw === '(') depth++
  }
  return tokens
}

/**
 * The words of a script without the bodies of procedures, functions and triggers, which run later;
 * a `;` stands for each body.
 */
export function outsideRoutines(sql: string, engine: Engine): Token[] {
  const t = tokenize(sql, engine)
  const out: Token[] = []
  let routine = false
  let block = 0
  for (let i = 0; i < t.length; i++) {
    const { up, raw, line } = t[i]
    if (routine) {
      // SQL Server: the rest of the batch; Oracle: up to the / line; elsewhere: the ; after the last END.
      if (engine === 'sqlserver' || engine === 'oracle') {
        if (up === ';' && raw !== ';') routine = false
      } else if (up === 'BEGIN' || up === 'CASE') block += t[i - 1].up === 'END' ? 0 : 1
      else if (up === 'END' && !['IF', 'LOOP', 'WHILE', 'REPEAT'].includes(t[i + 1]?.up ?? '')) block--
      else if (up === ';' && block <= 0) routine = false
      if (!routine) out.push(t[i])
      continue
    }
    out.push(t[i])
    const first = i === 0 || t[i - 1].up === ';' || t[i - 1].line < line
    if (first && (up === 'CREATE' || up === 'ALTER')) {
      const kind = t
        .slice(i + 1, i + 12)
        .map((x) => x.up)
        .find((w) => ['PROCEDURE', 'PROC', 'FUNCTION', 'TRIGGER', 'PACKAGE', 'EVENT', 'TABLE', 'VIEW', 'INDEX', '(', ';'].includes(w))
      routine = !!kind && !['TABLE', 'VIEW', 'INDEX', '(', ';'].includes(kind)
      block = 0
    }
  }
  return out
}

/**
 * The statements with which a script ends the transaction it runs in: COMMIT, ROLLBACK (not to a
 * savepoint), and on MySQL START TRANSACTION, which commits what came before. On SQL Server a
 * COMMIT that goes with a BEGIN TRANSACTION in the script only ends that inner one, so it does not
 * count. Bodies of procedures, functions and triggers are left out: they run later.
 */
export function ownTransaction(sql: string, engine: Engine): { word: 'COMMIT' | 'ROLLBACK' | 'START TRANSACTION'; line: number }[] {
  const t = outsideRoutines(sql, engine)
  const out: ReturnType<typeof ownTransaction> = []
  const NAMES = new Set(['TRAN', 'TRANSACTION', 'WORK'])
  let inner = 0
  for (let i = 0; i < t.length; i++) {
    const { up, line } = t[i]
    const next = t[i + 1]
    const first = i === 0 || t[i - 1].up === ';' || t[i - 1].line < line
    if (engine === 'sqlserver' && up === 'BEGIN' && ['TRAN', 'TRANSACTION', 'DISTRIBUTED'].includes(next?.up ?? '')) inner++
    else if (engine === 'mysql' && first && ((up === 'START' && next?.up === 'TRANSACTION') || (up === 'BEGIN' && (next?.up === ';' || next?.up === 'WORK')))) out.push({ word: 'START TRANSACTION', line })
    else if (up === 'COMMIT' || up === 'ROLLBACK') {
      // The statement, not a column of that name or ON COMMIT DROP.
      const ends = !next || next.up === ';' || next.up === '/' || NAMES.has(next.up) || next.up === 'AND' || next.up === 'WRITE' || (engine === 'sqlserver' && next.line > line)
      if (!ends && !(up === 'ROLLBACK' && next.up === 'TO')) continue
      if (!first && !(engine === 'sqlserver' || NAMES.has(next?.up ?? ''))) continue
      const after = next && NAMES.has(next.up) ? t[i + 2] : next
      if (up === 'ROLLBACK' && (after?.up === 'TO' || (engine === 'sqlserver' && after && after !== next && after.up !== ';' && after.line === line))) continue
      if (up === 'COMMIT' && engine === 'sqlserver' && inner > 0) inner--
      else out.push({ word: up, line })
    }
  }
  return out
}

/** The first words (up to `n`) of each statement; one also starts on a new line, for scripts without `;`. */
export function starts(sql: string, engine: Engine, n = 4): string[][] {
  const t = outsideRoutines(sql, engine)
  const out: string[][] = []
  t.forEach((x, i) => {
    if (x.up !== ';' && (i === 0 || t[i - 1].up === ';' || t[i - 1].line < x.line)) out.push(t.slice(i, i + n).map((w) => w.up))
  })
  return out
}
