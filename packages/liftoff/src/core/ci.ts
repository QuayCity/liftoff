// The CI workflow generator (S17): a file for GitHub Actions, Azure Pipelines, GitLab CI or Jenkins that runs the
// project's migrations, stage by stage. Secrets come from the repository's settings; nothing secret is written into the file.

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Config } from './config.ts'
import { configError } from './errors.ts'

export type CiOptions = {
  /** environments to deploy to, in order; each waits for the one before */
  stages: string[]
  /** the branch whose pushes deploy */
  branch: string
  /** run validate and a drift check (with an HTML report) before migrating */
  checks: boolean
  /** shell command that installs the liftoff CLI on the runner */
  install: string
  /**
   * The schema model in pull requests:
   *   off      nothing
   *   check    fail the pull request when a model change has no migration script
   *   generate write that migration script and commit it to the pull request
   */
  model?: 'off' | 'check' | 'generate'
  /** pull requests also try the undo scripts they add, on a throwaway database */
  undo?: boolean
  /** the kinds of unit tests the project has (tests.ts): pull requests run them on a throwaway database */
  tests?: string[]
  /** where it runs (default github) */
  platform?: Platform
}

/** A throwaway database for the pull-request job, per engine: the service, and the scratch URL into it. */
const SCRATCH_PASSWORD = 'Scratch-only-1'
function scratchService(engine: string): { service: string; url: string; prepare: string } {
  if (engine === 'sqlserver') {
    return {
      service:
        '    services:\n      scratch:\n        image: mcr.microsoft.com/mssql/server:2022-latest\n' +
        `        env:\n          ACCEPT_EULA: 'Y'\n          MSSQL_SA_PASSWORD: '${SCRATCH_PASSWORD}'\n        ports: ['1433:1433']\n`,
      url: `sqlserver://localhost:1433;databaseName=scratch;encrypt=true;trustServerCertificate=true;user=sa;password=${SCRATCH_PASSWORD}`,
      // SQL Server has no "create this database on start"; wait until it answers, then create it.
      prepare:
        '      - name: Create the scratch database\n        run: |\n' +
        '          for _ in $(seq 1 30); do\n' +
        `            docker exec \${{ job.services.scratch.id }} /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P '${SCRATCH_PASSWORD}' -Q 'CREATE DATABASE scratch' && exit 0\n` +
        '            sleep 2\n          done\n          exit 1\n',
    }
  }
  if (engine === 'mysql') {
    return {
      service:
        '    services:\n      scratch:\n        image: mysql:8.4\n' +
        `        env:\n          MYSQL_ROOT_PASSWORD: '${SCRATCH_PASSWORD}'\n          MYSQL_DATABASE: scratch\n        ports: ['3306:3306']\n` +
        `        options: >-\n          --health-cmd 'mysqladmin ping -h 127.0.0.1 -uroot -p${SCRATCH_PASSWORD}' --health-interval 2s --health-timeout 5s --health-retries 60\n`,
      url: `mysql://root:${SCRATCH_PASSWORD}@localhost:3306/scratch`,
      prepare: '',
    }
  }
  // SQLite: the scratch database is a file in the checkout; nothing to start.
  if (engine === 'sqlite') return { service: '', url: 'sqlite:ci_scratch.db', prepare: '' }
  if (engine === 'oracle') {
    // gvenzl's Oracle Free images (Oracle's free edition), made for CI: APP_USER is the scratch schema.
    return {
      service:
        '    services:\n      scratch:\n        image: gvenzl/oracle-free:23-slim-faststart\n' +
        `        env:\n          ORACLE_PASSWORD: '${SCRATCH_PASSWORD}'\n          APP_USER: scratch\n          APP_USER_PASSWORD: '${SCRATCH_PASSWORD}'\n        ports: ['1521:1521']\n` +
        "        options: >-\n          --health-cmd healthcheck.sh --health-interval 5s --health-timeout 5s --health-retries 60\n",
      url: `oracle://scratch:${SCRATCH_PASSWORD}@localhost:1521/FREEPDB1`,
      prepare: '',
    }
  }
  return {
    service:
      '    services:\n      scratch:\n        image: postgres:16\n' +
      `        env:\n          POSTGRES_PASSWORD: '${SCRATCH_PASSWORD}'\n          POSTGRES_DB: scratch\n        ports: ['5432:5432']\n` +
      "        options: >-\n          --health-cmd 'pg_isready -U postgres' --health-interval 2s --health-timeout 5s --health-retries 30\n",
    url: `postgres://postgres:${SCRATCH_PASSWORD}@localhost:5432/scratch`,
    prepare: '',
  }
}

