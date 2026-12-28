// Commands for the history table, and clean.

import { configError } from '../../core/errors.ts'
import * as runner from '../../core/runner.ts'
import { type Command, log, str, load } from '../command.ts'

export const history: Record<string, Command> = {
  baseline: {
    help: 'Mark an existing database as already at a version, so older scripts never run there',
    options: {
      version: { type: 'string', default: '1', help: 'The version the database is at' },
      description: { type: 'string', default: 'baseline', help: 'A note for the history table' },
    },
    async run(ctx, v) {
      await runner.baseline(load(ctx), ctx.env, str(v, 'version')!, str(v, 'description')!, log)
      return [{ baseline: str(v, 'version') }, '']
    },
  },
  repair: {
    help: 'Remove failed runs, accept edited scripts, forget scripts whose files were deleted',
    async run(ctx) {
      return [await runner.repair(load(ctx), ctx.env, log), '']
    },
  },
  clean: {
    help: "Erase every object in the project's schemas (only where allow_clean = true, or a scratch database)",
    async run(ctx) {
      return [{ cleaned: await runner.clean(load(ctx), ctx.env, log) }, '']
    },
  },
  'mark-applied': {
    help: 'Record a pending script as applied without running it (the dev database it was written from)',
    positional: { name: 'SCRIPT', help: 'File name in the migrations folder, e.g. V3__add_customers.sql' },
    async run(ctx, _v, script) {
      if (!script) throw configError('name the script to record, e.g. liftoff mark-applied V3__add_customers.sql')
      await runner.markApplied(load(ctx), ctx.env, script, log)
      return [{ recorded: script }, '']
    },
  },
}
