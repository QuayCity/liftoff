// Names and text in each engine's SQL, and the URL of another database on the same server. Apart
// from the connections (postgres.ts, sqlserver.ts, …), so that using these does not load a driver.
// SQLite's are in sqlite.ts, which has no driver to load.

/** The same connection URL, pointing at another database on the same server. */
export function pgWithDatabase(url: string, db: string): string {
  const scheme = url.indexOf('://')
  if (scheme >= 0) {
    const rest = url.slice(scheme + 3)
    const q = rest.indexOf('?')
    const main = q >= 0 ? rest.slice(0, q) : rest
    const query = q >= 0 ? rest.slice(q) : ''
    return `${url.slice(0, scheme + 3)}${main.split('/')[0]}/${db}${query}`
  }
  // key=value form
  return [...url.split(/\s+/).filter((p) => p && !p.startsWith('dbname=')), `dbname=${db}`].join(' ')
}

/** `[name]`, with `]` doubled, as QUOTENAME does. */
export const msQuote = (s: string) => `[${s.replaceAll(']', ']]')}]`

/** `N'text'`, with `'` doubled. */
export const msLit = (s: string) => `N'${s.replaceAll("'", "''")}'`

/** The same URL pointing at another database on the same server. */
export function msWithDatabase(url: string, db: string): string {
  const parts = url.split(';').filter((p) => !/^\s*(databaseName|database)\s*=/i.test(p))
  return [...parts, `databaseName=${db}`].join(';')
}

/** `` `name` ``, with `` ` `` doubled. */
export const myQuote = (s: string) => `\`${s.replaceAll('`', '``')}\``

/** `'text'`, with `'` and `\` escaped. */
export const myLit = (s: string) => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`

/** The same URL pointing at another database on the same server. */
export function myWithDatabase(url: string, db: string): string {
  const u = new URL(url.trim().replace(/^jdbc:/i, ''))
  u.pathname = `/${encodeURIComponent(db)}`
  return u.toString()
}

const ORA_RESERVED = new Set(
  (
    'ACCESS ADD ALL ALTER AND ANY AS ASC AUDIT BETWEEN BY CHAR CHECK CLUSTER COLUMN COMMENT COMPRESS CONNECT CREATE CURRENT DATE DECIMAL ' +
    'DEFAULT DELETE DESC DISTINCT DROP ELSE EXCLUSIVE EXISTS FILE FLOAT FOR FROM GRANT GROUP HAVING IDENTIFIED IMMEDIATE IN INCREMENT ' +
    'INDEX INITIAL INSERT INTEGER INTERSECT INTO IS LEVEL LIKE LOCK LONG MAXEXTENTS MINUS MLSLABEL MODE MODIFY NOAUDIT NOCOMPRESS NOT ' +
    'NOWAIT NULL NUMBER OF OFFLINE ON ONLINE OPTION OR ORDER PCTFREE PRIOR PUBLIC RAW RENAME RESOURCE REVOKE ROW ROWID ROWNUM ROWS ' +
    'SELECT SESSION SET SHARE SIZE SMALLINT START SUCCESSFUL SYNONYM SYSDATE TABLE THEN TO TRIGGER UID UNION UNIQUE UPDATE USER ' +
    'VALIDATE VALUES VARCHAR VARCHAR2 VIEW WHENEVER WHERE WITH'
  ).split(' '),
)

/**
 * A name as Oracle stores it, written so it reads back the same: a plain upper-case name bare and
 * in lower case (Oracle folds it back), anything else double-quoted.
 */
export function oraQuote(s: string): string {
  return /^[A-Z][A-Z0-9_$#]*$/.test(s) && !ORA_RESERVED.has(s) ? s.toLowerCase() : `"${s.replaceAll('"', '""')}"`
}

/** `'text'`, with `'` doubled. */
export const oraLit = (s: string) => `'${s.replaceAll("'", "''")}'`