/** The throwaway database as a plain `docker run`, where the platform has no services of its own; ends when it answers. */
function dockerScratch(engine: string, name: string, publish: (port: number) => string): string[] {
  const run = (port: number, rest: string) => `docker run -d --name ${name} -p ${publish(port)} ${rest}`
  const wait = (times: number, probe: string) => [`for _ in $(seq 1 ${times}); do`, `  ${probe} && exit 0`, '  sleep 2', 'done', 'exit 1']
  if (engine === 'sqlite') return []
  if (engine === 'sqlserver') {
    return [
      run(1433, `-e ACCEPT_EULA=Y -e 'MSSQL_SA_PASSWORD=${SCRATCH_PASSWORD}' mcr.microsoft.com/mssql/server:2022-latest`),
      ...wait(30, `docker exec ${name} /opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P '${SCRATCH_PASSWORD}' -Q 'CREATE DATABASE scratch'`),
    ]
  }
  // Over TCP: while the images of MySQL and PostgreSQL initialise, their server listens on the socket only.
  if (engine === 'mysql') return [run(3306, `-e 'MYSQL_ROOT_PASSWORD=${SCRATCH_PASSWORD}' -e MYSQL_DATABASE=scratch mysql:8.4`), ...wait(60, `docker exec ${name} mysqladmin ping -h 127.0.0.1 -uroot '-p${SCRATCH_PASSWORD}' --silent`)]
  if (engine === 'oracle') return [run(1521, `-e 'ORACLE_PASSWORD=${SCRATCH_PASSWORD}' -e APP_USER=scratch -e 'APP_USER_PASSWORD=${SCRATCH_PASSWORD}' gvenzl/oracle-free:23-slim-faststart`), ...wait(60, `docker exec ${name} healthcheck.sh`)]
  return [run(5432, `-e 'POSTGRES_PASSWORD=${SCRATCH_PASSWORD}' -e POSTGRES_DB=scratch postgres:16`), ...wait(30, `docker exec ${name} pg_isready -h 127.0.0.1 -U postgres -d scratch`)]
}

/** The undo scripts a pull request adds: run, undone and run again. `base` is the branch it goes into, as the shell sees it. */
const undoCheck = (base: string) => `liftoff --environment ci_scratch check --undo --since "origin/${base}" --scratch ci_scratch`
/** What the job with the throwaway database is for: its id and its name. */
function scratchFor(o: CiOptions): [id: string, name: string] | undefined {
  if (withModel(o)) return ['schema_model', 'Schema model']
  if (o.undo) return ['undo_scripts', o.tests?.length ? 'Undo scripts and tests' : 'Undo scripts']
  return o.tests?.length ? ['database_tests', 'Tests'] : undefined
}
const TEST_RESULTS = 'liftoff-tests.xml'
/** The commands that run the unit tests. `container`: the throwaway database's, where commands can run in it. */
function testCommands(o: CiOptions, container?: string): string[] {
  if (!o.tests?.length) return []
  return [
    ...(o.tests.includes('pgtap') && container ? [`docker exec ${container} sh -c "apt-get update -qq && apt-get install -y -qq postgresql-16-pgtap"`] : []),
    ...(o.tests.includes('tsqlt') ? ['liftoff test --prepare-server --scratch ci_scratch'] : []),
    `liftoff test --scratch ci_scratch --junit ${TEST_RESULTS}`,
  ]
}
/** Folders besides the migrations whose changes start the checks of a pull request. */
const alsoWatched = (cfg: Config, o: CiOptions, all: string) => [...(withModel(o) ? ['schema-model'] : []), ...(o.tests?.length ? [cfg.test.folder.replaceAll('\\', '/')] : [])].map((f) => `${yamlStr(f + all)}, `).join('')

const withModel = (o: CiOptions) => o.model === 'check' || o.model === 'generate'
const MODEL_BUILDS = 'liftoff model --check --scratch ci_scratch'
const MODEL_COVERED = 'liftoff check --model --scratch ci_scratch'

/** Every pull request: the scripts it adds must be numbered after everything on the branch it goes into, and pass the rules. */
function orderJob(o: CiOptions): string {
  return (
    "  migration-order:\n    name: 'New migration scripts: order and rules'\n    if: github.event_name == 'pull_request'\n    runs-on: ubuntu-latest\n" +
    // security-events: the findings go to code scanning, which shows them on the pull request's lines.
    '    permissions:\n      contents: read\n      security-events: write\n' +
    '    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n' +
    `      - name: Install LiftOff\n        run: ${yamlStr(o.install)}\n` +
    '      - name: Check the numbering\n        env:\n          BASE: ${{ github.base_ref }}\n        run: liftoff renumber --check --after "origin/$BASE"\n' +
    '      - name: The rules on the new scripts\n        env:\n          BASE: ${{ github.base_ref }}\n        run: liftoff lint --since "origin/$BASE" --sarif liftoff-rules.sarif\n' +
    // Code scanning needs a public repository or GitHub Advanced Security; without it only this step fails.
    "      - name: Show the findings on the pull request\n        if: always() && hashFiles('liftoff-rules.sarif') != ''\n        continue-on-error: true\n" +
    '        uses: github/codeql-action/upload-sarif@v4\n        with:\n          sarif_file: liftoff-rules.sarif\n          category: liftoff-rules\n'
  )
}

