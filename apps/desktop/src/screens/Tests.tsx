// Tests: the unit tests of the tests folder, run on a scratch database that the scripts just built.
import { FlaskConical, Play, RotateCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ask, errorText, testKindName, type Project, type TestCase, type TestFiles, type TestKind, type TestReport } from '../api'
import { Button, Checkbox, Select } from '../ui/controls'
import { DataTable, LogConsole, type LogLine } from '../ui/data'
import { Card, EmptyState, InlineAlert, Spinner } from '../ui/display'
import { useToast } from '../ui/overlays'

const OUTCOME: Record<TestCase['outcome'], [text: string, tone: string]> = { passed: ['Passed', 'text-success'], failed: ['Failed', 'text-danger'], error: ['Could not run', 'text-danger'], skipped: ['Skipped', 'text-muted'] }
const isProblem = (t: TestCase) => t.outcome === 'failed' || t.outcome === 'error'
const keyOf = (t: TestCase) => `${t.kind}/${t.class}/${t.test}`

export function Tests({ project }: { project: Project }) {
  const toast = useToast()
  const [files, setFiles] = useState<TestFiles | null>(null)
  const [report, setReport] = useState<(TestReport & { withoutDotnet: boolean }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problemsOnly, setProblemsOnly] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [kind, setKind] = useState<TestKind | ''>('')
  const [log, setLog] = useState<LogLine[]>([])
  const listening = useRef(false)

  const load = useCallback(() => {
    api.testsFiles(project.root).then(setFiles, (e) => setError(errorText(e)))
  }, [project.root])
  useEffect(load, [load])
  useEffect(() => {
    let off: (() => void) | undefined
    void api.onLog((e) => {
      if (listening.current) setLog((l) => [...l, { t: new Date().toLocaleTimeString(undefined, { hour12: false }), level: e.level === 'warn' ? 'warn' : 'info', text: e.message }])
    }).then((f) => (off = f))
    return () => off?.()
  }, [])

  const work = async (what: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setLog([])
    listening.current = true
    try {
      await what()
    } catch (e) {
      setError(errorText(e))
    } finally {
      listening.current = false
      setBusy(false)
    }
  }
  const run = async (only?: TestCase) => {
    const programs = (files?.files ?? []).filter((f) => f.kind === 'dotnet').map((f) => f.file)
    // A .NET project is a program with this person's rights on this computer, not SQL on a scratch database.
    const withoutDotnet = only ? only.kind !== 'dotnet' : programs.length > 0 && !(await ask(`Also build and run the .NET test projects on this computer? ${programs.join(', ')}`))
    await work(async () => {
      const r = await api.testsRun(project.root, { ...(only && { class: only.class, test: only.test }), withoutDotnet })
      setReport({ ...r, withoutDotnet: withoutDotnet && programs.length > 0 && !only })
      load()
    })
  }
  const prepare = async () => {
    if (!(await ask('Prepare the server of the scratch database for tSQLt? This switches CLR on for the whole server and makes it trust the key tSQLt is signed with.'))) return
    await work(async () => {
      await api.testsPrepare(project.root)
      setReport(null)
      toast({ tone: 'success', title: 'The server is ready for tSQLt' })
    })
  }
  const example = () => work(async () => {
    const [first] = await api.testsNew(project.root, (kind || files!.kinds[0]) as TestKind)
    toast({ tone: 'success', title: `Wrote ${first}` })
    load()
  })

  if (!files) return <div className="p-4">{error ? <InlineAlert tone="danger" title="Could not read the tests">{error}</InlineAlert> : <Spinner label="Reading the tests" />}</div>
  const missing = report?.checks.filter((c) => !c.ok) ?? []
  const rows = (report?.tests ?? []).filter((t) => !problemsOnly || isProblem(t))
  const chosen = report?.tests.find((t) => keyOf(t) === selected)
  const n = files.files.length
  const bad = (report?.failed ?? 0) + (report?.errors ?? 0)

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-center gap-3">
        <h2 className="text-lg">Tests</h2>
        <p className="text-sm text-muted">{n > 0 && `${n} test file${n === 1 ? '' : 's'} in ${files.folder}`}</p>
        <span className="flex-1" />
        {n > 0 && <Button variant="primary" icon={Play} loading={busy} onClick={() => run()}>Run the tests</Button>}
      </div>
      {n > 0 && <p className="text-sm text-muted">They run on the scratch database, rebuilt from your scripts first; nothing else is changed.</p>}
      {n === 0 && (
        <EmptyState
          icon={FlaskConical}
          text={`No tests yet. LiftOff runs what is in the folder ${files.folder}: ${files.kinds.map((k) => testKindName[k]).join(', ')} tests.`}
          action={
            <div className="flex items-center gap-2">
              <Select aria-label="Kind of test" value={kind || files.kinds[0]} onChange={(e) => setKind(e.target.value as TestKind)}>
                {files.kinds.map((k) => <option key={k} value={k}>{testKindName[k]}</option>)}
              </Select>
              <Button loading={busy} onClick={example}>Write an example</Button>
            </div>
          }
        />
      )}
      {busy && <LogConsole lines={log} status="streaming" />}
      {error && <InlineAlert tone="danger" title="The tests did not run">{error}</InlineAlert>}
      {!busy && report?.blocked && (
        <InlineAlert tone="danger" title="The tests did not run" action={missing.some((c) => c.kind === 'tsqlt' && c.fix?.includes('--prepare-server')) ? <Button size="sm" onClick={prepare}>Prepare the server</Button> : undefined}>
          <ul className="flex flex-col gap-2">{missing.map((c) => <li key={c.message}><p>{c.message}</p>{c.fix && <p className="whitespace-pre-wrap text-muted">{c.fix}</p>}</li>)}</ul>
        </InlineAlert>
      )}
      {!busy && report && !report.blocked && (
        <>
          <InlineAlert tone={bad || !report.tests.length ? 'danger' : 'success'} title={!report.tests.length ? 'No test ran' : bad ? `${bad} of ${report.tests.length} tests failed` : `All ${report.tests.length} tests passed`}>
            {[report.skipped && `${report.skipped} skipped`, report.errors && `${report.errors} could not run`].filter(Boolean).join(', ')}
            {report.withoutDotnet && <p>Without the .NET projects</p>}
          </InlineAlert>
          <Checkbox checked={problemsOnly} onChange={setProblemsOnly} label="Problems only" />
          <Card className="overflow-hidden">
            <DataTable
              caption="Test results"
              rows={rows}
              rowKey={keyOf}
              selectedKey={selected ?? undefined}
              onSelect={(t) => setSelected(keyOf(t) === selected ? null : keyOf(t))}
              empty={<EmptyState icon={FlaskConical} text="No problems." />}
              columns={[
                { header: 'Result', cell: (t) => <span className={OUTCOME[t.outcome][1]}>{OUTCOME[t.outcome][0]}</span> },
                { header: 'Class', cell: (t) => t.class },
                { header: 'Test', cell: (t) => t.test },
                { header: 'Kind', cell: (t) => <span className="text-muted">{testKindName[t.kind]}</span> },
                { header: 'Took', cell: (t) => <span className="text-muted">{t.duration_ms} ms</span> },
              ]}
            />
          </Card>
          {chosen && (
            <Card className="flex flex-col gap-2 p-4 text-sm">
              <h3 className="font-medium">{chosen.class} / {chosen.test}</h3>
              {chosen.file && <p className="font-mono text-xs text-muted">{chosen.file}{chosen.line ? `:${chosen.line}` : ''}</p>}
              {chosen.message && <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs">{chosen.message}</pre>}
              <div><Button size="sm" icon={RotateCw} onClick={() => run(chosen)}>Run this test again</Button></div>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
