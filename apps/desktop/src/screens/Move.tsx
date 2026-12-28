// F23 the wizard to move from another tool. Nothing is written before its last step, apart from the
// scratch database. The answers are kept on this computer (without passwords), so a person can stop
// and come back.
import { ArrowLeft, ArrowRight, CheckCircle2, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, errorText, inVsCode, isErrorReport, urlExample, type Engine, type FolderCheck, type MoveEnv, type MoveInput, type MoveProof, type MoveState, type OldProject, type Project, type RecognisedTool, type Role, type ToolInfo } from '../api'
import { Button, Checkbox, cx, Field, IconButton, Input, PasswordInput, RadioGroup, Select } from '../ui/controls'
import { DiffView } from '../ui/diffview'
import { Card, InlineAlert, Spinner } from '../ui/display'
import { ConfirmDestructive } from '../ui/overlays'
import { ThemeToggle } from '../ui/theme'

const STEPS = [
  ['Old project', 'Where is the old project?'],
  ['New folder', 'Where does the new project go?'],
  ['What to keep', 'What do you want to keep?'],
  ['Databases', 'Which databases?'],
  ['Preview', 'What will happen'],
  ['Check', 'Do the scripts match the databases?'],
  ['Make it', 'Make the project'],
] as const

type Draft = MoveInput & { step: number; way: 'keep' | 'start' | null; scratchFrom: string; /** the scratch database was made here, or may be erased */ erase: boolean; startEnv: string }
const EMPTY: Draft = { step: 0, tool: '', from: '', to: '', name: '', engine: null, environments: [], contexts: {}, variables: {}, table: null, changelog: null, start: null, way: null, scratchFrom: '', erase: false, startEnv: '' }
const KEY = 'liftoff:move'

function saved(): Draft {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Draft | null
    if (d && typeof d.from === 'string' && Array.isArray(d.environments)) return { ...EMPTY, ...d }
  } catch {
    /* unreadable: start at the beginning */
  }
  return EMPTY
}

/** Runs `work` when `on` has been quiet for a moment; an answer that is late is dropped. */
function useLookup<T>(on: string, work: (() => Promise<T>) | null): { value: T | null; error: string | null; busy: boolean } {
  const [r, setR] = useState<{ on: string; value: T | null; error: string | null }>({ on: '', value: null, error: null })
  const latest = useRef(work)
  latest.current = work
  const idle = work === null
  useEffect(() => {
    if (idle) return
    let current = true
    const t = setTimeout(() => {
      latest.current!().then((value) => current && setR({ on, value, error: null }), (e) => current && setR({ on, value: null, error: errorText(e) }))
    }, 250)
    return () => {
      current = false
      clearTimeout(t)
    }
  }, [on, idle])
  return idle ? { value: null, error: null, busy: false } : r.on === on ? { ...r, busy: false } : { value: null, error: null, busy: true }
}

/** What is in the folder chosen for a new project, with the tick that is needed to go on when it is used. */
export function useFolderCheck(to: string, from?: string) {
  const { value: check, error, busy } = useLookup<FolderCheck>(`${to}\n${from ?? ''}`, to.trim() ? () => api.folderCheck(to.trim(), from) : null)
  const [accept, setAccept] = useState(false)
  // The yes is for this folder only, also when a person comes back to it.
  useEffect(() => setAccept(false), [to])
  return { check, error, busy, accept, setAccept, ok: !!check && (check.state === 'ok' || (check.state === 'warn' && accept)) }
}

export function FolderAnswer({ f, onChoose, onUse }: { f: ReturnType<typeof useFolderCheck>; onChoose: () => void; onUse: (folder: string) => void }) {
  if (f.busy) return <Spinner label="Looking in the folder" />
  if (f.error) return <InlineAlert tone="danger" title="Couldn't look in this folder">{f.error}</InlineAlert>
  const c = f.check
  if (!c) return null
  if (c.state === 'ok') return <InlineAlert tone="success" title="This folder is free">{!c.exists ? 'It will be made.' : c.git ? 'It is in a git repository.' : undefined}</InlineAlert>
  return (
    <div className="flex flex-col gap-3">
      <InlineAlert tone={c.state === 'stop' ? 'danger' : 'warning'} title={c.state === 'stop' ? 'The project cannot go here' : 'This folder is already used'}>
        <ul className="list-disc space-y-1 pl-5">
          {c.findings.map((x) => <li key={x.message}>{x.message}{x.files.length > 0 && <span className="block font-mono text-xs break-all text-muted">{x.files.join(', ')}</span>}</li>)}
        </ul>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="primary" onClick={onChoose}>Choose another folder…</Button>
          {c.suggestion && <Button size="sm" onClick={() => onUse(c.suggestion!)}>{`Use ${c.suggestion}`}</Button>}
        </div>
      </InlineAlert>
      {c.state === 'warn' && <Checkbox checked={f.accept} onChange={f.setAccept} label="Put the project here anyway. Nothing that is there is replaced." />}
    </div>
  )
}