/** The pull-request job with a throwaway database: the schema model must build and its changes need a migration script; the undo scripts must work. */
function scratchJob(cfg: Config, o: CiOptions, migrations: string): string {
  const generate = o.model === 'generate'
  const sc = scratchService(cfg.project.engine)
  const [id, name] = scratchFor(o)!
  let y = `  ${id.replace('_', '-')}:\n    name: ${yamlStr(name)}\n` + "    if: github.event_name == 'pull_request'\n    runs-on: ubuntu-latest\n"
  if (generate) y += '    permissions:\n      contents: write\n'
  y += sc.service
  y +=
    '    env:\n' +
    `      LIFTOFF_ENV_CI_SCRATCH_URL: ${yamlStr(sc.url)}\n      LIFTOFF_ENV_CI_SCRATCH_ROLE: scratch\n`
  y += '    steps:\n      - uses: actions/checkout@v7\n'
  // To commit back, check out the pull request's own branch (pull requests from forks cannot be written to),
  // with history, so new scripts can be numbered after the base branch. A token of your own
  // (LIFTOFF_PUSH_TOKEN) makes GitHub run the checks again on the commit; its own token does not.
  if (generate) y += '        with:\n          ref: ${{ github.head_ref }}\n          fetch-depth: 0\n          token: ${{ secrets.LIFTOFF_PUSH_TOKEN || github.token }}\n'
  else if (o.undo) y += '        with:\n          fetch-depth: 0\n'
  y += `      - name: Install LiftOff\n        run: ${yamlStr(o.install)}\n`
  y += sc.prepare
  if (o.undo) y += `      - name: The undo scripts work\n        env:\n          BASE: \${{ github.base_ref }}\n        run: ${undoCheck('$BASE')}\n`
  for (const run of testCommands(o, '${{ job.services.scratch.id }}')) y += `      - name: ${run.startsWith('liftoff test --scratch') ? 'The unit tests' : 'Prepare the database for the tests'}\n        run: ${run}\n`
  if (o.tests?.length) y += `      - name: Keep the test results\n        if: always()\n        uses: actions/upload-artifact@v7\n        with:\n          name: liftoff-tests\n          path: ${TEST_RESULTS}\n          if-no-files-found: ignore\n`
  if (!withModel(o)) return y
  y += '      - name: The schema model builds\n        run: liftoff model --check --scratch ci_scratch\n'
  if (!generate) {
    y += '      - name: Every schema model change has a migration script\n        run: liftoff check --model --scratch ci_scratch\n'
    return y
  }
  y +=
    '      - name: Write the migration script for the schema model changes\n' +
    "        run: liftoff generate --from model --scratch ci_scratch --description 'pull request ${{ github.event.number }}'\n" +
    '      - name: Number the new scripts after the base branch\n        env:\n          BASE: ${{ github.base_ref }}\n        run: liftoff renumber --after "origin/$BASE"\n' +
    '      - name: Commit it to the pull request\n        run: |\n' +
    `          if [ -n "$(git status --porcelain -- ${migrations})" ]; then\n` +
    "            git config user.name 'liftoff[bot]'\n" +
    "            git config user.email 'liftoff-bot@users.noreply.github.com'\n" +
    `            git add ${migrations}\n` +
    "            git commit -m 'Migration script for the schema model changes'\n" +
    '            git push\n' +
    '          fi\n'
  return y
}

export { DEFAULT_INSTALL } from './version.ts'

/** `LIFTOFF_ENV_<NAME>_…` as the CLI reads it. */
export const envVar = (env: string, field: string) => `LIFTOFF_ENV_${env.toUpperCase().replaceAll('-', '_')}_${field}`

const yamlStr = (s: string) => `'${s.replaceAll("'", "''")}'`

/** Checks the options for any platform; returns the migrations folder without a trailing slash. */
function checked(cfg: Config, o: CiOptions): string {
  if (!o.stages.length) throw configError('choose at least one environment to deploy to')
  if (!o.branch.trim() || !o.install.trim()) throw configError('a branch and an install command are needed')
  for (const s of o.stages) {
    const env = cfg.env(s)
    if (env.role === 'dev' || env.role === 'scratch') throw configError(`'${s}' is a ${env.role} database; CI deploys to test and production environments`)
  }
  return cfg.project.migrations.replace(/\/+$/, '')
}

