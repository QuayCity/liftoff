// Reading SQL without a parser: comments and strings blanked out (offsets kept), the rest split into
// words. For the rules (rules.ts), and for how a script runs (migration.ts, runner.ts).

import type { Engine } from './config.ts'

export type Token = { up: string; raw: string; at: number; line: number; depth: number }

/** The SQL with comments and string contents replaced by spaces (newlines kept), and quoted identifiers. */
export function mask(sql: string, engine: Engine): { text: string; quoted: Map<number, string> } {
  const out = sql.split('')
  const quoted = new Map<number, string>()
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' '
  }
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    const next = sql[i + 1]
    if ((c === '-' && next === '-') || (c === '#' && engine === 'mysql')) {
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
    } else i++
  }
  return { text: out.join(''), quoted }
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
