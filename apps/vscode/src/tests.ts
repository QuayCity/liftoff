// The Testing view: the project's unit tests (liftoff test), listed from their files and run on the
// scratch database. .NET test projects are programs, so they run only after a question.

import * as path from 'node:path'
import * as vscode from 'vscode'
import { LiftoffError } from './cli'
import type { Liftoff } from './extension'

type Kind = 'sql' | 'tsqlt' | 'pgtap' | 'utplsql' | 'dotnet'
type Listed = { folder: string; files: { file: string; kind: Kind; tests: { class: string; test: string; line: number }[] }[] }
type TestCase = { kind: Kind; class: string; test: string; outcome: 'passed' | 'failed' | 'skipped' | 'error'; message?: string; duration_ms: number; file?: string; line?: number }
export type TestReport = { checks: { kind: Kind; ok: boolean; message: string; fix?: string }[]; blocked: boolean; tests: TestCase[] }

const lineRange = (line: number) => new vscode.Range(line - 1, 0, line - 1, 0)

export class TestsView {
  readonly controller = vscode.tests.createTestController('liftoff', 'LiftOff')
  /** what each item stands for */
  private readonly what = new WeakMap<vscode.TestItem, { file: string; kind: Kind; class?: string; test?: string }>()
  /** the answer about .NET projects holds until the window closes */
  private dotnetAllowed: boolean | undefined
  private folder = 'tests'