export function githubActions(cfg: Config, o: CiOptions): string {
  const migrations = checked(cfg, o)
  let y =
    `# Written by LiftOff. Add these repository secrets: ${o.stages.map((s) => envVar(s, 'PASSWORD')).join(', ')}\n` +
    `# (and ${o.stages.map((s) => envVar(s, 'URL')).join(', ')} if the connection URL is not in liftoff.toml).\n` +
    '# Pull requests: make "New migration scripts: order and rules" a required check, and turn on\n' +
    '# "Require branches to be up to date before merging", so every script is numbered after what merged first.\n' +
    (o.model === 'generate'
      ? '# Optional secret LIFTOFF_PUSH_TOKEN (a fine-grained token with contents: write): with it, the checks run\n# again on the commit that adds the migration script (GitHub does not start them for its own token).\n'
      : '') +
    'name: Database migrations\n' +
    `on:\n  push:\n    branches: [${yamlStr(o.branch)}]\n    paths: [${yamlStr(`${migrations}/**`)}, 'liftoff.toml']\n` +
    `  pull_request:\n    paths: [${alsoWatched(cfg, o, '/**')}${yamlStr(`${migrations}/**`)}, 'liftoff.toml']\n` +
    '  workflow_dispatch:\n' +
    // A job that writes (a script to commit, findings to upload) asks for that itself.
    'permissions:\n  contents: read\n' +
    // Deployments queue up; pull-request checks run side by side.
    "concurrency:\n  group: liftoff-${{ github.event_name == 'pull_request' && github.ref || 'migrations' }}\n  cancel-in-progress: false\n" +
    'jobs:\n' +
    orderJob(o) +
    (scratchFor(o) ? scratchJob(cfg, o, migrations) : '')
  let previous: string | undefined
  for (const s of o.stages) {
    const job = s.toLowerCase().replace(/[^a-z0-9]/g, '-')
    y += `  ${job}:\n    name: ${yamlStr(`Migrate ${s}`)}\n    runs-on: ubuntu-latest\n`
    y += "    if: github.event_name != 'pull_request'\n"
    if (previous) y += `    needs: ${previous}\n`
    // A GitHub environment of the same name holds approvals and its own secrets.
    y += `    environment: ${yamlStr(s)}\n`
    const pw = envVar(s, 'PASSWORD')
    y += `    env:\n      ${pw}: \${{ secrets.${pw} }}\n`
    y += '    steps:\n      - uses: actions/checkout@v7\n'
    y += `      - name: Install LiftOff\n        run: ${yamlStr(o.install)}\n`
    const e = yamlStr(s)
    if (o.checks) {
      y += `      - name: Validate\n        run: liftoff --environment ${e} validate\n`
      y += `      - name: Check for drift\n        run: liftoff --environment ${e} check --drift --report checks-${job}.html\n`
    }
    y += `      - name: Migrate\n        run: liftoff --environment ${e} migrate\n`
    if (o.checks) {
      y += `      - name: Keep the check report\n        if: always()\n        uses: actions/upload-artifact@v7\n        with:\n          name: checks-${job}\n          path: checks-${job}.html\n          if-no-files-found: ignore\n`
    }
    previous = job
  }
  return y
}

/**
 * Azure Pipelines: the same jobs as stages. Pull requests run the checks (a build validation policy on
 * Azure Repos, the `pr` trigger on GitHub); pushes to the branch deploy, one Azure DevOps environment per stage.
 * The scratch database is a plain `docker run`, so its name is known and both engines wait the same way.
 */
export function azurePipelines(cfg: Config, o: CiOptions): string {
  const migrations = checked(cfg, o)
  const generate = o.model === 'generate'
  const install = `    - script: ${yamlStr(o.install)}\n      displayName: Install LiftOff\n`
  const base = '      env:\n        BASE: $(System.PullRequest.TargetBranch)\n'
  const paths = `${alsoWatched(cfg, o, o.tests?.length ? '/**' : '')}${yamlStr(migrations)}, 'liftoff.toml'`
  let y =
    `# Written by LiftOff. Add these as secret pipeline variables (or in a linked variable group): ${o.stages.map((s) => envVar(s, 'PASSWORD')).join(', ')}\n` +
    `# (and ${o.stages.map((s) => envVar(s, 'URL')).join(', ')} if the connection URL is not in liftoff.toml).\n` +
    '# Each stage deploys to the Azure DevOps environment of the same name: give it approvals there, and an\n' +
    '# "Exclusive lock" check so deployments queue up. On Azure Repos, pull requests run this pipeline through a\n' +
    `# build validation policy on ${o.branch}; make it required, so every script is numbered after what merged first.\n` +
    (generate ? '# Writing the script commits to the pull request: give the project\'s Build Service "Contribute" on the repository.\n' : '') +
    `trigger:\n  branches:\n    include: [${yamlStr(o.branch)}]\n  paths:\n    include: [${yamlStr(migrations)}, 'liftoff.toml']\n` +
    `pr:\n  paths:\n    include: [${paths}]\n` +
    'stages:\n' +
    "- stage: pull_request\n  displayName: 'Pull request checks'\n  condition: eq(variables['Build.Reason'], 'PullRequest')\n  dependsOn: []\n  jobs:\n" +
    "  - job: migration_order\n    displayName: 'New migration scripts: order and rules'\n    pool:\n      vmImage: ubuntu-latest\n" +
    '    steps:\n    - checkout: self\n      fetchDepth: 0\n' + install +
    `    - script: liftoff renumber --check --after "origin/\${BASE#refs/heads/}"\n      displayName: Check the numbering\n${base}` +
    `    - script: liftoff lint --since "origin/\${BASE#refs/heads/}"\n      displayName: The rules on the new scripts\n${base}`
  const scratchOf = scratchFor(o)
  if (scratchOf) {
    const engine = cfg.project.engine
    const url = scratchService(engine).url
    y +=
      `  - job: ${scratchOf[0]}\n    displayName: ${yamlStr(scratchOf[1])}\n    pool:\n      vmImage: ubuntu-latest\n` +
      `    variables:\n      LIFTOFF_ENV_CI_SCRATCH_URL: ${yamlStr(url)}\n      LIFTOFF_ENV_CI_SCRATCH_ROLE: scratch\n` +
      `    steps:\n    - checkout: self\n${generate || o.undo ? '      fetchDepth: 0\n' : ''}${generate ? '      persistCredentials: true\n' : ''}` + install +
      (engine === 'sqlite'
        ? ''
        : `    - script: |\n${dockerScratch(engine, 'scratch', (p) => `${p}:${p}`).map((l) => `        ${l}\n`).join('')}      displayName: Start the scratch database\n`) +
      (o.undo ? `    - script: ${undoCheck('${BASE#refs/heads/}')}\n      displayName: The undo scripts work\n${base}` : '') +
      testCommands(o, 'scratch').map((run) => `    - script: ${run}\n      displayName: ${run.startsWith('liftoff test --scratch') ? 'The unit tests' : 'Prepare the database for the tests'}\n`).join('') +
      (o.tests?.length ? `    - task: PublishTestResults@2\n      condition: succeededOrFailed()\n      inputs:\n        testResultsFormat: JUnit\n        testResultsFiles: ${TEST_RESULTS}\n` : '') +
      (withModel(o) ? '    - script: liftoff model --check --scratch ci_scratch\n      displayName: The schema model builds\n' : '')
    if (o.model === 'check') {
      y += '    - script: liftoff check --model --scratch ci_scratch\n      displayName: Every schema model change has a migration script\n'
    } else if (generate) {
      // The checkout is the merge commit; write on the pull request's own branch instead.
      y +=
        '    - script: git checkout -B "${SOURCE#refs/heads/}" "origin/${SOURCE#refs/heads/}"\n      displayName: Check out the pull request branch\n' +
        '      env:\n        SOURCE: $(System.PullRequest.SourceBranch)\n' +
        "    - script: liftoff generate --from model --scratch ci_scratch --description 'pull request $(System.PullRequest.PullRequestId)'\n" +
        '      displayName: Write the migration script for the schema model changes\n' +
        `    - script: liftoff renumber --after "origin/\${BASE#refs/heads/}"\n      displayName: Number the new scripts after the base branch\n${base}` +
        '    - script: |\n' +
        `        if [ -n "$(git status --porcelain -- ${migrations})" ]; then\n` +
        "          git config user.name 'liftoff[bot]'\n" +
        "          git config user.email 'liftoff-bot@users.noreply.dev.azure.com'\n" +
        `          git add ${migrations}\n` +
        "          git commit -m 'Migration script for the schema model changes'\n" +
        '          git push origin "HEAD:${SOURCE#refs/heads/}"\n' +
        '        fi\n      displayName: Commit it to the pull request\n' +
        '      env:\n        SOURCE: $(System.PullRequest.SourceBranch)\n'
    }
  }
  let previous: string | undefined
  for (const s of o.stages) {
    const stage = `migrate_${s.replace(/[^A-Za-z0-9_]/g, '_')}`
    const job = s.toLowerCase().replace(/[^a-z0-9]/g, '-')
    const pw = envVar(s, 'PASSWORD')
    // Secret variables reach a script only when mapped in by name.
    const step = (run: string, name: string) => `          - script: ${run}\n            displayName: ${name}\n            env:\n              ${pw}: $(${pw})\n`
    const e = yamlStr(s)
    y +=
      `- stage: ${stage}\n  displayName: ${yamlStr(`Migrate ${s}`)}\n  dependsOn: ${previous ?? '[]'}\n` +
      "  condition: and(succeeded(), ne(variables['Build.Reason'], 'PullRequest'))\n  jobs:\n" +
      `  - deployment: migrate\n    displayName: ${yamlStr(`Migrate ${s}`)}\n    pool:\n      vmImage: ubuntu-latest\n    environment: ${e}\n` +
      '    strategy:\n      runOnce:\n        deploy:\n          steps:\n          - checkout: self\n' +
      `          - script: ${yamlStr(o.install)}\n            displayName: Install LiftOff\n`
    if (o.checks) y += step(`liftoff --environment ${e} validate`, 'Validate') + step(`liftoff --environment ${e} check --drift --report checks-${job}.html`, 'Check for drift')
    y += step(`liftoff --environment ${e} migrate`, 'Migrate')
    if (o.checks) y += `          - publish: checks-${job}.html\n            artifact: checks-${job}\n            displayName: Keep the check report\n            condition: always()\n            continueOnError: true\n`
    previous = stage
  }
  return y
}

/** The throwaway database as a GitLab service; it answers to the name `scratch`. */
function gitlabService(engine: string): { service: string; url: string } {
  const service = (image: string, vars: Record<string, string>, more = '') =>
    `  services:\n    - name: ${image}\n      alias: scratch\n${more}      variables:\n${Object.entries(vars).map(([k, v]) => `        ${k}: '${v}'\n`).join('')}`
  const url = scratchService(engine).url.replace('localhost', 'scratch')
  const P = SCRATCH_PASSWORD
  if (engine === 'sqlite') return { service: '', url }
  if (engine === 'mysql') return { url, service: service('mysql:8.4', { MYSQL_ROOT_PASSWORD: P, MYSQL_DATABASE: 'scratch' }) }
  if (engine === 'oracle') return { url, service: service('gvenzl/oracle-free:23-slim-faststart', { ORACLE_PASSWORD: P, APP_USER: 'scratch', APP_USER_PASSWORD: P }) }
  if (engine === 'sqlserver') {
    // SQL Server has no "create this database on start", so the service does it itself.
    const start = `/opt/mssql/bin/sqlservr & until /opt/mssql-tools18/bin/sqlcmd -C -b -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -Q "CREATE DATABASE scratch"; do sleep 2; done; wait`
    return { url, service: service('mcr.microsoft.com/mssql/server:2022-latest', { ACCEPT_EULA: 'Y', MSSQL_SA_PASSWORD: P }, `      entrypoint: ['/bin/bash', '-c']\n      command: ['${start}']\n`) }
  }
  return { url, service: service('postgres:16', { POSTGRES_PASSWORD: P, POSTGRES_DB: 'scratch' }) }
}

/** GitLab CI: merge requests run the checks; pushes to the branch deploy, one stage per environment. */
export function gitlabCi(cfg: Config, o: CiOptions): string {
  const migrations = checked(cfg, o)
  const generate = o.model === 'generate'
  const base = '$CI_MERGE_REQUEST_TARGET_BRANCH_NAME'
  const paths = `${alsoWatched(cfg, o, '/**/*')}${yamlStr(`${migrations}/**/*`)}, 'liftoff.toml'`
  const script = (lines: string[]) => lines.map((l) => `    - ${yamlStr(l)}\n`).join('')
  const check = (job: string, more: string, lines: string[]) =>
    `${job}:\n  stage: checks\n${more}  rules:\n    - if: $CI_PIPELINE_SOURCE == "merge_request_event"\n      changes: [${paths}]\n  script:\n` +
    // GitLab fetches the merge request only; the numbering and "new scripts" need its target branch.
    script([`git fetch origin "+refs/heads/${base}:refs/remotes/origin/${base}"`, ...lines])
  let y =
    `# Written by LiftOff. Add these CI/CD variables, masked and protected: ${o.stages.map((s) => envVar(s, 'PASSWORD')).join(', ')}\n` +
    `# (and ${o.stages.map((s) => envVar(s, 'URL')).join(', ')} if the connection URL is not in liftoff.toml).\n` +
    '# In the merge request settings, turn on "Pipelines must succeed" and a merge method that needs an up-to-date\n' +
    '# branch, so every script is numbered after what merged first. A production environment waits until someone\n' +
    '# starts it in the pipeline; protected environments can limit who.\n' +
    (generate ? '# LIFTOFF_PUSH_TOKEN: a project access token with write_repository, to commit the migration script to the merge request (masked, not protected: merge requests need it).\n' : '') +
    `stages: [${['checks', ...o.stages].map(yamlStr).join(', ')}]\n` +
    `workflow:\n  rules:\n    - if: $CI_PIPELINE_SOURCE == "merge_request_event"\n    - if: $CI_COMMIT_BRANCH == ${JSON.stringify(o.branch)}\n` +
    "default:\n  image: buildpack-deps:bookworm-scm\n  before_script:\n" + script([o.install, 'git config --global --add safe.directory "$CI_PROJECT_DIR"']) +
    "variables:\n  GIT_DEPTH: '0'\n\n" +
    check('migration_order', '', [`liftoff renumber --check --after "origin/${base}"`, `liftoff lint --since "origin/${base}"`])
  const scratchOf = scratchFor(o)
  if (scratchOf) {
    const { service, url } = gitlabService(cfg.project.engine)
    const lines = service ? ['for _ in $(seq 1 90); do liftoff --environment ci_scratch test-connection && break; sleep 2; done'] : []
    if (o.undo) lines.push(undoCheck(base))
    lines.push(...testCommands(o))
    if (withModel(o)) lines.push(MODEL_BUILDS)
    if (o.model === 'check') lines.push(MODEL_COVERED)
    if (generate) {
      const source = '$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME'
      lines.push(
        // The checkout may be the merged result; write on the merge request's own branch instead.
        `git fetch origin "${source}" && git checkout -B "${source}" FETCH_HEAD`,
        'liftoff generate --from model --scratch ci_scratch --description "merge request $CI_MERGE_REQUEST_IID"',
        `liftoff renumber --after "origin/${base}"`,
        `if [ -n "$(git status --porcelain -- ${migrations})" ]; then git config user.name 'liftoff[bot]'; git config user.email 'liftoff-bot@users.noreply.gitlab.com'; git add ${migrations}; git commit -m 'Migration script for the schema model changes'; git push "https://liftoff:$LIFTOFF_PUSH_TOKEN@$CI_SERVER_HOST/$CI_PROJECT_PATH.git" "HEAD:${source}"; fi`,
      )
    }
    y += '\n' + check(scratchOf[0], `${o.tests?.length ? `  artifacts:\n    when: always\n    reports:\n      junit: ${TEST_RESULTS}\n` : ''}${service}  variables:\n    LIFTOFF_ENV_CI_SCRATCH_URL: ${yamlStr(url)}\n    LIFTOFF_ENV_CI_SCRATCH_ROLE: scratch\n`, lines)
  }
  for (const s of o.stages) {
    const e = yamlStr(s)
    const job = s.toLowerCase().replace(/[^a-z0-9]/g, '_')
    const report = `checks-${job}.html`
    y +=
      `\nmigrate_${job}:\n  stage: ${e}\n  environment:\n    name: ${e}\n` +
      // One deployment at a time, over all pipelines.
      '  resource_group: liftoff\n' +
      `  rules:\n    - if: $CI_COMMIT_BRANCH == ${JSON.stringify(o.branch)} && $CI_PIPELINE_SOURCE != "schedule"\n` +
      (cfg.env(s).role === 'prod' ? '      when: manual\n      allow_failure: false\n' : '') +
      '  script:\n' +
      script([...(o.checks ? [`liftoff --environment ${e} validate`, `liftoff --environment ${e} check --drift --report ${report}`] : []), `liftoff --environment ${e} migrate`]) +
      (o.checks ? `  artifacts:\n    when: always\n    paths: [${report}]\n` : '')
  }
  return y
}

/** A Groovy string that Groovy leaves alone. */
const groovy = (s: string) => `'${s.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

/** Jenkins: a declarative pipeline for a multibranch job. Pull requests run the checks; the branch deploys. */
export function jenkinsfile(cfg: Config, o: CiOptions): string {
  checked(cfg, o)
  if (o.model === 'generate') throw configError('in Jenkins the pipeline cannot commit to the pull request: choose to require a migration script (--model check) instead')
  const sh = (line: string) => `        sh ${groovy(line)}\n`
  const stage = (name: string, body: string) => `    stage(${groovy(name)}) {\n${body}    }\n`
  const base = '$CHANGE_TARGET'
  let y =
    `// Written by LiftOff, for a multibranch pipeline. Add these credentials ("Secret text"): ${o.stages.map((s) => envVar(s, 'PASSWORD')).join(', ')}\n` +
    '// Let the branch source discover pull requests as "merged with the current target branch": the checks compare with it.\n' +
    `// Agents need Linux, git and curl${scratchFor(o) ? (cfg.project.engine === 'sqlite' ? '' : ', and Docker for the scratch database') : ''}.\n` +
    'pipeline {\n  agent any\n  options {\n    disableConcurrentBuilds()\n  }\n  stages {\n' +
    stage('Install LiftOff', `      steps {\n${sh(o.install)}      }\n`) +
    stage('New migration scripts: order and rules', `      when { changeRequest() }\n      steps {\n${sh(`liftoff renumber --check --after "origin/${base}"`)}${sh(`liftoff lint --since "origin/${base}"`)}      }\n`)
  const scratchOf = scratchFor(o)
  if (scratchOf) {
    const name = '"liftoff-$BUILD_TAG"'
    const { url } = scratchService(cfg.project.engine)
    // Docker picks a free port, so builds that share an agent do not get in each other's way.
    const start = dockerScratch(cfg.project.engine, name, (p) => `127.0.0.1::${p}`)
    const port = /localhost:(\d+)/.exec(url)?.[1]
    const [before, after] = url.split(`localhost:${port}`)
    y += stage(
      scratchOf[1],
      '      when { changeRequest() }\n      environment {\n        LIFTOFF_ENV_CI_SCRATCH_ROLE = \'scratch\'\n' +
        (port ? '' : `        LIFTOFF_ENV_CI_SCRATCH_URL = ${groovy(url)}\n`) +
        '      }\n      steps {\n' +
        (port
          ? `        sh '''\n${start.map((l) => `          ${l}\n`).join('')}        '''\n` +
            `        script {\n          def port = sh(script: ${groovy(`docker port ${name} ${port}/tcp | head -n 1 | sed "s/.*://"`)}, returnStdout: true).trim()\n` +
            `          env.LIFTOFF_ENV_CI_SCRATCH_URL = ${groovy(`${before}127.0.0.1:`)} + port + ${groovy(after)}\n        }\n`
          : '') +
        (o.undo ? sh(undoCheck(base)) : '') +
        testCommands(o, name).map(sh).join('') +
        (withModel(o) ? sh(MODEL_BUILDS) + sh(MODEL_COVERED) : '') +
        '      }\n' +
        (port || o.tests?.length ? `      post {\n        always {\n${o.tests?.length ? `          junit testResults: ${groovy(TEST_RESULTS)}, allowEmptyResults: true\n` : ''}${port ? `          sh ${groovy(`docker rm -f ${name}`)}\n` : ''}        }\n      }\n` : ''),
    )
  }
  for (const s of o.stages) {
    const e = yamlStr(s)
    const pw = envVar(s, 'PASSWORD')
    const report = `checks-${s.toLowerCase().replace(/[^a-z0-9]/g, '-')}.html`
    const prod = cfg.env(s).role === 'prod'
    y += stage(
      `Migrate ${s}`,
      `      when {\n        beforeInput true\n        branch ${groovy(o.branch)}\n      }\n` +
        // Jenkins has no environments with approvals, so production asks here.
        (prod ? `      input {\n        message ${groovy(`Migrate ${s}?`)}\n      }\n` : '') +
        `      environment {\n        ${pw} = credentials(${groovy(pw)})\n      }\n      steps {\n` +
        (o.checks ? sh(`liftoff --environment ${e} validate`) + sh(`liftoff --environment ${e} check --drift --report ${report}`) : '') +
        sh(`liftoff --environment ${e} migrate`) +
        '      }\n' +
        (o.checks ? `      post {\n        always {\n          archiveArtifacts artifacts: ${groovy(report)}, allowEmptyArchive: true\n        }\n      }\n` : ''),
    )
  }
  return `${y}  }\n}\n`
}

