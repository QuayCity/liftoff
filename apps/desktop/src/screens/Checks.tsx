// S13 checks for one environment: drift, what the pending scripts change, the dry-run script, the rules.
import { FileSearch, GitCompareArrows, ListChecks, ShieldAlert, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, errorText, type Change, type CheckReport, type LintReport, type Project, type UndoReport } from '../api'
import { Button, cx } from '../ui/controls'
import { LogConsole, type LogLine } from '../ui/data'
import { Badge, CodeBlock, InlineAlert } from '../ui/display'
import { DiffView } from '../ui/diffview'
import { useToast } from '../ui/overlays'
import { NotCompared } from './Changes'

type Which = 'drift' | 'changes' | 'dryRun' | 'rules' | 'undo'

export function Checks({ project, env, onDrift }: {
  project: Project; env: string; onDrift: (env: string, drifted: boolean) => void
}) {
  const toast = useToast()
  const [running, setRunning] = useState<Which | null>(null)
  const [report, setReport] = useState<{ which: Which; r: CheckReport } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState<LogLine[]>([])
  const listening = useRef(false)

  useEffect(() => {
    let off: (() => void) | undefined
    api.onLog((e) => {
      if (listening.current) setLog((l) => [...l, { t: new Date().toLocaleTimeString(undefined, { hour12: false }), level: e.level === 'warn' ? 'warn' : 'info', text: e.message }])
    }).then((f) => (off = f))
    return () => off?.()
  }, [])

  const run = async (which: Which) => {
    setRunning(which)
    setError(null)
    setLog([])
    listening.current = true
    try {
      const r = await api.check(project.root, env, { drift: which === 'drift', changes: which === 'changes', dryRun: which === 'dryRun', rules: which === 'rules', undo: which === 'undo' })
      setReport({ which, r })
      if (r.drift) onDrift(env, r.drift.length > 0)
    } catch (e) {
      setError(errorText(e))
    } finally {
      listening.current = false
      setRunning(null)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button icon={ShieldAlert} loading={running === 'drift'} disabled={!!running} onClick={() => run('drift')}>Check for drift</Button>
        <Button icon={GitCompareArrows} loading={running === 'changes'} disabled={!!running} onClick={() => run('changes')}>Preview pending changes</Button>
        <Button icon={FileSearch} loading={running === 'dryRun'} disabled={!!running} onClick={() => run('dryRun')}>Dry-run script</Button>
        <Button icon={ListChecks} loading={running === 'rules'} disabled={!!running} onClick={() => run('rules')}>Check the rules</Button>
        <Button icon={Undo2} loading={running === 'undo'} disabled={!!running} onClick={() => run('undo')}>Test the undo scripts</Button>
      </div>
      <p className="text-xs font-normal text-muted">
        Drift, previews and the undo test rebuild the scratch database from your scripts; nothing is changed on {env}. The rules read the pending scripts ([rules] in liftoff.toml).
      </p>
      {running && <LogConsole lines={log} status="streaming" />}
      {error && <InlineAlert tone="danger" title="Check failed">{error}</InlineAlert>}
      {!running && report && report.r.not_compared.length > 0 && <NotCompared items={report.r.not_compared} />}
      {!running && report?.which === 'drift' && report.r.drift && (
        <ChangeReport
          changes={report.r.drift}
          none={<InlineAlert tone="success" title="No drift">{env} matches what its applied scripts build{report.r.applied_up_to ? ` (up to ${report.r.applied_up_to})` : ''}.</InlineAlert>}
          some={<InlineAlert tone="warning" title={`${report.r.drift.length} object${report.r.drift.length === 1 ? '' : 's'} changed outside the scripts`}>Someone changed {env} by hand. Turn the change into a script, or undo it, before deploying.</InlineAlert>}
          beforeLabel="From the applied scripts" afterLabel={`In ${env}`}
        />
      )}
      {!running && report?.which === 'drift' && !!report.r.drift?.length && <DriftFix project={project} env={env} changes={report.r.drift} onError={setError} onKept={() => run('drift')} />}
      {!running && report?.which === 'undo' && report.r.undo && <UndoResults report={report.r.undo} />}
      {!running && report?.which === 'changes' && report.r.changes && (
        <ChangeReport
          changes={report.r.changes}
          none={<InlineAlert tone="success" title="Nothing pending">The pending scripts change nothing on {env}.</InlineAlert>}
          some={<InlineAlert tone="info" title={`The pending scripts change ${report.r.changes.length} object${report.r.changes.length === 1 ? '' : 's'}`}>Review each one before you run them.</InlineAlert>}
          beforeLabel={`${env} now`} afterLabel="After the pending scripts"
        />
      )}
      {!running && report?.which === 'rules' && report.r.rules && <RuleFindings env={env} report={report.r.rules} />}
      {!running && report?.which === 'dryRun' && report.r.dry_run_sql && <CodeBlock label={`Dry-run script for ${env}`} code={report.r.dry_run_sql} />}
      {!running && report && (
        <div>
          <Button size="sm" onClick={async () => {
            try {
              const file = await api.saveReport(project.root, report.r)
              if (file) toast({ tone: 'success', title: `Report saved to ${file}` })
            } catch (e) {
              setError(errorText(e))
            }
          }}>Save report…</Button>
        </div>
      )}
    </div>
  )
}

/** The two ways out of drift. */
function DriftFix({ project, env, changes, onError, onKept }: { project: Project; env: string; changes: Change[]; onError: (e: string | null) => void; onKept: () => void }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [kept, setKept] = useState(false)
  const act = (f: () => Promise<void>) => async () => {
    setBusy(true)
    onError(null)
    try {
      await f()
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy || kept} onClick={act(async () => {
        const { file, recorded } = await api.driftKeep(project.root, env, changes)
        setKept(true) // a second click would write the same migration again
        toast({ tone: 'success', title: `Wrote ${file.split(/[\\/]/).pop()}` })
        if (recorded) onKept()
        else toast({ tone: 'info', title: `Not recorded on ${env} yet: older scripts are pending there. Run those first, then mark this one as applied.` })
      })}>Keep it: write a migration</Button>
      <Button size="sm" disabled={busy} onClick={act(async () => {
        const r = await api.driftRevert(project.root, env, changes)
        const file = await api.saveScript(r.file_name, r.sql)
        if (file) toast({ tone: 'success', title: `Script saved to ${file}` })
      })}>Revert it: save a script…</Button>
      <span className="text-xs text-muted">Nothing changes on {env} now. The revert script drops what was added by hand, so read it before you run it.</span>
    </div>
  )
}

function UndoResults({ report }: { report: UndoReport }) {
  const bad = report.tested.filter((t) => t.problem).length
  const n = report.tested.length
  return (
    <div className="flex flex-col gap-3">
      {bad
        ? <InlineAlert tone="danger" title={`${bad} of ${n} undo script${n === 1 ? '' : 's'} do not work`}>Each script was run on the scratch database, undone, and run again.</InlineAlert>
        : n
          ? <InlineAlert tone="success" title={`${n} undo script${n === 1 ? ' works' : 's work'}`}>Each script was run on the scratch database, undone, and run again.</InlineAlert>
          : <InlineAlert tone="info" title="No undo scripts">A U script with the same version undoes a versioned script.</InlineAlert>}
      {n > 0 && (
        <table aria-label="Undo scripts" className="w-full text-sm">
          <thead className="text-left text-xs text-muted">
            <tr><th className="py-1 pr-3 font-normal">Undo script</th><th className="py-1 font-normal">Result</th></tr>
          </thead>
          <tbody>
            {report.tested.map((t) => (
              <tr key={t.script} className="border-t border-border align-top">
                <td className="py-1.5 pr-3 font-mono text-xs">{t.undo}</td>
                <td className={cx('py-1.5', t.problem && 'text-danger')}>{t.problem ?? 'Works'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {report.without_undo.length > 0 && <p className="text-xs text-muted">Without an undo script: {report.without_undo.join(', ')}</p>}
      {report.not_tested.length > 0 && <p className="text-xs text-muted">Not tested, since an earlier script failed: {report.not_tested.join(', ')}</p>}
    </div>
  )
}

/** The rules on the pending scripts: a summary, then one row per finding. */
/** The findings of the rules: on what is pending for `env`, or (without) on every script. */
export function RuleFindings({ env, report }: { env?: string; report: LintReport }) {
  const n = report.scripts.length
  const of = `${n}${env ? ' pending' : ''} script${n === 1 ? '' : 's'}`
  const summary = report.errors
    ? <InlineAlert tone="danger" title={`${report.errors} rule error${report.errors === 1 ? '' : 's'}`}>Fix them, or allow them with a reason in the script (-- liftoff:allow rule: why). {env ? `Deploying to ${env} from a pipeline stops here.` : 'The pull-request check and deploys stop here.'}</InlineAlert>
    : report.warnings
      ? <InlineAlert tone="warning" title={`${report.warnings} warning${report.warnings === 1 ? '' : 's'} in ${of}`}>Worth a look before deploying.</InlineAlert>
      : <InlineAlert tone="success" title={n ? `The rules pass on ${of}` : env ? 'Nothing pending' : 'No scripts yet'}>{report.findings.length ? 'Only notes and allowed findings below.' : env ? `Nothing to report for ${env}.` : 'Nothing to report.'}</InlineAlert>
  if (!report.findings.length) return summary
  const tone = { error: 'text-danger font-semibold', warn: 'text-warning font-semibold', info: 'text-muted' }
  return (
    <div className="flex flex-col gap-3">
      {summary}
      <table aria-label="Rule findings" className="w-full text-sm">
        <thead className="text-left text-xs text-muted">
          <tr><th className="py-1 pr-3 font-normal">Script</th><th className="py-1 pr-3 font-normal">Severity</th><th className="py-1 pr-3 font-normal">Rule</th><th className="py-1 font-normal">Finding</th></tr>
        </thead>
        <tbody>
          {report.findings.map((f, i) => (
            <tr key={i} className="border-t border-border align-top">
              <td className="py-1.5 pr-3 font-mono text-xs">{f.script}:{f.line}</td>
              <td className={cx('py-1.5 pr-3', f.allowed !== undefined ? 'text-muted' : tone[f.severity])}>{f.allowed !== undefined ? 'allowed' : f.severity}</td>
              <td className="py-1.5 pr-3 font-mono text-xs">{f.rule}</td>
              <td className="py-1.5">{f.message}{f.allowed ? <span className="text-muted"> ({f.allowed})</span> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ChangeReport({ changes, none, some, beforeLabel, afterLabel }: {
  changes: Change[]; none: ReactNode; some: ReactNode; beforeLabel: string; afterLabel: string
}) {
  const [active, setActive] = useState(changes[0]?.id)
  if (changes.length === 0) return <>{none}</>
  const current = changes.find((c) => c.id === active) ?? changes[0]
  return (
    <div className="flex flex-col gap-3">
      {some}
      <div className="grid grid-cols-[minmax(220px,1fr)_3fr] gap-4">
        <ul aria-label="Changed objects" className="flex flex-col gap-0.5">
          {changes.map((c) => (
            <li key={c.id}>
              <button onClick={() => setActive(c.id)} aria-current={c.id === current.id}
                className={cx('flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-surface-sunken', c.id === current.id && 'bg-accent-subtle hover:bg-accent-subtle')}>
                <span className="truncate font-mono">{c.name}</span>
                <span className="flex-1" />
                <Badge>{c.kind}</Badge>
              </button>
            </li>
          ))}
        </ul>
        <DiffView before={current.before} after={current.after} beforeLabel={beforeLabel} afterLabel={afterLabel} />
      </div>
    </div>
  )
}
