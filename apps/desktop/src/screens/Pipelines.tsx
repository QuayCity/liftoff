// S17 Pipelines: the file for GitHub Actions, Azure Pipelines, GitLab CI or Jenkins that runs the migrations, stage by stage.
import { Rocket } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, ask, errorText, type CiPlatform, type Project } from '../api'
import { Button, Checkbox, Field, Input, RadioGroup, Switch } from '../ui/controls'
import { Card, CodeBlock, EmptyState, InlineAlert } from '../ui/display'
import { useToast } from '../ui/overlays'

import { DEFAULT_INSTALL } from '../../../../packages/liftoff/src/core/version.ts'
const PLATFORM: Record<CiPlatform, { name: string; file: string; secrets: string; note: string }> = {
  github: { name: 'GitHub Actions', file: '.github/workflows/liftoff.yml', secrets: 'Repository secrets to add', note: 'A GitHub environment with the same name as each stage can require approval before it runs.' },
  azure: { name: 'Azure Pipelines', file: 'azure-pipelines.yml', secrets: 'Secret pipeline variables to add', note: 'An Azure DevOps environment with the same name as each stage can require approval before it runs. On Azure Repos, add this pipeline as a build validation policy so pull requests run the checks.' },
  gitlab: { name: 'GitLab CI', file: '.gitlab-ci.yml', secrets: 'CI/CD variables to add (masked and protected)', note: 'A production environment waits until someone starts it in the pipeline. Protected environments can limit who.' },
  jenkins: { name: 'Jenkins', file: 'Jenkinsfile', secrets: 'Credentials to add (Secret text)', note: 'For a multibranch pipeline. Production waits for someone to agree in Jenkins. The agents need Linux, git and curl, and Docker for the scratch database.' },
}

const secret = (env: string, field: string) => `LIFTOFF_ENV_${env.toUpperCase().replaceAll('-', '_')}_${field}`

export function Pipelines({ project }: { project: Project }) {
  const toast = useToast()
  const targets = project.environments.filter((e) => e.role === 'test' || e.role === 'prod')
  const [stages, setStages] = useState<string[]>(targets.map((e) => e.name))
  const [platform, setPlatform] = useState<CiPlatform>('github')
  const [branch, setBranch] = useState('main')
  const [checks, setChecks] = useState(true)
  const [model, setModel] = useState<'off' | 'check' | 'generate'>('off')
  const [undo, setUndo] = useState(false)
  const [install, setInstall] = useState(DEFAULT_INSTALL)
  const [yaml, setYaml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)

  useEffect(() => {
    if (!stages.length) return
    api.ciWorkflow(project.root, { stages, branch, checks, install, model, undo, platform }).then(
      (y) => { setYaml(y); setError(null) },
      (e) => { setYaml(null); setError(errorText(e)) },
    )
  }, [project.root, stages, branch, checks, install, model, undo, platform])

  if (targets.length === 0) {
    return (
      <div className="p-8">
        <Card><EmptyState icon={Rocket} text="Add a test or production environment first; the workflow deploys to those, in order." /></Card>
      </div>
    )
  }

  const p = PLATFORM[platform]
  const write = async (overwrite: boolean) => {
    if (!yaml) return
    setWriting(true)
    try {
      const path = await api.ciWrite(project.root, yaml, overwrite, platform)
      toast({ tone: 'success', title: `Wrote ${path}` })
    } catch (e) {
      const msg = errorText(e)
      if (msg.includes('already exists') && (await ask(`${msg}. Replace it?`))) return write(true)
      setError(msg)
    } finally {
      setWriting(false)
    }
  }

  return (
    <div className="grid h-full grid-cols-[minmax(300px,1fr)_2fr] gap-6 p-6">
      <section aria-labelledby="ci-h" className="flex flex-col gap-4">
        <h2 id="ci-h" className="text-xl">{p.name}</h2>
        <RadioGroup legend="Runs on" name="platform" value={platform} onChange={(to) => { setPlatform(to); if (to === 'jenkins' && model === 'generate') setModel('check') }} options={[
          { value: 'github', label: 'GitHub Actions' },
          { value: 'azure', label: 'Azure DevOps', help: 'Azure Pipelines, with the repository in Azure Repos or on GitHub.' },
          { value: 'gitlab', label: 'GitLab CI' },
          { value: 'jenkins', label: 'Jenkins', help: 'A Jenkinsfile for a multibranch pipeline.' },
        ]} />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium">Deploy to, in this order</legend>
          {targets.map((e) => (
            <Checkbox key={e.name} label={`${e.name} (${e.role})`} checked={stages.includes(e.name)}
              onChange={(on) => setStages((s) => (on ? targets.map((t) => t.name).filter((n) => s.includes(n) || n === e.name) : s.filter((n) => n !== e.name)))} />
          ))}
        </fieldset>
        <Field label="Branch that deploys">{(a) => <Input {...a} mono value={branch} onChange={(e) => setBranch(e.target.value)} />}</Field>
        <Switch checked={checks} onChange={setChecks} label="Validate and check for drift before migrating" />
        <Switch checked={undo} onChange={setUndo} label="Try the undo scripts of a pull request on a throwaway database" />
        <RadioGroup legend="Pull requests that change the schema model" name="model" value={model} onChange={setModel} options={[
          { value: 'off', label: 'Nothing', help: 'Migration scripts are written by hand or in LiftOff, and committed with the change.' },
          // Jenkins has no token of its own to commit with.
          ...(platform === 'jenkins' ? [] : [{ value: 'generate' as const, label: 'Write the migration script', help: 'The pipeline writes it from the schema model and commits it to the pull request, so it is reviewed with the change.' }]),
          { value: 'check', label: 'Require a migration script', help: 'The pull request fails while a schema model change has no migration script.' },
        ]} />
        <Field label="Install command" help="Runs on the CI machine before the steps.">
          {(a) => <Input {...a} mono value={install} onChange={(e) => setInstall(e.target.value)} />}
        </Field>
        <div>
          <h3 className="text-sm font-medium">{p.secrets}</h3>
          <ul className="mt-1 list-disc pl-5 font-mono text-xs">
            {stages.map((s) => <li key={s}>{secret(s, 'PASSWORD')}</li>)}
          </ul>
          <p className="mt-1 text-xs font-normal text-muted">{p.note}</p>
        </div>
        <div><Button variant="primary" disabled={!yaml} loading={writing} onClick={() => write(false)}>Write {p.file}</Button></div>
      </section>
      <section aria-label="Workflow preview" className="min-h-0 overflow-auto">
        {stages.length === 0 && <InlineAlert tone="info" title="Choose at least one environment">The workflow needs somewhere to deploy.</InlineAlert>}
        {error && <InlineAlert tone="danger" title="Can't write this workflow">{error}</InlineAlert>}
        {yaml && stages.length > 0 && <CodeBlock label="Workflow file" code={yaml} />}
      </section>
    </div>
  )
}