/** Per platform: its name, where it looks for the file (relative to the project folder), and what writes it. */
export const PLATFORMS = {
  github: { name: 'GitHub Actions', file: '.github/workflows/liftoff.yml', build: githubActions },
  azure: { name: 'Azure Pipelines', file: 'azure-pipelines.yml', build: azurePipelines },
  gitlab: { name: 'GitLab CI', file: '.gitlab-ci.yml', build: gitlabCi },
  jenkins: { name: 'Jenkins', file: 'Jenkinsfile', build: jenkinsfile },
}
export type Platform = keyof typeof PLATFORMS
/** What the throwaway database of the pipeline does not have, and the tests need. */
export function missingForTests(o: CiOptions): string | undefined {
  const gitlab = o.platform === 'gitlab'
  const no = [...(o.tests?.includes('utplsql') ? ['utPLSQL on its database'] : []), ...(gitlab && o.tests?.includes('pgtap') ? ['pgTAP on its database (use a service image that has it)'] : []), ...(gitlab && o.tests?.includes('dotnet') ? ['the .NET SDK (use an image that has it)'] : [])]
  return no.length ? `the job that runs the tests does not have ${no.join(', nor ')}: add that to the workflow, or the job fails` : undefined
}
export const workflow = (cfg: Config, o: CiOptions) => PLATFORMS[o.platform ?? 'github'].build(cfg, o)
export const fileFor = (platform: Platform = 'github') => PLATFORMS[platform].file

/** Writes the workflow file (see fileFor) in the project folder. */
export function write(cfg: Config, yaml: string, overwrite: boolean, platform: Platform = 'github'): string {
  const file = path.join(cfg.root, fileFor(platform))
  if (fs.existsSync(file) && !overwrite) throw configError(`${file} already exists`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, yaml)
  return file
}
