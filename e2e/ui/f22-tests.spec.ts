// F22 Tests: running the unit tests, their results, what is missing, and an example to start from. Browser preview with seeded data.
import { expect, test } from '@playwright/test'
import { expectNoA11yViolations, watchConsole } from '../helpers'

test.describe('F22 Tests', () => {
  let checkConsole: () => void
  test.beforeEach(({ page }) => {
    checkConsole = watchConsole(page)
  })
  test.afterEach(() => checkConsole())

  test('F22-H1 run every test, see why one fails, run it again by itself', async ({ page }) => {
    await page.goto('/?open=1&ws=Tests')
    await expect(page.getByText('3 test files in tests')).toBeVisible()
    // One of them is a .NET project, which is a program: it asks before it runs that.
    page.once('dialog', (d) => { expect(d.message()).toContain('tests/Shop.Tests/Shop.Tests.csproj'); void d.accept() })
    await page.getByRole('button', { name: 'Run the tests' }).click()
    await expect(page.getByText('1 of 4 tests failed')).toBeVisible()
    const results = page.getByRole('table', { name: 'Test results' })
    await expect(results.getByRole('row')).toHaveCount(5)
    await page.getByRole('checkbox', { name: 'Problems only' }).check()
    await expect(results.getByRole('row')).toHaveCount(2)
    await results.getByRole('row').filter({ hasText: 'test discount is rounded' }).click()
    await expect(page.getByText('Expected: <10.50> but was: <10.499>')).toBeVisible()
    await expect(page.getByText('tests/Orders/discount.sql:12').first()).toBeVisible()
    await expectNoA11yViolations(page, 'Tests with a failure')
    await page.getByRole('button', { name: 'Run this test again' }).click()
    await expect(page.getByText('1 of 1 tests failed')).toBeVisible()
  })

  test('F22-H2 not running the .NET project leaves it out', async ({ page }) => {
    await page.goto('/?open=1&ws=Tests')
    page.once('dialog', (d) => void d.dismiss())
    await page.getByRole('button', { name: 'Run the tests' }).click()
    await expect(page.getByText('1 of 3 tests failed')).toBeVisible()
    await expect(page.getByText('Without the .NET projects')).toBeVisible()
  })

  test('F22-E1 something the tests need is missing: what, and what to do', async ({ page }) => {
    await page.goto('/?open=1&ws=Tests&tests=blocked')
    page.once('dialog', (d) => void d.accept())
    await page.getByRole('button', { name: 'Run the tests' }).click()
    await expect(page.getByText('The tests did not run')).toBeVisible()
    await expect(page.getByText('CLR is off on this server, and tSQLt needs it')).toBeVisible()
    page.once('dialog', (d) => { expect(d.message()).toContain('CLR'); void d.accept() })
    await page.getByRole('button', { name: 'Prepare the server' }).click()
    await expect(page.getByText('The server is ready for tSQLt').first()).toBeVisible()
    await expectNoA11yViolations(page, 'Tests that cannot run')
  })

  test('F22-H3 a project without tests: an example to start from', async ({ page }) => {
    await page.goto('/?open=1&ws=Tests&tests=none')
    await expect(page.getByText('No tests yet')).toBeVisible()
    await page.getByRole('combobox', { name: 'Kind of test' }).selectOption('pgtap')
    await page.getByRole('button', { name: 'Write an example' }).click()
    await expect(page.getByText('1 test file in tests')).toBeVisible()
    await page.keyboard.press('Control+1')
    await page.keyboard.press('Control+0')
    await expect(page.getByText('1 test file in tests')).toBeVisible()
  })
})
