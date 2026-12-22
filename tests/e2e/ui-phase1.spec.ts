import { test, expect, type Page } from '@playwright/test'

async function signInOwner(page: Page, target = '/login'): Promise<void> {
  await page.goto(target)
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
}

async function signInAtSettings(page: Page): Promise<void> {
  await signInOwner(page, '/settings')
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

test.describe('UI phase 1 — local workspace shell', () => {
  test('unauthenticated visitor sees login; owner signs in and sees the live actionable overview', async ({ page }) => {
    await page.goto('/login')
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Sign in to workspace/ })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.locator('input[name="username"]').fill('owner')
    await page.locator('input[name="password"]').fill('Owner#2026')
    await page.getByRole('button', { name: /Sign in to workspace/ }).click()

    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ })).toBeVisible()
    // The oversized readiness banner / readiness cards were replaced by the compact actionable overview (#72 owner update).
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
    await expect(page.getByText('Workspace readiness')).toHaveCount(0)
    await expect(page.getByText('is running on this PC.')).toHaveCount(0)
    await expect(page.getByText('Live from the local ledger')).toBeVisible()
    const cards = page.locator('.ov-card')
    await expect(cards).toHaveCount(8)
    await expect(page.getByTestId('ov-card-sales')).toContainText('Sales billed (incl. GST)')
    await expect(page.getByTestId('ov-card-collections')).toContainText('Collections')
    await expect(page.getByTestId('ov-card-pending-digital')).toContainText('Pending digital')
    await expect(page.getByTestId('ov-card-shortages')).toContainText('Open shortages')
    await expect(page.getByTestId('ov-card-expiring')).toContainText('Expiring in 30 days')
    await expect(page.getByTestId('ov-card-supplier-dues')).toContainText('Supplier dues')
    await expect(page.getByTestId('ov-quick-billing')).toContainText('New bill')
    await expect(page.getByText('Demo Chemist & Wellness').first()).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
  })

  test('store profile edits persist across reload, are audited and show inline validation', async ({ page }) => {
    await signInAtSettings(page)
    const phone = page.locator('input[name="storePhone"]')
    await expect(phone).toHaveValue('020-0000-0000')

    await page.locator('input[name="storeGstin"]').fill('BAD')
    await page.getByRole('button', { name: /Save store profile/ }).click()
    await expect(page.getByText('Enter a valid 15-character GSTIN.')).toBeVisible()
    await page.locator('input[name="storeGstin"]').fill('27ABCDE1234F1Z5')

    await phone.fill('020-5555-0199')
    await page.getByRole('button', { name: /Save store profile/ }).click()
    await expect(page.getByText(/Store profile saved\./)).toBeVisible()

    await page.reload()
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.locator('input[name="storePhone"]')).toHaveValue('020-5555-0199')

    await page.getByRole('button', { name: /Audit trail/ }).click()
    await expect(page.getByRole('heading', { name: 'Recent workspace activity' })).toBeVisible()
    const updated = page.locator('.audit-row').filter({ hasText: 'Store Updated' }).first()
    await expect(updated).toBeVisible()
    await updated.locator('summary').click()
    await expect(updated.locator('.audit-detail')).toContainText('Before')
    await expect(updated.locator('.audit-detail')).toContainText('After')
    await expect(updated.locator('.audit-detail')).toContainText('Demo Chemist & Wellness')
  })

  test('owner creates an invoice series, a staff account and grants an extra role', async ({ page }) => {
    await signInAtSettings(page)

    await page.getByRole('button', { name: /Invoice series/ }).click()
    await expect(page.getByRole('heading', { name: 'Series for each fiscal year' })).toBeVisible()
    await page.locator('input[name="seriesCode"]').fill('WEB')
    await page.locator('input[name="seriesPrefix"]').fill('WEB')
    await page.locator('input[name="seriesFY"]').fill('2026-27')
    await page.getByRole('button', { name: /Create invoice series/ }).click()
    await expect(page.getByText('Invoice series WEB created for 2026-27.')).toBeVisible()

    await page.getByRole('button', { name: /Users & roles/ }).click()
    await expect(page.getByRole('heading', { name: 'Staff accounts and roles' })).toBeVisible()
    await page.getByRole('button', { name: /Add staff account/ }).click()
    await page.locator('input[name="newDisplayName"]').fill('Counter Two')
    await page.locator('input[name="newUsername"]').fill('counter2')
    await page.locator('input[name="newPassword"]').fill('Counter#2026')
    await page.getByRole('button', { name: /Create staff account/ }).click()
    await expect(page.getByText('Staff account created.')).toBeVisible()
    await expect(page.locator('tr').filter({ hasText: 'Counter Two' })).toBeVisible()

    const cashierRow = page.locator('tr').filter({ hasText: 'Demo Cashier' })
    await cashierRow.getByRole('button', { name: /Edit roles/ }).click()
    await cashierRow.getByLabel('Pharmacist').check()
    await cashierRow.getByRole('button', { name: 'Save roles' }).click()
    await expect(page.getByText(/Roles updated\./)).toBeVisible()
    await expect(cashierRow.locator('.role-chip').filter({ hasText: 'Pharmacist' })).toBeVisible()

    // Restore the seeded cashier role so later journeys see the original least-privilege account.
    await cashierRow.getByRole('button', { name: /Edit roles/ }).click()
    await cashierRow.getByLabel('Pharmacist').uncheck()
    await cashierRow.getByRole('button', { name: 'Save roles' }).click()
    await expect(cashierRow.locator('.role-chip').filter({ hasText: 'Pharmacist' })).toHaveCount(0)
  })

  test('cashier sees role-filtered navigation and no owner-only settings controls', async ({ page }) => {
    await page.goto('/login')
    await page.locator('input[name="username"]').fill('cashier')
    await page.locator('input[name="password"]').fill('Cashier#2026')
    await page.getByRole('button', { name: /Sign in to workspace/ }).click()
    // Cashiers start in the permitted counter workspace (owner update); Overview remains reachable from the sidebar.
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeVisible()

    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(sidebar.getByRole('link', { name: 'Counter billing' })).toBeVisible()
    // Counter staff can open the prescription workspace in the API's status-only projection (capture allowed, patient data and verification hidden).
    await expect(sidebar.getByRole('link', { name: 'Prescriptions' })).toBeVisible()
    await expect(sidebar.getByRole('link', { name: 'Suppliers & payables' })).toHaveCount(0)
    // Cashier has the dashboard-only report permission; the link stays visible but no financial export is granted.
    await expect(sidebar.getByRole('link', { name: 'Reports' })).toHaveCount(1)

    await page.goto('/settings')
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.getByText('Read-only view')).toBeVisible()
    await expect(page.locator('input[name="storeName"]')).toBeDisabled()
    await expect(page.getByRole('button', { name: /Save store profile/ })).toHaveCount(0)

    await page.goto('/prescriptions')
    await expect(page.getByRole('heading', { name: 'Prescription workspace', exact: true })).toBeVisible()
    await expect(page.getByText('Status-only view for counter staff')).toBeVisible()
    await expect(page.getByRole('button', { name: /Verify selected lines/ })).toHaveCount(0)
  })

  test('lock hides records; wrong password is rejected; correct password restores the same page', async ({ page }) => {
    await signInAtSettings(page)
    await page.locator('.lock-quick').click()
    await expect(page.getByRole('heading', { name: 'This workspace is locked' })).toBeVisible()
    await expect(page.locator('input[name="storeName"]')).toHaveCount(0)

    await page.locator('input[name="lock-password"]').fill('not-the-password')
    await page.getByRole('button', { name: /Unlock workspace/ }).click()
    await expect(page.getByText('Incorrect password')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'This workspace is locked' })).toBeVisible()

    await page.locator('input[name="lock-password"]').fill('Owner#2026')
    await page.getByRole('button', { name: /Unlock workspace/ }).click()
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.locator('input[name="storeName"]')).toHaveValue('Demo Chemist & Wellness')
  })

  test('lock screen can switch to another staff account and revokes the locked session', async ({ page }) => {
    await signInOwner(page, '/login')
    await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ })).toBeVisible()
    await page.locator('.lock-quick').click()
    await expect(page.getByRole('heading', { name: 'This workspace is locked' })).toBeVisible()
    await page.getByRole('button', { name: /Use another staff account/ }).click()
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
    await expect(page).toHaveURL(/\/login$/)
    const session = await page.evaluate(async () => (await fetch('/api/auth/session')).json())
    expect(session.authenticated).toBe(false)
    expect(session.locked).toBe(false)
    // A different staff account can immediately sign in on the same browser.
    await page.locator('input[name="username"]').fill('cashier')
    await page.locator('input[name="password"]').fill('Cashier#2026')
    await page.getByRole('button', { name: /Sign in to workspace/ }).click()
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
  })

  test('user menu signs out; the login form returns', async ({ page }) => {
    await signInOwner(page, '/login')
    await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ })).toBeVisible()
    await page.locator('.user-chip').click()
    await expect(page.getByRole('menu', { name: 'Account menu' })).toBeVisible()
    await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
    await expect(page).toHaveURL(/\/login$/)
  })

  test('navigation works at 1024×768 and the connected counter billing screen renders', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await signInOwner(page, '/login')
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)

    // Billing is a connected screen from this PR on: the phase-1 placeholder assertion is intentionally retired.
    await page.getByRole('link', { name: 'Counter billing' }).click()
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeVisible()
    await expect(page.getByText('This screen is a deliberate placeholder.')).toHaveCount(0)
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.goto('/settings')
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
  })
})
