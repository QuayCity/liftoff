// Commands for pipelines.

import * as ci from '../../core/ci.ts'
import * as diff from '../../core/diff.ts'
import { configError } from '../../core/errors.ts'
import * as tests from '../../core/tests.ts'
import { type Command, log, str, flag, load, UsageError } from '../command.ts'

export const pipeline: Record<string, Command> = {
  ci: {
    help: 'Write a CI workflow that runs the migrations',
    options: {
      stage: { type: 'string', multiple: true, help: 'Environments to deploy to, in order (repeat the flag; required)' },
      platform: { type: 'string', default: 'github', help: 'Where it runs: github (GitHub Actions), azure (Azure Pipelines), gitlab (GitLab CI) or jenkins' },
      branch: { type: 'string', default: 'main', help: 'The branch whose pushes deploy' },
      'no-checks': { type: 'boolean', help: 'Leave out validate and the drift check' },
      model: { type: 'string', default: 'off', help: 'Pull requests and the schema model: off, check (fail when a model change has no migration script) or generate (write it and commit it to the pull request)' },
      'no-tests': { type: 'boolean', help: 'Pull requests do not run the unit tests (liftoff test); they do when the project has any' },
      'test-undo': { type: 'boolean', help: 'Pull requests also try the undo scripts they add (check --undo) on a throwaway database' },
      install: { type: 'string', default: ci.DEFAULT_INSTALL, help: 'Command that installs liftoff on the runner' },
      write: { type: 'boolean', help: 'Write the file where the platform looks for it: .github/workflows/liftoff.yml, azure-pipelines.yml, .gitlab-ci.yml or Jenkinsfile (otherwise print it)' },
      force: { type: 'boolean', help: 'Replace an existing workflow file' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const stages = (v.stage as string[] | undefined) ?? []
      if (!stages.length) throw configError('--stage is required: name the environments to deploy to, in order')
      const m = str(v, 'model')
      if (m !== 'off' && m !== 'check' && m !== 'generate') throw new UsageError(`--model must be off, check or generate, not '${m}'`)
      const platform = str(v, 'platform') as ci.Platform
      if (!Object.hasOwn(ci.PLATFORMS, platform)) throw new UsageError(`--platform must be ${Object.keys(ci.PLATFORMS).join(', ')}, not '${platform}'`)
      const o: ci.CiOptions = { stages, branch: str(v, 'branch')!, checks: !flag(v, 'no-checks'), install: str(v, 'install')!, model: m, undo: flag(v, 'test-undo'), platform, tests: flag(v, 'no-tests') ? [] : tests.testKinds(cfg) }
      const yaml = ci.workflow(cfg, o)
      const missing = ci.missingForTests(o)
      if (missing) log('warn', missing)
      if (flag(v, 'write')) {
        const written = ci.write(cfg, yaml, flag(v, 'force'), platform)
        return [{ written }, `Wrote ${written}`]
      }
      return [{ yaml }, yaml]
    },
  },
  'create-scratch': {
    help: 'Create an empty scratch database next to the dev database and save it as an environment',
    options: {
      from: { type: 'string', help: 'Dev environment (default: the first with role "dev")' },
      name: { type: 'string', default: 'scratch', help: 'Name for the new environment' },
    },
    async run(ctx, v) {
      const r = await diff.createScratch(load(ctx), str(v, 'from'), str(v, 'name')!)
      return [r, `Created database ${r.database} and saved it as environment '${r.environment}' (role scratch, private)`]
    },
  },
}
