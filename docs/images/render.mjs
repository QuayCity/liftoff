// Takes the screenshots in this folder from the desktop app's screens, on their made-up demo data
// (the browser preview), so they can be made again whenever the screens change:
//   cd apps/desktop && npm run build      (the screens, into dist/)
//   node docs/images/render.mjs
// Uses the Playwright from e2e/ (cd e2e && npm install && npx playwright install chromium).

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..')
const { chromium } = createRequire(join(repo, 'e2e', 'package.json'))('playwright')

const port = 4327
const preview = spawn(process.execPath, [join('node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(port), '--strictPort'], { cwd: join(repo, 'apps', 'desktop'), stdio: 'ignore' })
const base = `http://localhost:${port}/`
for (let i = 0; ; i++) {
  if (await fetch(base).then((r) => r.ok, () => false)) break
  if (i > 60) throw new Error('vite preview did not start; run npm run build in apps/desktop first')
  await new Promise((r) => setTimeout(r, 500))
}

const browser = await chromium.launch()
/** One screenshot: a screen of the demo project, made ready by `ready`, in a 1280×760 window at twice the pixels. */
async function shot(file, query, ready, theme = 'light', open = 'open=1&') {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, deviceScaleFactor: 2, colorScheme: theme })
  // The sidebar with the screens' names, so a reader sees where they are.
  await page.addInitScript(() => localStorage.setItem('liftoff:sidebar', 'wide'))
  await page.goto(`${base}?${open}theme=${theme}&${query}`)
  await ready(page)
  // Let transitions and fonts settle.
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(here, file) })
  await page.close()
  console.log(`wrote docs/images/${file}`)
}

// The README: dev compared with the migration scripts, one changed table side by side.
const changes = async (page) => {
  await page.getByText('public.orders', { exact: true }).click()
  await page.getByRole('tab', { name: 'Side by side' }).waitFor()
}
await shot('changes.png', 'ws=Changes&autocompare=1', changes)
await shot('changes-dark.png', 'ws=Changes&autocompare=1', changes, 'dark')

// The desktop app guide.
await shot('overview.png', 'ws=Overview', (page) => page.getByRole('heading', { name: 'Activity' }).waitFor())
await shot('environments.png', 'ws=Environments', (page) => page.getByRole('region', { name: 'staging environment' }).waitFor())
await shot('compare.png', 'ws=Compare', async (page) => {
  await page.getByRole('button', { name: 'Compare', exact: true }).last().click()
  await page.getByText('public.orders', { exact: true }).first().click()
})
await shot('data-compare.png', 'ws=Compare', async (page) => {
  await page.getByText('Data', { exact: true }).click()
  await page.getByRole('button', { name: 'Compare data' }).click()
  await page.getByText('public.orders', { exact: true }).click()
  await page.getByRole('tab', { name: /Different/ }).click()
})
await shot('rules.png', 'ws=Rules', (page) => page.getByText('drop-table').first().waitFor())
await shot('start.png', '', (page) => page.getByRole('heading', { name: 'Start a project' }).waitFor(), 'light', '')
// The guide's page about moving from another tool: the wizard's preview.
await shot('move-preview.png', '', async (page) => {
  const next = () => page.getByRole('button', { name: 'Next', exact: true }).click()
  await page.getByRole('button', { name: 'Move to LiftOff…' }).click()
  await page.getByLabel('Folder of the old project').fill('C:/repos/shop-liquibase')
  await page.getByRole('strong').first().waitFor()
  await next()
  await page.getByLabel('Folder for the new project').fill('C:/repos/shop-database')
  await page.getByText('This folder is free').waitFor()
  await next()
  await page.getByRole('radio', { name: /Keep the scripts/ }).waitFor()
  await next()
  await page.getByRole('button', { name: 'Create it' }).click()
  await page.getByLabel('Scratch connection URL').waitFor()
  await next()
  await page.getByRole('button', { name: /V0001/ }).waitFor()
}, 'light', '')
await shot('connection.png', 'ws=Environments', async (page) => {
  await page.getByRole('button', { name: 'Add environment' }).first().click()
  const d = page.getByRole('dialog')
  await d.getByLabel('Name', { exact: true }).fill('staging')
  await d.getByLabel('Role').selectOption('test')
  await d.getByLabel('Server', { exact: true }).fill('db-staging.example.com')
  await d.getByLabel('Database', { exact: true }).fill('shop')
  await d.getByLabel('User', { exact: true }).fill('liftoff')
  await d.getByLabel('Password', { exact: true }).fill('not-a-real-password')
})
await shot('scripts.png', 'ws=Scripts', (page) => page.getByRole('button', { name: 'New script' }).waitFor())
await shot('commit.png', 'ws=Commit', (page) => page.getByRole('heading', { name: 'Commit', exact: true }).waitFor())
await shot('history.png', 'ws=History', async (page) => {
  await page.getByRole('button', { name: 'tables/public.orders', exact: true }).click()
  await page.getByText('Track when orders are paid').first().waitFor()
  await page.waitForTimeout(300)
})
await shot('pipelines.png', 'ws=Pipelines', (page) => page.getByRole('region', { name: 'Workflow preview' }).getByText('liftoff').first().waitFor())
await shot('settings.png', 'ws=Settings', (page) => page.getByRole('button', { name: 'Save settings' }).waitFor())

await browser.close()
preview.kill()
process.exit(0)
