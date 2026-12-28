// A command on every environment of a group.

import * as path from 'node:path'
import { asLiftoffError, LiftoffError } from '../core/errors.ts'
import { type Values, type Ctx, type Answer, type Command, current, str, flag, load, Reported, UsageError } from './command.ts'

type GroupResult = { environment: string; ok: boolean; result?: unknown; error?: ReturnType<LiftoffError['report']> }

/** Runs a command on each environment of a group: in turn, or `--parallel` at the same time; stops at the first failure unless told to go on. */
export async function runGroup(group: string, name: string, command: Command, ctx: Ctx, v: Values): Promise<Answer> {
  const parallel = Number(str(v, 'parallel') ?? 1)
  if (!Number.isInteger(parallel) || parallel < 1) throw new UsageError('--parallel must be a whole number, 1 or more')
  if (parallel > 1 && name === 'check') throw new UsageError('check uses the scratch database, so it does the environments of a group one at a time')
  if (flag(v, 'keep')) throw new UsageError('--keep works on one environment, not on a group')
  const members = load(ctx).groupMembers(group)
  const done = new Map<string, GroupResult & { text: string; failure?: LiftoffError }>()
  const waiting = [...members]
  let failed = false
  const work = async () => {
    for (let env = waiting.shift(); env !== undefined && !(failed && !flag(v, 'continue-on-error')); env = waiting.shift()) {
      const mine = { ...v }
      // A file per environment: report.html -> report-customer-a.html
      for (const o of ['report', 'sarif', 'fix-scripts']) {
        const file = str(v, o)
        if (file) mine[o] = o === 'fix-scripts' ? path.join(file, env) : path.join(path.dirname(file), `${path.parse(file).name}-${env}${path.extname(file)}`)
      }
      try {
        const [result, text] = await current.run(env, () => command.run({ ...ctx, env }, mine, undefined))
        done.set(env, { environment: env, ok: true, result, text })
      } catch (e) {
        if (e instanceof UsageError) throw e
        failed = true
        const failure = e instanceof Reported ? e.error : asLiftoffError(e)
        done.set(env, { environment: env, ok: false, ...(e instanceof Reported && { result: e.result }), error: failure.report(), failure, text: e instanceof Reported ? e.text : '' })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, members.length) }, work))
  const list = members.flatMap((m) => done.get(m) ?? [])
  const bad = list.filter((r) => r.failure)
  const result = { group, environments: list.map(({ text: _, failure: __, ...r }) => r), not_run: members.filter((m) => !done.has(m)) }
  const width = Math.max(...members.map((m) => m.length)) + 2
  const text = [
    ...list.filter((r) => r.text).flatMap((r) => [`== ${r.environment} ==`, r.text, '']),
    ...members.map((m) => `${m.padEnd(width)}${!done.has(m) ? 'not run' : (done.get(m)!.failure ? `FAILED  ${done.get(m)!.failure!.message.split('\n')[0]}` : 'ok')}`),
  ].join('\n')
  if (!bad.length) return [result, text]
  const first = bad[0].failure!
  throw new Reported(new LiftoffError(first.code, first.exitCode, `${name} failed on ${bad.length} of ${members.length} environments: ${bad.map((r) => r.environment).join(', ')}`), result, text)
}