  constructor(private readonly lo: Liftoff) {
    this.controller.refreshHandler = () => this.refresh()
    this.controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, (request, token) => this.run(request, token).then(() => undefined), true)
  }

  /** Reads the files again; nothing runs. */
  async refresh(): Promise<void> {
    if (!this.lo.project) return this.controller.items.replace([])
    let list: Listed
    try {
      list = await this.lo.run<Listed>(['test', '--list'])
    } catch (e) {
      this.lo.log.appendLine(`Could not list the tests: ${e instanceof Error ? e.message : e}`)
      return
    }
    this.folder = list.folder
    this.controller.items.replace(
      list.files.map((f) => {
        const item = this.controller.createTestItem(f.file, f.file.slice(list.folder.length + 1), this.uri(f.file))
        this.what.set(item, { file: f.file, kind: f.kind })
        // A plain SQL file is one test: itself.
        if (f.kind !== 'sql') item.children.replace(f.tests.map((t) => this.child(item, f.kind, t)))
        return item
      }),
    )
  }

  /** Whether a file is one of the tests, so saving it reads them again. */
  covers(file: string): boolean {
    return !!this.lo.projectDir && !path.relative(path.join(this.lo.projectDir, this.folder), file).startsWith('..')
  }

  private uri(file: string): vscode.Uri {
    return vscode.Uri.file(path.join(this.lo.projectDir!, file))
  }

  private child(parent: vscode.TestItem, kind: Kind, t: { class: string; test: string; file?: string; line?: number }): vscode.TestItem {
    const item = this.controller.createTestItem(`${parent.id}\n${t.class}\n${t.test}`, t.test, t.file ? this.uri(t.file) : parent.uri)
    item.description = t.class
    if (t.line) item.range = lineRange(t.line)
    this.what.set(item, { file: parent.id, kind, class: t.class, test: t.test })
    return item
  }

  /** `allowed`: the answer about .NET projects, for the tests, which cannot press the button. */
  async run(request: vscode.TestRunRequest, token?: vscode.CancellationToken, allowed?: boolean): Promise<TestReport[]> {
    const every: vscode.TestItem[] = []
    this.controller.items.forEach((i) => every.push(i))
    const excluded = new Set(request.exclude ?? [])
    const wanted = [...(request.include ?? every)].filter((i) => !excluded.has(i))
    const all = !request.include && !excluded.size
    const run = this.controller.createTestRun(request)
    const reports: TestReport[] = []
    try {
      const programs = wanted.filter((i) => this.what.get(i)?.kind === 'dotnet')
      const dotnet = programs.length > 0 && (allowed ?? (await this.mayRunDotnet(programs)))
      const chosen = dotnet ? wanted : wanted.filter((i) => !programs.includes(i))
      if (!dotnet) for (const p of programs) run.skipped(p)
      if (!chosen.length) return reports
      chosen.forEach((i) => run.started(i))
      // Everything in one go; a choice item by item, on the database the first one built.
      const jobs: (vscode.TestItem | undefined)[] = all ? [undefined] : chosen
      for (const [n, item] of jobs.entries()) {
        if (token?.isCancellationRequested) break
        const w = item && this.what.get(item)
        const args = ['test', ...(n ? ['--no-rebuild'] : []), ...(dotnet ? [] : ['--no-dotnet']), ...(w ? ['--path', w.file] : []), ...(w?.class !== undefined ? ['--class', w.class, '--test', w.test!] : [])]
        const covered = item ? [item] : chosen
        try {
          const r = await this.lo.run<TestReport>(args).catch((e: unknown) => {
            // A failed test is an answer too: its results come with the error.
            const report = e instanceof LiftoffError ? (e.result as TestReport | undefined) : undefined
            if (!report?.tests) throw e
            return report
          })
          reports.push(r)
          this.show(run, r, covered)
        } catch (e) {
          for (const i of covered) run.errored(i, new vscode.TestMessage(e instanceof Error ? e.message : String(e)))
        }
      }
      return reports
    } finally {
      run.end()
    }
  }

  private show(run: vscode.TestRun, r: TestReport, covered: vscode.TestItem[]): void {
    if (r.blocked) {
      const why = r.checks.filter((c) => !c.ok).map((c) => [c.message, c.fix].filter(Boolean).join('\n')).join('\n\n')
      for (const i of covered) run.errored(i, new vscode.TestMessage(why))
      return
    }
    const ran = new Set<vscode.TestItem>()
    for (const t of r.tests) {
      const item = this.itemFor(t, covered)
      if (!item) continue
      ran.add(item)
      if (item.parent) ran.add(item.parent)
      const message = new vscode.TestMessage(t.message ?? 'It did not pass')
      if (t.file && t.line) message.location = new vscode.Location(this.uri(t.file), lineRange(t.line))
      if (t.outcome === 'passed') run.passed(item, t.duration_ms)
      else if (t.outcome === 'skipped') run.skipped(item)
      else if (t.outcome === 'failed') run.failed(item, message, t.duration_ms)
      else run.errored(item, message, t.duration_ms)
      if (t.message) run.appendOutput(`${t.class} / ${t.test}: ${t.message.replace(/\r?\n/g, '\r\n')}\r\n`, message.location, item)
    }
    for (const i of covered) if (!ran.has(i)) run.errored(i, new vscode.TestMessage('It did not run; see the LiftOff log'))
  }

  /** The item of a result; pgTAP, utPLSQL and .NET tests are known only once they ran, and are added then. */
  private itemFor(t: TestCase, covered: vscode.TestItem[]): vscode.TestItem | undefined {
    const files: vscode.TestItem[] = []
    this.controller.items.forEach((i) => files.push(i))
    // A .NET test is in a source file of its project; one without a file belongs to whatever asked for it.
    const parent = files.find((f) => f.id === t.file) ?? files.find((f) => this.what.get(f)?.kind === 'dotnet' && t.kind === 'dotnet' && t.file?.startsWith(`${path.posix.dirname(f.id)}/`)) ?? covered[0]?.parent ?? covered.find((i) => this.what.get(i)?.kind === t.kind) ?? covered[0]
    if (!parent || t.kind === 'sql') return parent
    const known = parent.children.get(`${parent.id}\n${t.class}\n${t.test}`)
    if (known) return known
    const item = this.child(parent, t.kind, t)
    parent.children.add(item)
    return item
  }

  private async mayRunDotnet(projects: vscode.TestItem[]): Promise<boolean> {
    if (this.dotnetAllowed) return true
    const yes = 'Build and Run Them'
    const answer = await vscode.window.showWarningMessage('Run the .NET test projects too?', { modal: true, detail: `They are programs, and run with your rights on this computer: ${projects.map((p) => p.id).join(', ')}` }, yes, 'Leave Them Out')
    return (this.dotnetAllowed = answer === yes)
  }
}

export function registerTests(context: vscode.ExtensionContext, lo: Liftoff): TestsView {
  const view = new TestsView(lo)
  const again = (uri: vscode.Uri) => {
    if (view.covers(uri.fsPath)) void view.refresh()
  }
  const files = vscode.workspace.createFileSystemWatcher('**/*.{sql,pks,pkb,pck,csproj,fsproj,vbproj}', false, true, false)
  context.subscriptions.push(view.controller, files, files.onDidCreate(again), files.onDidDelete(again), vscode.workspace.onDidSaveTextDocument((d) => again(d.uri)))
  void view.refresh()
  return view
}
