// S01 start page + S02 new project dialog.
import { ArrowLeft, FlaskConical, FolderOpen, FolderPlus, History, LayoutDashboard, Route } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type Engine, errorText, isErrorReport, type Project, type Recent } from '../api'
import { Button, Field, Input, RadioGroup, Select } from '../ui/controls'
import { Card, EmptyState, InlineAlert, Spinner } from '../ui/display'
import logo from '../assets/logo.svg'
import { Dialog } from '../ui/overlays'
import { ThemeToggle } from '../ui/theme'
import { AppSettingsButton, UpdateButton } from '../ui/update'
import { AboutButton } from '../ui/about'
import { FolderAnswer, useFolderCheck } from './Move'
import { Overview } from './Overview'

export function Home({ onOpen, onMove }: { onOpen: (p: Project) => void; onMove: (from?: string) => void }) {
  const [recent, setRecent] = useState<Recent[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  // A folder with the project of another migration tool: offer to move it.
  const [other, setOther] = useState<{ folder: string; message: string } | null>(null)
  // Every recent project's environments side by side; connects to all their databases, so on request.
  const [all, setAll] = useState(false)

  useEffect(() => { api.recentProjects().then(setRecent, (e) => { setRecent([]); setError(errorText(e)) }) }, [])

  const open = async (path: string) => {
    setOpening(path)
    setError(null)
    setOther(null)
    try {
      onOpen(await api.projectOpen(path))
    } catch (e) {
      if (isErrorReport(e) && e.code === 'LIFTOFF_OTHER_TOOL') setOther({ folder: path, message: e.message })
      else setError(errorText(e))
    } finally {
      setOpening(null)
    }
  }
  const trySample = async () => {
    const folder = await api.pickFolder()
    if (!folder) return
    setOpening('sample')
    setError(null)
    try {
      onOpen(await api.sampleCreate(folder))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setOpening(null)
    }
  }
  const pick = async () => {
    const path = await api.pickFolder()
    if (path) await open(path)
  }
  const forget = async (path: string) => {
    await api.recentForget(path)
    setRecent((r) => r?.filter((x) => x.path !== path) ?? null)
  }

  const existing = recent?.filter((r) => r.exists) ?? []
  if (all) {
    return (
      <main className="flex min-h-full flex-col gap-2 py-4">
        <div className="flex items-center gap-3 px-4">
          <Button icon={ArrowLeft} variant="ghost" onClick={() => setAll(false)}>Back</Button>
          <h1 className="text-xl">All projects</h1>
          <span className="flex-1" /><ThemeToggle />
        </div>
        {error && <div className="px-4"><InlineAlert tone="danger" title="Couldn't open the project">{error}</InlineAlert></div>}
        <Overview projects={existing.map((r) => ({ name: r.name, path: r.path }))} onOpen={open} />
      </main>
    )
  }

  return (
    <main className="mx-auto flex min-h-full w-full max-w-3xl flex-col gap-8 px-6 py-16">
      <header className="flex items-center gap-5">
        <img src={logo} alt="" className="size-20" />
        <div>
          <h1 className="text-display">LiftOff</h1>
          <p className="mt-1 text-muted">Turn database changes into reviewed migration scripts, then run them everywhere.</p>
        </div>
        <div className="ml-auto flex items-center gap-2 self-start"><UpdateButton /><AboutButton /><ThemeToggle /><AppSettingsButton /></div>
      </header>

      <div className="grid grid-cols-2 gap-4">
        <Card className="flex flex-col items-start gap-3 p-5">
          <FolderPlus aria-hidden className="size-6 text-accent" />
          <div>
            <h2 className="text-lg">Start a project</h2>
            <p className="text-sm text-muted">Create the project file and folders in a new or existing repository.</p>
          </div>
          <Button variant="primary" onClick={() => setCreating(true)}>New project…</Button>
        </Card>
        <Card className="flex flex-col items-start gap-3 p-5">
          <FolderOpen aria-hidden className="size-6 text-accent" />
          <div>
            <h2 className="text-lg">Open a project</h2>
            <p className="text-sm text-muted">Pick a folder that already has a liftoff.toml.</p>
          </div>
          <Button onClick={pick} loading={opening !== null && opening !== 'sample' && !recent?.some((r) => r.path === opening)}>Open folder…</Button>
        </Card>
        <Card className="flex flex-col items-start gap-3 p-5">
          <Route aria-hidden className="size-6 text-accent" />
          <div>
            <h2 className="text-lg">Move from another tool</h2>
            <p className="text-sm text-muted">Take over a project, step by step. You see what will happen before anything is written.</p>
          </div>
          <Button onClick={() => onMove()}>Move to LiftOff…</Button>
        </Card>
        <Card className="flex flex-col items-start gap-3 p-5">
          <FlaskConical aria-hidden className="size-6 text-accent" />
          <div>
            <h2 className="text-lg">Try the sample</h2>
            <p className="text-sm text-muted">A small shop database in five scripts, to look around before using your own.</p>
          </div>
          <Button onClick={trySample} loading={opening === 'sample'}>Create sample…</Button>
        </Card>
      </div>

      {error && <InlineAlert tone="danger" title="Couldn't open the project">{error}</InlineAlert>}
      {other && (
        <InlineAlert tone="info" title={other.message.split('. ')[0]} action={<Button size="sm" variant="primary" onClick={() => onMove(other.folder)}>Move it…</Button>}>
          {other.message.split('. ').slice(1).join('. ')} The old project stays as it is.
        </InlineAlert>
      )}

      <section aria-labelledby="recent-h" className="flex flex-col gap-2">
        <div className="flex items-center">
          <h2 id="recent-h" className="flex-1 text-xs font-semibold tracking-wide text-muted uppercase">Recent</h2>
          {existing.length > 0 && <Button size="sm" variant="ghost" icon={LayoutDashboard} onClick={() => setAll(true)}>Overview of all projects</Button>}
        </div>
        <Card className="overflow-hidden">
          {recent === null ? (
            <div className="p-4"><Spinner label="Loading recent projects" /></div>
          ) : recent.length === 0 ? (
            <EmptyState icon={History} text="Projects you open will be listed here." />
          ) : (
            <ul className="divide-y divide-border">
              {recent.map((r) => (
                <li key={r.path} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    {r.exists ? (
                      <button className="text-left font-medium hover:underline" onClick={() => open(r.path)}>{r.name}</button>
                    ) : (
                      <span className="font-medium text-muted">{r.name}</span>
                    )}
                    <p className="truncate font-mono text-xs font-normal text-muted" title={r.path}>{r.path}</p>
                  </div>
                  {opening === r.path && <Spinner label="Opening" />}
                  {!r.exists && (
                    <>
                      <span className="text-xs text-warning">Folder not found</span>
                      <Button size="sm" variant="ghost" onClick={() => forget(r.path)}>Remove</Button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </section>

      <NewProjectDialog open={creating} onOpenChange={setCreating} onCreated={onOpen} />
    </main>
  )
}

function NewProjectDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (p: Project) => void }) {
  const [name, setName] = useState('')
  const [engine, setEngine] = useState<Engine>('postgresql')
  const [folder, setFolder] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)

  const check = useFolderCheck(folder)
  const nameError = touched && !name.trim() ? 'Give the project a name.' : undefined
  const folderError = touched && !folder ? 'Choose where the project lives.' : undefined

  const choose = async () => {
    const f = await api.pickFolder()
    if (f) {
      setFolder(f)
      if (!name) setName(f.split(/[\\/]/).pop() ?? '')
    }
  }
  const create = async () => {
    setTouched(true)
    if (!name.trim() || !folder || !check.ok) return
    setBusy(true)
    setError(null)
    try {
      onCreated(await api.projectInit(folder, name.trim(), engine))
      onOpenChange(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="New project"
      description="Creates liftoff.toml, a migrations folder and a schema-model folder."
      dirty={!!(name || folder)}
      submitting={busy}
      footer={<><Button onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button><Button variant="primary" loading={busy} disabled={!!folder && !check.ok} onClick={create}>Create project</Button></>}
    >
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); create() }}>
        <Field label="Folder" error={folderError} help="Usually the root of the repository that holds your database code.">
          {(a) => (
            <div className="flex gap-2">
              <Input {...a} mono readOnly value={folder} placeholder="No folder chosen" />
              <Button onClick={choose}>Choose…</Button>
            </div>
          )}
        </Field>
        {check.check?.state !== 'ok' && <FolderAnswer f={check} onChoose={choose} onUse={setFolder} />}
        <Field label="Project name" error={nameError}>{(a) => <Input {...a} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />}</Field>
        <Field label="Database engine" help={engine === 'sqlserver' ? 'Uses the dbo schema.' : engine === 'mysql' ? 'Manages the database each environment\'s URL names. MySQL commits DDL at once, so a script that fails part-way is not rolled back.' : engine === 'oracle' ? 'Manages the schema of the user each environment signs in as. Oracle commits DDL at once, so a script that fails part-way is not rolled back.' : engine === 'sqlite' ? 'Database files on this computer: nothing to install or start.' : undefined}>
          {(a) => (
            <Select {...a} value={engine} onChange={(e) => setEngine(e.target.value as Engine)}>
              <option value="postgresql">PostgreSQL</option>
              <option value="sqlserver">SQL Server</option>
              <option value="mysql">MySQL</option>
              <option value="oracle">Oracle</option>
              <option value="sqlite">SQLite</option>
            </Select>
          )}
        </Field>
        <RadioGroup legend="How changes reach other databases" name="style" value="migrations" onChange={() => {}} options={[
          { value: 'migrations', label: 'Migration scripts', help: 'Ordered SQL files, reviewed in git, run the same way everywhere.' },
          { value: 'state', label: 'Compare and sync', help: 'Not available yet; projects can switch later.', disabled: true },
        ]} />
        {error && <InlineAlert tone="danger" title="Couldn't create the project">{error}</InlineAlert>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  )
}