const ROLES: [Role, string][] = [['dev', 'Dev: where you make changes'], ['test', 'Test'], ['prod', 'Production']]
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? ''

export function Move({ from, onOpen, onClose }: { from?: string; onOpen: (p: Project) => void; onClose: () => void }) {
  const [d, setD] = useState<Draft>(() => (from && saved().from !== from ? { ...EMPTY, from } : saved()))
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }))
  const [tools, setTools] = useState<ToolInfo[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [made, setMade] = useState<Project | null>(null)
  const [proofs, setProofs] = useState<Record<string, MoveProof | { error: string }> | null>(null)
  const [tests, setTests] = useState<Record<string, { ok: string; objects: number } | { error: string }>>({})
  const [plan, setPlan] = useState<OldProject | null>(null)
  const [picked, setPicked] = useState(0)

  useEffect(() => { api.moveTools().then(setTools, (e) => setError(errorText(e))) }, [])
  useEffect(() => {
    try {
      if (made) localStorage.removeItem(KEY)
      else localStorage.setItem(KEY, JSON.stringify({ ...d, start: null, environments: d.environments.map((e) => ({ ...e, password: null })) }))
    } catch {
      /* not remembered; the wizard still works */
    }
  }, [d, made])
  // Each step starts at its heading, for the keyboard and for screen readers.
  const top = useRef<HTMLHeadingElement>(null)
  useEffect(() => top.current?.focus(), [d.step])

  const input: MoveInput = { tool: d.tool, from: d.from.trim(), to: d.to.trim(), name: d.name.trim(), engine: d.engine, environments: d.environments, contexts: d.way === 'keep' ? d.contexts : {}, variables: d.variables, table: d.table, changelog: d.changelog, start: d.way === 'start' ? d.start : null }
  const run = async (what: string, work: () => Promise<void>) => {
    setBusy(what)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }

  // 1: the tool, from the files.
  const seen = useLookup<RecognisedTool[]>(d.from, d.from.trim() ? () => api.moveRecognise(d.from.trim()) : null)
  const chosen = d.tool || seen.value?.[0]?.tool || ''
  const tool = tools.find((t) => t.id === chosen)
  // 2: the folder.
  const folder = useFolderCheck(d.to, d.tool === 'none' ? undefined : d.from.trim())
  // 3: what its files give.
  const asked = JSON.stringify([d.tool, d.from, d.engine, d.changelog, d.table, d.variables])
  const old = useLookup<OldProject>(asked, d.step >= 2 && d.tool ? () => api.moveRead({ ...input, contexts: {} }) : null)
  const oldPlan = old.value
  const noScripts = !oldPlan ? null : !oldPlan.keep ? `Not for ${tool?.name}: ${tool?.why}.` : !oldPlan.scripts.length ? [...oldPlan.not_carried.map((n) => `${n.what}: ${n.why}.`), ...oldPlan.notes].join(' ') || 'There are no scripts in this folder.' : null
  const way = noScripts ? 'start' : d.way ?? 'keep'
  const engine = d.engine ?? oldPlan?.engine ?? null
  // 4: databases.
  const databases = d.environments.filter((e) => e.role !== 'scratch')
  const scratch = d.environments.find((e) => e.role === 'scratch')
  const setEnv = (e: MoveEnv, p: Partial<MoveEnv>) => {
    set({ environments: d.environments.map((x) => (x === e ? { ...x, ...p } : x)), start: null })
    setTests(({ [e.name]: _, ...rest }) => rest)
    setProofs(null)
  }
  const names = d.environments.map((e) => e.name.trim())
  const badName = (e: MoveEnv) => (!e.name.trim() ? 'Name this database.' : !/^[A-Za-z0-9_-]+$/.test(e.name.trim()) ? 'Use letters, digits, - and _ only.' : names.filter((n) => n === e.name.trim()).length > 1 ? 'That name is already used.' : undefined)
  const scratchTest = scratch && tests[scratch.name]
  const scratchUsed = scratchTest && 'objects' in scratchTest && scratchTest.objects > 0
  const databasesOk = databases.length > 0 && d.environments.every((e) => !badName(e) && e.url.trim()) && !!scratch && !!scratch.url.trim() && (!scratchUsed || d.erase)

  const test = (e: MoveEnv) => run(`test ${e.name}`, async () => {
    const r = await api.moveTest({ ...input, engine }, e.name).then((x) => ({ ok: `Connected to ${x.database} as ${x.user}, version ${x.version}${x.warning ? `. ${x.warning}` : ''}`, objects: x.objects }), (x) => ({ error: errorText(x) }))
    setTests((t) => ({ ...t, [e.name]: r }))
  })
  const makeScratch = () => run('scratch', async () => {
    const next = databases.find((e) => e.name === d.scratchFrom) ?? databases[0]
    const s = await api.moveScratch({ ...input, engine }, next.name)
    set({ environments: [...databases, { ...next, name: 'scratch', url: s.url, role: 'scratch' }], erase: true })
  })
  const preview = (startEnv = d.startEnv) => run('plan', async () => {
    setPlan(null)
    setPicked(0)
    if (way === 'start') {
      const start = await api.moveStart({ ...input, engine, start: null }, startEnv)
      set({ start, startEnv })
      setPlan(await api.movePlan({ ...input, engine, start }))
    } else setPlan(await api.movePlan({ ...input, engine }))
  })
  const check = () => run('check', async () => {
    const out: Record<string, MoveProof | { error: string }> = {}
    let erase = d.erase
    for (const e of databases) {
      out[e.name] = await api.moveProve(input, e.name, erase).catch((x) => ({ error: errorText(x) }))
      // From here on it has what LiftOff built there itself.
      if (!('error' in out[e.name])) erase = true
      setProofs({ ...out })
    }
    if (erase !== d.erase) set({ erase })
  })
  const create = () => run('create', async () => setMade(await api.moveCreate(input, folder.accept)))

  const go = (step: number) => {
    setError(null)
    set({ step })
  }
  const nextOk = [!!tool && (tool.id === 'none' || !!d.from.trim()), folder.ok && !!d.name.trim(), !!oldPlan && !!engine, databasesOk, !!plan && busy === null, proofs !== null && busy === null, false][d.step]
  const onNext = () => {
    if (d.step === 0) set({ step: 1, tool: chosen, name: d.name || (chosen === 'none' ? '' : baseName(d.from)), ...(chosen !== d.tool && { way: null, engine: null, environments: [], table: null, changelog: null, contexts: {}, variables: {} }) })
    else if (d.step === 2) {
      const found = d.environments.length ? d.environments : oldPlan!.connections.map((c): MoveEnv => ({ name: c.name, url: c.url, user: c.user, password: null, role: c.role, old: c.name }))
      // Whatever an old scratch database had in it: that is asked about in the next step.
      set({ step: 3, engine, way, environments: found })
    } else if (d.step === 3) {
      go(4)
      void preview(databases.some((e) => e.name === d.startEnv) ? d.startEnv : (databases.find((e) => e.role === 'prod') ?? databases[0]).name)
    } else go(d.step + 1)
  }
  // Coming back at a later step: its lists are made again.
  useEffect(() => {
    if (d.step >= 4 && !plan && busy === null && !error) void preview()
  }, [d.step])

  const chooseTo = async () => {
    const f = await api.pickFolder()
    if (f) set({ to: f })
  }
  const script = plan?.scripts[picked]

  return (
    <main className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-6 px-6 py-8">
      <header className="flex items-center gap-3">
        <h1 className="flex-1 text-xl">Move to LiftOff</h1>
        {!made && <Button variant="ghost" onClick={() => { setD(EMPTY); setPlan(null); setProofs(null); setTests({}); setError(null) }}>Start again</Button>}
        {!made && <Button variant="ghost" onClick={onClose}>Stop for now</Button>}
        <ThemeToggle />
      </header>
      <ol aria-label="Steps" className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {STEPS.map(([short], i) => (
          <li key={short} aria-current={i === d.step ? 'step' : undefined} className={cx('flex items-center gap-1.5', i === d.step ? 'font-semibold text-accent' : 'text-muted')}>
            <span className={cx('grid size-5 place-items-center rounded-full border text-xs', i === d.step ? 'border-accent' : 'border-border-input')}>{i + 1}</span>{short}
            {i < d.step && <span className="sr-only">done</span>}
          </li>
        ))}
      </ol>
      <Card className="flex flex-col gap-5 p-6">
        <h2 ref={top} tabIndex={-1} className="text-lg outline-none">{STEPS[d.step][1]}</h2>

        {d.step === 0 && <>
          <p className="text-sm text-muted">LiftOff only reads the old project. Its files stay as they are, and so do its tables in your databases.</p>
          <Field label="Folder of the old project" help="The folder with its settings and its migrations, usually the root of the repository.">
            {(a) => <div className="flex gap-2"><Input {...a} mono value={d.from} onChange={(e) => set({ from: e.target.value, tool: d.tool === 'none' ? 'none' : '' })} spellCheck={false} /><Button onClick={async () => { const f = await api.pickFolder(); if (f) set({ from: f, tool: '' }) }}>Choose…</Button></div>}
          </Field>
          {seen.busy ? <Spinner label="Looking for a tool" /> : <>
            {seen.value?.map((r) => (
              <p key={r.tool} className="flex items-baseline gap-2 text-sm"><CheckCircle2 aria-hidden className="size-4 shrink-0 self-center text-success" /><strong className="font-semibold">{r.name}</strong><span className="min-w-0 truncate font-mono text-xs text-muted" title={r.files.join('\n')}>{r.files.join(', ')}{r.count > r.files.length ? ` and ${r.count - r.files.length} more` : ''}</span></p>
            ))}
            {seen.value?.length === 0 && <InlineAlert tone="info" title="No tool recognised">Choose it below. Without a tool, LiftOff starts from a database.</InlineAlert>}
          </>}
          <Field label="Which tool?">
            {(a) => <Select {...a} value={chosen} onChange={(e) => set({ tool: e.target.value })}><option value="" disabled>Choose the tool</option>{tools.map((t) => <option key={t.id} value={t.id}>{t.id === 'none' ? 'No tool, only a database' : t.name}</option>)}</Select>}
          </Field>
        </>}

        {d.step === 1 && <>
          <p className="text-sm text-muted">Choose a new folder, not the one of the old project. LiftOff makes it when it does not exist yet.</p>
          <Field label="Folder for the new project">
            {(a) => <div className="flex gap-2"><Input {...a} mono value={d.to} onChange={(e) => set({ to: e.target.value })} spellCheck={false} /><Button onClick={chooseTo}>Choose…</Button></div>}
          </Field>
          <FolderAnswer f={folder} onChoose={chooseTo} onUse={(to) => set({ to })} />
          <Field label="Project name">{(a) => <Input {...a} value={d.name} onChange={(e) => set({ name: e.target.value })} maxLength={80} />}</Field>
        </>}

        {d.step === 2 && <>
          {old.busy && <Spinner label="Reading the old project" />}
          {old.error && <InlineAlert tone="danger" title="Couldn't read the old project">{old.error}</InlineAlert>}
          {oldPlan && <>
            <RadioGroup legend="The scripts" name="way" value={way} onChange={(w) => set({ way: w, start: null })} options={[
              { value: 'keep', label: `Keep the scripts${noScripts ? '' : ` (${oldPlan.scripts.length})`}`, disabled: !!noScripts, help: noScripts ?? 'Copies of the old scripts, with LiftOff\'s names. A new database is built the way the old tool did it, and databases that are behind can catch up.' },
              { value: 'start', label: 'A new start', help: 'One script with everything a database has now. Good for long histories. The old scripts stay in the old project.' },
            ]} />
            {oldPlan.changelogs.length > 1 && (
              <Field label="Changelog" help="No changelog includes the others. Choose the one you run.">
                {(a) => <Select {...a} value={d.changelog ?? ''} onChange={(e) => set({ changelog: e.target.value || null })}><option value="">All of them, in order of their names</option>{oldPlan.changelogs.map((c) => <option key={c}>{c}</option>)}</Select>}
              </Field>
            )}
            {way === 'keep' && oldPlan.variables.length > 0 && (
              <fieldset className="flex flex-col gap-3"><legend className="mb-1 text-sm font-medium">Variables in the scripts</legend>
                {oldPlan.variables.map((v) => <Field key={v} label={`$${v}$`} help="Leave empty when this is not a variable.">{(a) => <Input {...a} value={d.variables[v] ?? ''} onChange={(e) => { const { [v]: _, ...rest } = d.variables; set({ variables: e.target.value ? { ...rest, [v]: e.target.value } : rest }) }} />}</Field>)}
              </fieldset>
            )}
          </>}
          <div className="grid grid-cols-2 gap-4">
            <Field label="Database engine">
              {(a) => <Select {...a} value={engine ?? ''} onChange={(e) => set({ engine: e.target.value as Engine })}><option value="" disabled>Choose the engine</option><option value="postgresql">PostgreSQL</option><option value="sqlserver">SQL Server</option><option value="mysql">MySQL</option><option value="oracle">Oracle</option><option value="sqlite">SQLite</option></Select>}
            </Field>
            {d.tool !== 'none' && <Field label="The old tool's own table" help="Only when it has another name than usual.">{(a) => <Input {...a} mono value={d.table ?? ''} placeholder={oldPlan?.table} onChange={(e) => set({ table: e.target.value || null })} spellCheck={false} />}</Field>}
          </div>
        </>}

        {d.step === 3 && <>
          <p className="text-sm text-muted">The databases the old tool deployed to. LiftOff looks at them, and changes nothing before the last step.</p>
          {databases.map((e, i) => {
            const t = tests[e.name]
            const kept = oldPlan?.connections.find((c) => c.name === e.old)?.has_password
            return (
              <fieldset key={i} aria-label={`Database ${e.name || i + 1}`} className="flex flex-col gap-3 rounded-md border border-border p-4">
                <div className="flex items-end gap-3">
                  <div className="flex-1"><Field label="Name" error={e.name ? badName(e) : undefined}>{(a) => <Input {...a} value={e.name} onChange={(x) => setEnv(e, { name: x.target.value })} />}</Field></div>
                  <div className="flex-1"><Field label="Role">{(a) => <Select {...a} value={e.role} onChange={(x) => setEnv(e, { role: x.target.value as Role })}>{ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>}</Field></div>
                  <IconButton label={`Remove ${e.name || 'this database'}`} icon={Trash2} onClick={() => set({ environments: d.environments.filter((x) => x !== e) })} />
                </div>
                <Field label="Connection URL">{(a) => <Input {...a} mono value={e.url} placeholder={urlExample(engine ?? 'postgresql')} onChange={(x) => setEnv(e, { url: x.target.value })} spellCheck={false} />}</Field>
                {engine !== 'sqlite' && <div className="grid grid-cols-2 gap-3">
                  <Field label="User">{(a) => <Input {...a} value={e.user ?? ''} onChange={(x) => setEnv(e, { user: x.target.value || null })} autoComplete="off" />}</Field>
                  <Field label="Password" help={kept ? 'Empty: the one in the old settings.' : undefined}>{(a) => <PasswordInput {...a} value={e.password ?? ''} onChange={(x) => setEnv(e, { password: x.target.value || null })} autoComplete="off" />}</Field>
                </div>}
                {way === 'keep' && (oldPlan?.contexts.length ?? 0) > 0 && (
                  <fieldset className="flex flex-wrap items-center gap-4 text-sm"><legend className="mb-1 font-medium">Contexts used here (none: every changeset ran)</legend>
                    {oldPlan!.contexts.map((c) => { const on = d.contexts[e.name] ?? []; return <Checkbox key={c} checked={on.includes(c)} label={c} onChange={(v) => set({ contexts: { ...d.contexts, [e.name]: v ? [...on, c] : on.filter((x) => x !== c) } })} /> })}
                  </fieldset>
                )}
                <div className="flex items-center gap-3"><Button size="sm" loading={busy === `test ${e.name}`} disabled={!e.url.trim() || !!badName(e)} onClick={() => test(e)}>Test</Button>
                  <span role="status" className="text-sm">{t && ('error' in t ? <span className="text-danger">{t.error}</span> : <span className="text-success">{t.ok}</span>)}</span></div>
              </fieldset>
            )
          })}
          <Button icon={Plus} className="self-start" onClick={() => set({ environments: [...databases, { name: '', url: '', user: null, password: null, role: 'test', old: null }, ...(scratch ? [scratch] : [])] })}>Add a database</Button>

          <section aria-labelledby="scratch-h" className="flex flex-col gap-3 rounded-md border border-border p-4">
            <h3 id="scratch-h" className="font-semibold">Scratch database</h3>
            <p className="text-sm text-muted">An empty database where LiftOff builds the scripts, to compare the result with yours. Everything in it gets erased, so never choose one you need.</p>
            {!scratch ? <>
              <div className="flex items-end gap-3">
                <div className="flex-1"><Field label="A new one, on the server of">{(a) => <Select {...a} value={d.scratchFrom || databases[0]?.name || ''} onChange={(e) => set({ scratchFrom: e.target.value })}>{databases.map((e, i) => <option key={i} value={e.name}>{e.name || `Database ${i + 1}`}</option>)}</Select>}</Field></div>
                <Button variant="primary" loading={busy === 'scratch'} disabled={!databases.some((e) => e.url.trim() && !badName(e))} onClick={makeScratch}>Create it</Button>
              </div>
              <Button size="sm" variant="ghost" className="self-start" onClick={() => set({ environments: [...databases, { name: 'scratch', url: '', user: null, password: null, role: 'scratch', old: null }], erase: false })}>Use one that exists</Button>
            </> : <>
              <Field label="Scratch connection URL">{(a) => <Input {...a} mono value={scratch.url} placeholder={urlExample(engine ?? 'postgresql')} onChange={(x) => { setEnv(scratch, { url: x.target.value }); set({ erase: false }) }} spellCheck={false} />}</Field>
              {engine !== 'sqlite' && <div className="grid grid-cols-2 gap-3">
                <Field label="Scratch user">{(a) => <Input {...a} value={scratch.user ?? ''} onChange={(x) => setEnv(scratch, { user: x.target.value || null })} autoComplete="off" />}</Field>
                <Field label="Scratch password" help={scratch.old ? 'Empty: the one in the old settings.' : undefined}>{(a) => <PasswordInput {...a} value={scratch.password ?? ''} onChange={(x) => setEnv(scratch, { password: x.target.value || null })} autoComplete="off" />}</Field>
              </div>}
              <div className="flex items-center gap-3">
                <Button size="sm" loading={busy === 'test scratch'} disabled={!scratch.url.trim()} onClick={() => test(scratch)}>Test scratch</Button>
                <Button size="sm" variant="ghost" onClick={() => set({ environments: databases, erase: false })}>Choose another way</Button>
                <span role="status" className="text-sm">{scratchTest && ('error' in scratchTest ? <span className="text-danger">{scratchTest.error}</span> : <span className="text-success">{scratchTest.ok}</span>)}</span>
              </div>
              {(scratchUsed || (scratch.old && !d.erase)) && <InlineAlert tone="warning" title={scratchUsed ? `This database is not empty: it has ${scratchTest.objects} object${scratchTest.objects === 1 ? '' : 's'}` : 'This database gets erased'}><Checkbox checked={d.erase} onChange={(erase) => set({ erase })} label="Everything in it may be erased" /></InlineAlert>}
            </>}
          </section>
        </>}

        {d.step === 4 && <>
          <p className="text-sm text-muted">Nothing is written yet. {way === 'keep' ? 'Left is the old script, right the new one.' : 'This script has what the database has now. New work starts after it.'}</p>
          {way === 'start' && <Field label="Take it from">{(a) => <Select {...a} value={d.startEnv} disabled={busy !== null} onChange={(e) => void preview(e.target.value)}>{databases.map((e) => <option key={e.name}>{e.name}</option>)}</Select>}</Field>}
          {busy === 'plan' && <Spinner label={way === 'start' ? 'Reading the database' : 'Making the list'} />}
          {plan && <>
            {plan.not_carried.length > 0 && <InlineAlert tone="warning" title={`${plan.not_carried.length} thing${plan.not_carried.length === 1 ? ' does' : 's do'} not carry over as ${plan.not_carried.length === 1 ? 'it is' : 'they are'}`}><ul className="list-disc space-y-1 pl-5">{plan.not_carried.map((n) => <li key={n.what + n.why}><span className="font-mono text-xs">{n.what}</span>: {n.why}</li>)}</ul></InlineAlert>}
            {plan.notes.map((n) => <InlineAlert key={n} tone="info" title="Note">{n}</InlineAlert>)}
            <div className="grid min-h-0 grid-cols-[18rem_1fr] gap-4">
              <ul aria-label="Scripts" className="max-h-[28rem] overflow-auto rounded-md border border-border">
                {plan.scripts.map((s, i) => <li key={s.name}><button aria-pressed={i === picked} onClick={() => setPicked(i)} className={cx('block w-full px-3 py-1.5 text-left font-mono text-xs wrap-anywhere hover:bg-surface-sunken', i === picked && 'bg-accent-subtle')}>{s.name}<span className="block break-words text-muted">{s.undo === undefined ? s.from : `${s.from}, with an undo script`}</span></button></li>)}
              </ul>
              {script && <div tabIndex={0} role="region" aria-label={`Script ${script.name}`} className="max-h-[28rem] overflow-auto"><DiffView before={script.before} after={script.undo === undefined ? script.sql : `${script.sql}\n-- the undo script, U${script.name.slice(1)}\n${script.undo}`} beforeLabel={script.from} afterLabel={script.name} /></div>}
            </div>
          </>}
        </>}

        {d.step === 5 && <>
          <p className="text-sm text-muted">LiftOff builds the scripts on the scratch database, up to what ran on each database, and compares the two. Your databases are only read.</p>
          <Button variant="primary" className="self-start" loading={busy === 'check'} onClick={check}>{proofs ? 'Check again' : 'Check the databases'}</Button>
          <div aria-live="polite" className="flex flex-col gap-3">{proofs && databases.filter((e) => e.name in proofs).map((e) => <ProofView key={e.name} name={e.name} proof={proofs[e.name]} />)}</div>
          {proofs && busy === null && Object.values(proofs).some((p) => 'error' in p || p.differences.length > 0) && <p className="text-sm text-muted">You can go on. A database that differs is only recorded when you say so, and one that could not be reached can be done later.</p>}
        </>}

        {d.step === 6 && !made && <>
          <dl className="grid grid-cols-[10rem_1fr] gap-y-1 text-sm">
            <dt className="text-muted">New folder</dt><dd className="font-mono break-all">{d.to}</dd>
            <dt className="text-muted">Scripts</dt><dd>{plan?.scripts.length ?? 0}</dd>
            <dt className="text-muted">Databases</dt><dd>{databases.map((e) => e.name).join(', ')}</dd>
          </dl>
          {!folder.ok && !folder.busy && <FolderAnswer f={folder} onChoose={() => go(1)} onUse={(to) => set({ to })} />}
          <p className="text-sm text-muted">This writes the project in the new folder. After that you record each database, one at a time.</p>
          <Button variant="primary" className="self-start" disabled={!folder.ok || !plan} loading={busy === 'create'} onClick={create}>Create the project</Button>
        </>}
        {made && <>
          <InlineAlert tone="success" title="The project is made">{made.root}</InlineAlert>
          <MoveDatabases project={made} onDone={setMade} />
          <section aria-labelledby="now-h" className="text-sm"><h3 id="now-h" className="mb-1 font-semibold">What is left for you</h3>
            <ul className="list-disc space-y-1 pl-5">
              {d.tool !== 'none' && <li>Stop {tool?.name}: its step in the pipeline, and the code in your application that runs migrations when it starts. Two tools must not change the same database.</li>}
              {inVsCode && <li>Open the new folder in VS Code (File, Open Folder), for the sidebar.</li>}
              <li>Put the new folder in git.</li>
              <li>Make a pipeline for it, in Pipelines.</li>
              {d.tool !== 'none' && <li>Keep the old project until you have deployed with LiftOff. Its tables in the databases may stay.</li>}
            </ul>
          </section>
          <Button variant="primary" className="self-start" onClick={() => onOpen(made)}>Open the project</Button>
        </>}

        {error && <InlineAlert tone="danger" title="That didn't work">{error}</InlineAlert>}
      </Card>
      {!made && (
        <footer className="flex justify-between">
          <Button icon={ArrowLeft} disabled={d.step === 0 || busy !== null} onClick={() => go(d.step - 1)}>Back</Button>
          {d.step < 6 && <Button variant="primary" disabled={!nextOk || busy !== null} onClick={onNext}>Next<ArrowRight aria-hidden className="size-4" /></Button>}
        </footer>
      )}
    </main>
  )
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`
const HOW = { added: 'missing', removed: 'extra', changed: 'different' }

function Names({ label, list }: { label: string; list: string[] }) {
  if (!list.length) return null
  return <details className="text-sm"><summary className="cursor-pointer">{label}: {list.length}</summary><ul className="mt-1 pl-5 font-mono text-xs break-all">{list.map((s) => <li key={s}>{s}</li>)}</ul></details>
}

function ProofView({ name, proof: p }: { name: string; proof: MoveProof | { error: string } }) {
  return (
    <section aria-label={name} className="flex flex-col gap-2 rounded-md border border-border p-4">
      <h3 className="font-semibold">{name}</h3>
      {'error' in p ? <InlineAlert tone="danger" title="Couldn't check this database">{p.error}</InlineAlert> : <>
        {p.differences.length === 0 ? <InlineAlert tone="success" title="The same">This database is what its scripts build.</InlineAlert> : (
          <InlineAlert tone="warning" title={count(p.differences.length, 'difference')}>
            <p>Something the old tool did that the scripts do not, or a change made by hand.</p>
            <ul className="mt-1 font-mono text-xs">{p.differences.map((x) => <li key={x.id}>{HOW[x.kind]}: {x.id}</li>)}</ul>
          </InlineAlert>
        )}
        <Names label="Will be recorded as run" list={p.recorded} />
        <Names label="Will run at the next migrate" list={p.waiting} />
        <Names label="Was skipped there, and stays that way unless you ask for it" list={p.skipped} />
        <Names label="Ran there, and has no script in the old folder" list={p.unknown} />
        <Names label="Changed after it ran" list={p.edited} />
      </>}
    </section>
  )
}

/** The databases of a moved project, each with the button that records what ran there. Also in Environments, for later. */
export function MoveDatabases({ project, onDone }: { project: Project; onDone: (p: Project) => void }) {
  const [list, setList] = useState<MoveState[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [differs, setDiffers] = useState<Record<string, { id: string; kind: string }[]>>({})
  const [prod, setProd] = useState<{ name: string; accept: boolean } | null>(null)
  const load = () => api.moveState(project.root).then(setList, (e) => setError(errorText(e)))
  useEffect(() => void load(), [project.root])
  const record = async (name: string, accept: boolean) => {
    setBusy(name)
    setError(null)
    try {
      await api.moveRecord(project.root, name, accept)
      setDiffers(({ [name]: _, ...rest }) => rest)
      await load()
    } catch (e) {
      if (isErrorReport(e) && e.code === 'LIFTOFF_BASELINE_DIFFERS') setDiffers((x) => ({ ...x, [name]: e.differences ?? [] }))
      else setError(`${name}: ${errorText(e)}`)
    } finally {
      setBusy(null)
      setProd(null)
    }
  }
  const ask = (e: MoveState, accept: boolean) => (e.role === 'prod' ? setProd({ name: e.name, accept }) : void record(e.name, accept))
  const all = !!list?.length && list.every((e) => e.recorded)
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">Record what already ran on each database, so that it does not run again. LiftOff checks the database once more, and writes only its own history table.</p>
      {!list && !error && <Spinner label="Looking at the databases" />}
      <ul className="flex flex-col gap-2">
        {list?.map((e) => (
          <li key={e.name} className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm">
            <div className="flex items-center gap-3"><span className="flex-1 font-medium">{e.name}</span>
              {e.recorded ? <span className="flex items-center gap-1 text-success"><CheckCircle2 aria-hidden className="size-4" />Recorded</span>
                : <Button size="sm" loading={busy === e.name} disabled={busy !== null && busy !== e.name} onClick={() => ask(e, false)}>{`Record ${e.name}`}</Button>}
            </div>
            {e.error && <p className="text-danger">{e.error}</p>}
            {differs[e.name] && (
              <InlineAlert tone="warning" title={`${e.name} differs from its scripts, so nothing was recorded`} action={<Button size="sm" onClick={() => ask(e, true)}>{`Record ${e.name} anyway`}</Button>}>
                <ul className="font-mono text-xs">{differs[e.name].map((x) => <li key={x.id}>{HOW[x.kind as keyof typeof HOW]}: {x.id}</li>)}</ul>
                <p className="mt-1">Recorded anyway, these show up as drift.</p>
              </InlineAlert>
            )}
          </li>
        ))}
      </ul>
      {error && <InlineAlert tone="danger" title="That didn't work">{error}</InlineAlert>}
      {all && project.moving && <InlineAlert tone="success" title="Every database is recorded" action={<Button size="sm" onClick={() => void api.moveFinish(project.root).then(onDone, (e) => setError(errorText(e)))}>Finish the move</Button>}>LiftOff no longer needs to know about {project.moving.name}. Finishing removes liftoff.move.json.</InlineAlert>}
      <ConfirmDestructive open={!!prod} onOpenChange={(o) => !o && setProd(null)} title="Record on production" envName={prod?.name ?? ''} running={busy !== null} action="Record"
        consequences={['Writes what already ran to LiftOff\'s own history table', 'Runs none of the scripts, and changes none of your tables', ...(prod?.accept ? ['Accepts the differences: they show up as drift'] : [])]}
        onConfirm={() => prod && void record(prod.name, prod.accept)} />
    </div>
  )
}
