// F23 moving from another tool: the wizard, in the browser preview with seeded data.
import { expect, test, type Page } from '@playwright/test'
import { expectNoA11yViolations, watchConsole } from '../helpers'

const next = (page: Page) => page.getByRole('button', { name: 'Next', exact: true })
const heading = (page: Page, name: string) => expect(page.getByRole('heading', { name, level: 2 })).toBeFocused()

test.describe('F23 Move from another tool', () => {
  let checkConsole: () => void
  test.beforeEach(async ({ page }) => {
    checkConsole = watchConsole(page)
    await page.goto('/')
  })
  test.afterEach(() => checkConsole())

  async function toFolder(page: Page) {
    await page.getByRole('button', { name: 'Move to LiftOff…' }).click()
    await heading(page, 'Where is the old project?')
    await page.getByLabel('Folder of the old project').fill('C:/repos/legacy-liquibase')
    await expect(page.getByRole('strong').filter({ hasText: 'Liquibase' })).toBeVisible()
    await next(page).click()
    await heading(page, 'Where does the new project go?')
  }

  test('F23-H1 from the old folder to recorded databases', async ({ page }) => {
    await toFolder(page)
    // Always asked, never filled in with the old folder.
    await expect(page.getByLabel('Folder for the new project')).toHaveValue('')
    await expect(next(page)).toBeDisabled()
    await page.getByLabel('Folder for the new project').fill('C:/repos/shop-database')
    await expect(page.getByText('This folder is free')).toBeVisible()
    await expectNoA11yViolations(page, 'Move: folder')
    await next(page).click()

    await heading(page, 'What do you want to keep?')
    await expect(page.getByRole('radio', { name: /Keep the scripts/ })).toBeChecked()
    await next(page).click()

    await heading(page, 'Which databases?')
    await expect(page.getByRole('group', { name: 'Database production' })).toBeVisible()
    await expect(next(page)).toBeDisabled()
    await page.getByRole('group', { name: 'Database production' }).getByRole('button', { name: 'Test' }).click()
    await expect(page.getByText('Connected to shop')).toBeVisible()
    await page.getByRole('button', { name: 'Create it' }).click()
    await expect(page.getByLabel('Scratch connection URL')).toHaveValue(/shop_scratch/)
    await expectNoA11yViolations(page, 'Move: databases')
    await next(page).click()

    await heading(page, 'What will happen')
    await expect(page.getByRole('button', { name: /V0001__create_customers\.sql/ })).toBeVisible()
    await expect(page.getByText(/ann:3/)).toBeVisible()
    await expect(page.getByText('--rollback DROP TABLE customers;')).toBeVisible()
    await expectNoA11yViolations(page, 'Move: preview')
    await next(page).click()

    await heading(page, 'Do the scripts match the databases?')
    await expect(next(page)).toBeDisabled()
    await page.getByRole('button', { name: 'Check the databases' }).click()
    await expect(page.getByRole('region', { name: 'production' })).toContainText('The same')
    await expect(page.getByRole('region', { name: 'staging' })).toContainText('1 difference')
    await expectNoA11yViolations(page, 'Move: check')
    await next(page).click()

    await heading(page, 'Make the project')
    await page.getByRole('button', { name: 'Create the project' }).click()
    // Production is asked for by itself, and a database that differs is only recorded when that is accepted.
    await page.getByRole('button', { name: 'Record production' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByRole('textbox').fill('production')
    await dialog.getByRole('button', { name: 'Record', exact: true }).click()
    await expect(page.getByRole('listitem').filter({ hasText: 'production' })).toContainText('Recorded')
    await page.getByRole('button', { name: 'Record staging' }).click()
    await expect(page.getByText(/view:public.totals/)).toBeVisible()
    await page.getByRole('button', { name: 'Record staging anyway' }).click()
    await expect(page.getByText('Every database is recorded')).toBeVisible()
    await expectNoA11yViolations(page, 'Move: done')
    await page.getByRole('button', { name: 'Open the project' }).click()
    await expect(page.getByRole('navigation', { name: 'Workspaces' })).toBeVisible()
  })

  test('F23-N1 a folder that another project uses gives a warning first', async ({ page }) => {
    await toFolder(page)
    const to = page.getByLabel('Folder for the new project')
    await to.fill('C:/repos/used')
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('used by another project: Node.js')
    await expect(alert).toContainText('package.json')
    await expect(next(page)).toBeDisabled()
    await expectNoA11yViolations(page, 'Move: folder in use')
    // Going on needs a tick, and another folder takes the tick away again.
    const anyway = page.getByRole('checkbox', { name: /Put the project here anyway/ })
    await anyway.click()
    await expect(next(page)).toBeEnabled()
    await page.getByRole('button', { name: 'Use C:/repos/used/database' }).click()
    await expect(to).toHaveValue('C:/repos/used/database')
    await expect(page.getByText('This folder is free')).toBeVisible()
    await to.fill('C:/repos/used')
    await expect(anyway).not.toBeChecked()
    await to.fill('C:/repos/has-liftoff')
    await expect(alert).toContainText('already has a LiftOff project')
    await expect(anyway).toHaveCount(0)
    await expect(next(page)).toBeDisabled()
  })

  test('F23-H2 stopping halfway, and coming back', async ({ page }) => {
    await toFolder(page)
    await page.getByLabel('Folder for the new project').fill('C:/repos/shop-database')
    await expect(page.getByText('This folder is free')).toBeVisible()
    await page.getByRole('button', { name: 'Stop for now' }).click()
    await page.reload()
    await page.getByRole('button', { name: 'Move to LiftOff…' }).click()
    await expect(page.getByLabel('Folder for the new project')).toHaveValue('C:/repos/shop-database')
    await page.getByRole('button', { name: 'Start again' }).click()
    await expect(page.getByLabel('Folder of the old project')).toHaveValue('')
  })

  test('F23-H3 a tool whose scripts cannot be kept gets a new start, from a database', async ({ page }) => {
    await page.getByRole('button', { name: 'Move to LiftOff…' }).click()
    await page.getByLabel('Folder of the old project').fill('C:/repos/empty')
    await page.getByLabel('Which tool?').selectOption({ label: 'EF Core' })
    await next(page).click()
    await page.getByLabel('Folder for the new project').fill('C:/repos/shop-database')
    await next(page).click()
    await expect(page.getByRole('radio', { name: /Keep the scripts/ })).toBeDisabled()
    await expect(page.getByRole('radio', { name: /A new start/ })).toBeChecked()
    await page.getByLabel('Database engine').selectOption('sqlserver')
    await next(page).click()
    await page.getByRole('button', { name: 'Add a database' }).click()
    const db = page.getByRole('group', { name: 'Database 1' })
    await db.getByLabel('Name').fill('live')
    const live = page.getByRole('group', { name: 'Database live' })
    await live.getByLabel('Role').selectOption('prod')
    await live.getByLabel('Connection URL').fill('sqlserver://localhost;databaseName=shop')
    await page.getByRole('button', { name: 'Create it' }).click()
    await next(page).click()
    await expect(page.getByRole('button', { name: /B0001__existing_schema\.sql/ })).toBeVisible()
  })

  test('F23-H4 opening the folder of another tool offers to move it', async ({ page }) => {
    await page.getByRole('button', { name: 'legacy-flyway' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'This folder has a Flyway project' })).toBeVisible()
    await page.getByRole('button', { name: 'Move it…' }).click()
    await expect(page.getByLabel('Folder of the old project')).toHaveValue('C:/repos/legacy-flyway')
    await expect(page.getByRole('strong').filter({ hasText: 'Flyway' })).toBeVisible()
  })

  test('F23-H5 a moved project says which databases are left', async ({ page }) => {
    await page.goto('/?open=1&ws=Environments&moving=1')
    const alert = page.getByRole('region', { name: 'Moved from Liquibase' })
    await expect(alert.getByRole('button', { name: 'Record staging' })).toBeVisible()
  })

  test('F01-N9 New project: a folder in use is said before the project is made', async ({ page }) => {
    await page.goto('/?pick=used')
    await page.getByRole('button', { name: 'New project…' }).click()
    const dialog = page.getByRole('dialog', { name: 'New project' })
    await dialog.getByRole('button', { name: 'Choose…' }).click()
    await expect(dialog.getByRole('alert')).toContainText('used by another project: Node.js')
    await expect(dialog.getByRole('button', { name: 'Create project' })).toBeDisabled()
    await dialog.getByRole('checkbox', { name: /Put the project here anyway/ }).click()
    await expect(dialog.getByRole('button', { name: 'Create project' })).toBeEnabled()
    await expectNoA11yViolations(page, 'New project: folder in use')
  })
})
