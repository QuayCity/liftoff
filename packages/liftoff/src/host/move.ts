// The calls of the "move from another tool" wizard. The wizard keeps the answers and sends them all
// with each call (`move`), so nothing has to be remembered here. A connection that was found in the
// old settings is named (`old`): its password is read there again, and never sent to the screen.

import * as path from 'node:path'
import type { Args, Host } from './commands.ts'
import { anchored, Config, interpolate, serverOf, type Engine, type Environment, type Role } from '../core/config.ts'
import { withConn } from '../core/db.ts'
import { scratchNextTo } from '../core/diff.ts'
import { configError } from '../core/errors.ts'
import { checkFolder } from '../core/folder.ts'
import * as mv from '../core/move.ts'
import { shown, type ReadOptions } from '../core/oldtools.ts'
import { recognise, toolById, TOOLS, type ToolId } from '../core/tools.ts'

type Env = { name: string; url: string; user: string | null; password: string | null; role: Role; /** the connection in the old settings it comes from */ old?: string | null }
type Input = {
  tool: ToolId; from: string; to: string; name: string; engine: Engine | null; schemas?: string[]; environments: Env[]
  table?: string | null; changelog?: string | null; contexts?: Record<string, string[]>; variables?: Record<string, string>
  /** a new start: the script `move_start` gave */
  start?: { env: string; name: string; sql: string; schemas?: string[] } | null
}

function read(m: Input, ran?: string[]): mv.OldProject {
  const o: ReadOptions = { engine: m.engine ?? undefined, table: m.table || undefined, changelog: m.changelog || undefined, contexts: m.contexts, variables: m.variables, ran }
  return mv.readOld(m.tool, m.from, o)
}

function environments(m: Input, plan: mv.OldProject): mv.Connection[] {
  return m.environments.map((e) => {
    const old = plan.connections.find((c) => c.name === e.old)
    const url = anchored(m.to || m.from, e.url.trim())
    // The old password goes to the server it was for, and to no other.
    const samePlace = old !== undefined && serverName(old.url) === serverName(url)
    return { name: e.name, url, role: e.role, user: e.user || (samePlace ? old.user : undefined), password: e.password || (samePlace ? old.password : undefined), ...(old && e.role === old.role && { allow_clean: old.allow_clean }), ...(old?.placeholders && { placeholders: old.placeholders }), ...(old?.personal && { personal: true }) }
  })
}
/** The server of a URL without its database. A form `serverOf` cannot take apart stays whole: it is only equal to itself. */
export function serverName(url: string): string {
  const s = serverOf(url)
  return /^[^/;\s]+:\d+\//.test(s) ? s.replace(/\/[^?]*/, '/') : s.replace(/;(databasename|database)=[^;]*/g, '')
}

/** The move as the core takes it. DbUp numbers its scripts by the database where the most ran. */
async function full(m: Input): Promise<mv.Move> {
  if (!m.engine) throw configError('choose the database engine first')
  let plan = read(m)
  const envs = environments(m, plan)
  if (m.tool === 'dbup' && !m.start) {
    const lists = await Promise.all(envs.filter((e) => e.role !== 'scratch').map((e) => mv.ranByDbUp(e, plan.table!, plan.schemas).catch(() => [] as string[])))
    const ran = lists.sort((a, b) => b.length - a.length)[0]
    if (ran?.length) plan = read(m, ran)
  }
  if (m.start) plan = { ...plan, schemas: m.start.schemas ?? plan.schemas, start: true, scripts: [{ id: '', name: m.start.name, sql: m.start.sql, from: m.start.env, before: '' }], not_carried: [], contexts: [], variables: [], placeholders: {} }
  return { tool: m.tool, from: m.from, to: m.to, name: m.name, engine: m.engine, schemas: m.schemas, environments: envs, plan }
}

const one = (m: mv.Move, name: unknown): [string, Environment] => {
  const c = m.environments.find((e) => e.name === name)
  if (!c) throw configError(`there is no environment '${name}'`)
  return [c.name, { url: interpolate(c.url), user: c.user, password: c.password, role: c.role, allow_clean: c.role === 'scratch', placeholders: {} }]
}
const view = (p: mv.OldProject) => ({ ...p, connections: p.connections.map(shown) })

export const moveCommands: Record<string, (a: Args, h: Host) => unknown> = {
  move_tools: () => TOOLS.map(({ id, name, keep, why }) => ({ id, name, keep, why: why ?? null })),
  folder_check: (a) => checkFolder(String(a.to ?? ''), a.from ? String(a.from) : undefined),
  move_recognise: (a) => recognise(String(a.from)).map((r) => ({ tool: r.tool, name: toolById(r.tool)!.name, files: r.files.slice(0, 5), count: r.files.length })),
  move_read: (a) => view(read(a.move as Input)),
  /** The same with the databases known: DbUp's own order, and a new start's script. */
  move_plan: async (a) => view((await full(a.move as Input)).plan),
  move_test: async (a) => {
    const m = await full(a.move as Input)
    const [name, env] = one(m, a.env)
    return withConn(name, env, async (c) => ({ ...(await c.serverInfo()), objects: await c.userObjects(m.schemas ?? m.plan.schemas, 'liftoff_schema_history'), ...(c.notice && { warning: c.notice }) }))
  },
  move_scratch: async (a) => {
    const [name, env] = one(await full(a.move as Input), a.env)
    return scratchNextTo(name, env)
  },
  move_start: async (a) => {
    const m = await full({ ...(a.move as Input), start: null })
    const { schemas, scripts: [s] } = await mv.startFrom(m, String(a.env))
    return { env: a.env, name: s.name, sql: s.sql, schemas }
  },
  move_prove: async (a, h) => {
    const s = mv.stage(await full(a.move as Input))
    try {
      return await mv.prove(s.cfg, String(a.env), { keepScratch: a.erase !== true }, h.log)
    } finally {
      s.remove()
    }
  },
  /** Each database of a moved project: whether what ran there is recorded. */
  move_state: async (a) => {
    const cfg = Config.load(String(a.path))
    return Promise.all([...cfg.environments].filter(([, e]) => e.role !== 'scratch').map(async ([name, e]) => {
      try {
        return { name, role: e.role, recorded: await withConn(name, e, async (c) => (await c.readHistory(cfg.historySchema(), cfg.project.history_table)).length > 0), error: null }
      } catch (x) {
        return { name, role: e.role, recorded: false, error: x instanceof Error ? x.message : String(x) }
      }
    }))
  },
  move_record: (a, h) => mv.record(Config.load(String(a.path)), String(a.env), { acceptDifferences: a.accept === true }, h.log),
}

export async function create(a: Args): Promise<string> {
  const m = await full(a.move as Input)
  mv.createProject(m, a.accept === true)
  return path.resolve(m.to)
}
