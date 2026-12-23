import { readFileSync } from 'node:fs'
import * as XLSX from 'xlsx'
import { test, expect, type Page } from '@playwright/test'

/**
 * UI phase 2d — daily close (/closing) and reports (/reports).
 *
 * These journeys run against the seeded synthetic demo on the real local API:
 * shift open → expense → close with a variance, recent-shift summary reload,
 * role-filtered reports with redaction, real CSV downloads, empty states and a
 * failed-report retry. No network is stubbed except the deliberate 500 in the
 * error-recovery test. The closing journey ends by opening a ₹2,000 shift, the
 * same starting state as the seeded demo, so later journeys see an open drawer.
 */

const DEMO_BUSINESS_DATE = '2026-12-22'

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function signOut(page: Page): Promise<void> {
  await page.locator('.user-chip').click()
  await expect(page.getByRole('menu', { name: 'Account menu' })).toBeVisible()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}

async function openClosing(page: Page): Promise<void> {
  await page.goto('/closing')
  await page.waitForSelector('[data-testid="current-shift"], [data-testid="open-shift-panel"]')
}

async function ensureOpenShift(page: Page): Promise<void> {
  await openClosing(page)
  if ((await page.locator('[data-testid="current-shift"]').count()) === 0) {
    await page.getByLabel(/Opening cash/).fill('2000')
    await page.getByRole('button', { name: 'Open shift', exact: true }).click()
    await page.waitForSelector('[data-testid="current-shift"]')
  }
}

/** Read the expected cash shown for the open shift and return it as a plain rupee string for the counted-cash input. */
async function expectedCashRupees(page: Page): Promise<string> {
  const text = await page.locator('[data-testid="current-shift"] [data-testid="expected-cash"]').innerText()
  return text.replace(/[^0-9.]/g, '')
}

async function noHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
}

test.describe('UI phase 2d — daily close (FIN-01 / FIN-03)', () => {
  test('owner closes the open shift, opens a ₹1,000 shift, records an expense and closes with a variance; the close persists across reload', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await openClosing(page)

    // A previous journey may have closed the seeded shift. Open one so the close flow can run either way.
    if ((await page.locator('[data-testid="current-shift"]').count()) === 0) {
      await page.getByLabel(/Opening cash/).fill('2000')
      await page.getByRole('button', { name: 'Open shift', exact: true }).click()
      await page.waitForSelector('[data-testid="current-shift"]')
    }

    // 1. Close the current shift with counted cash equal to expected → a balanced drawer.
    await page.getByLabel(/Counted cash/).fill(await expectedCashRupees(page))
    await expect(page.locator('[data-testid="variance-preview"]')).toHaveText('₹0.00')
    await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
    await expect(page.getByText('Shift closed — drawer balanced')).toBeVisible()
    await page.waitForSelector('[data-testid="open-shift-panel"]')
    await expect(page.locator('[data-testid="current-shift"]')).toHaveCount(0)

    // 2. Open a fresh shift with ₹1,000 opening cash.
    await page.getByLabel(/Opening cash/).fill('1000')
    await page.getByLabel(/Opening note/).fill('Playwright morning shift')
    await page.getByRole('button', { name: 'Open shift', exact: true }).click()
    await expect(page.getByText('Shift opened', { exact: true })).toBeVisible()
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.locator('[data-testid="current-shift"] [data-testid="expected-cash"]')).toHaveText('₹1,000.00')

    // 3. Record an expense of ₹100: expected cash must drop to ₹900 and the expense must be listed on the shift.
    await page.getByLabel(/Expense category/).fill('Cleaning')
    await page.getByLabel(/Expense amount/).fill('100')
    await page.getByLabel(/Paid to/).fill('Demo Vendor')
    await page.getByLabel(/Expense note/).fill('Shop cleaning for the day')
    await page.getByRole('button', { name: /Record expense/ }).click()
    await expect(page.getByText('Expense recorded', { exact: true })).toBeVisible()
    const currentShift = page.locator('[data-testid="current-shift"]')
    await expect(currentShift.locator('[data-testid="expected-cash"]')).toHaveText('₹900.00')
    await expect(currentShift).toContainText('Cleaning')
    await expect(currentShift).toContainText('Demo Vendor')
    await expect(currentShift).toContainText('-₹100.00')

    // 4. Count ₹890: the variance preview shows -₹10 and a reason is required before the server accepts the close.
    await page.getByLabel(/Counted cash/).fill('890')
    await expect(page.locator('[data-testid="variance-preview"]')).toHaveText('-₹10.00')
    await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
    await expect(page.getByText('Add a short reason for the variance. The server requires one when counted cash differs from expected cash.')).toBeVisible()
    await expect(page.locator('[data-testid="current-shift"]')).toBeVisible() // nothing was closed without a reason

    await page.getByLabel(/Variance reason/).fill('Short change given without a bill')
    await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
    await expect(page.getByText('Shift closed with a recorded variance')).toBeVisible()
    await page.waitForSelector('[data-testid="shift-detail"]')
    const detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail).toContainText('Short change given without a bill')
    await expect(detail).toContainText('₹900.00')
    await expect(detail).toContainText('₹890.00')
    await expect(detail).toContainText('-₹10.00')

    // 5. Reload: the closed shift and its variance reason persist and are readable from the recent-shifts list.
    await page.reload()
    await page.waitForSelector('[data-testid="recent-shifts"]')
    await expect(page.locator('[data-testid="open-shift-panel"]')).toBeVisible()
    const closedRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹1,000.00' }).filter({ hasText: '-₹10.00' }).first()
    await expect(closedRow).toContainText('Closed')
    await closedRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    // PR109 follow-up: choosing View summary scrolls the loaded summary into view and focuses it.
    await expect(page.locator('[data-testid="shift-detail"]').getByRole('heading', { name: /Shift opened/ })).toBeInViewport()
    await expect(page.locator('[data-testid="shift-detail"]')).toBeFocused()
    await expect(page.locator('[data-testid="shift-detail"]')).toContainText('Short change given without a bill')
    await expect(page.locator('[data-testid="shift-detail"]')).toContainText('₹890.00')
    await expect(page.locator('[data-testid="shift-detail"]')).toContainText('Expenses in this shift')

    // 6. Restore the seeded-like open drawer (₹2,000) for the journeys that follow.
    await page.getByLabel(/Opening cash/).fill('2000')
    await page.getByRole('button', { name: 'Open shift', exact: true }).click()
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.locator('[data-testid="current-shift"] [data-testid="expected-cash"]')).toHaveText('₹2,000.00')
    expect(await noHorizontalOverflow(page)).toBe(true)
  })

  test('accountant has a read-only drawer and can record expenses; cashier can close but has no expense form or COGS; stock clerk is refused', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)
    await signOut(page)

    // Accountant: report.financial + expense.manage, but no shift.open / shift.close.
    await signIn(page, 'accountant', 'Accountant#2026')
    await openClosing(page)
    await expect(page.getByText('Read-only drawer view for your role')).toBeVisible()
    await expect(page.locator('[data-testid="current-shift"]')).toBeVisible()
    await expect(page.locator('form[aria-label="Record expense"]')).toBeVisible()
    await expect(page.locator('form[aria-label="Close shift"]')).toHaveCount(0)
    await expect(page.locator('form[aria-label="Open cash shift"]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /Close shift & reconcile/ })).toHaveCount(0)
    await signOut(page)

    // Cashier: shift.open / shift.close yes; expense.manage no; report.financial no → COGS hidden (not zero).
    await signIn(page, 'cashier', 'Cashier#2026')
    await openClosing(page)
    await expect(page.locator('[data-testid="current-shift"]')).toBeVisible()
    await expect(page.locator('form[aria-label="Close shift"]')).toBeVisible()
    await expect(page.locator('form[aria-label="Record expense"]')).toHaveCount(0)
    await expect(page.getByText('COGS hidden for your role')).toBeVisible()
    await expect(page.locator('[data-testid="current-shift"]')).toContainText('Hidden for your role')
    await expect(page.getByText('Recording drawer expenses needs')).toBeVisible()
    await signOut(page)

    // Stock clerk: /closing is role-restricted; /shifts/current itself returns 403; /reports exposes inventory + ABC + expiry & recovery.
    await signIn(page, 'stockclerk', 'Stock#2026')
    await page.goto('/closing')
    await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()
    const shiftStatus = await page.evaluate(async () => (await fetch('/api/shifts/current')).status)
    expect(shiftStatus).toBe(403)

    await page.goto('/reports')
    await page.waitForSelector('[data-testid="report-inventory"]')
    await expect(page.getByRole('tab')).toHaveCount(3)
    await expect(page.getByRole('tab', { name: /Inventory/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /ABC & dead stock/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Expiry & recovery/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Owner dashboard/ })).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /GST & tax/ })).toHaveCount(0)
    const taxStatus = await page.evaluate(async () => (await fetch('/api/reports/tax')).status)
    expect(taxStatus).toBe(403)
  })
})

test.describe('UI phase 2d — FIN-01 follow-up: owner acknowledgement + post-close corrections', () => {
  test('owner acknowledges a recorded variance; accountant/cashier get read-only state and no sign-off; the acknowledgement persists', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)
    await openClosing(page)

    // Close the open shift ₹10 short with a reason: it becomes a pending owner acknowledgement.
    const expected = await expectedCashRupees(page)
    const counted = (Number(expected) - 10).toFixed(2)
    await page.getByLabel(/Counted cash/).fill(counted)
    await page.getByLabel(/Variance reason/).fill('E2E follow-up: short change given without a bill')
    await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
    await expect(page.getByText('Shift closed with a recorded variance')).toBeVisible()
    await page.waitForSelector('[data-testid="shift-detail"]')
    let detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail.locator('[data-testid="shift-followup"]')).toBeVisible()
    await expect(detail.locator('[data-testid="variance-ack"]')).toContainText('Owner acknowledgement required')
    await expect(detail.locator('[data-testid="ack-form"]')).toBeVisible()
    await expect(detail.locator('[data-testid="ack-owner-only"]')).toHaveCount(0)
    await expect(detail.locator('[data-testid="correction-toggle"]')).toBeVisible()
    await expect(page.locator('[data-testid="recent-shifts"]').getByText('Awaiting owner ack').first()).toBeVisible()
    await expect(page.getByText(/awaiting owner acknowledgement in the summary below/)).toBeVisible()

    // Accountant: read-only acknowledgement state, no owner sign-off form, but can post corrections.
    await signOut(page)
    await signIn(page, 'accountant', 'Accountant#2026')
    await openClosing(page)
    await page.getByRole('button', { name: 'Awaiting owner ack' }).click()
    const pendingRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Awaiting owner ack' }).first()
    await expect(pendingRow).toBeVisible()
    await pendingRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail.locator('[data-testid="ack-owner-only"]')).toBeVisible()
    await expect(detail.locator('[data-testid="ack-owner-only"]')).toContainText('Only the store owner can acknowledge this variance')
    await expect(detail.locator('[data-testid="ack-form"]')).toHaveCount(0)
    await expect(detail.locator('[data-testid="correction-toggle"]')).toBeVisible()
    await signOut(page)

    // Cashier: read-only for both acknowledgement and corrections.
    await signIn(page, 'cashier', 'Cashier#2026')
    await openClosing(page)
    await page.getByRole('button', { name: 'Awaiting owner ack' }).click()
    const cashierPendingRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Awaiting owner ack' }).first()
    await cashierPendingRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail.locator('[data-testid="ack-owner-only"]')).toBeVisible()
    await expect(detail.locator('[data-testid="ack-form"]')).toHaveCount(0)
    await expect(detail.locator('[data-testid="correction-toggle"]')).toHaveCount(0)
    await expect(detail.locator('[data-testid="correction-owner-only"]')).toBeVisible()
    await expect(detail.locator('[data-testid="correction-owner-only"]')).toContainText('shift.correction.manage')
    await signOut(page)

    // Owner: acknowledge with a required note.
    await signIn(page, 'owner', 'Owner#2026')
    await openClosing(page)
    await page.getByRole('button', { name: 'Awaiting owner ack' }).click()
    const ownerPendingRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Awaiting owner ack' }).first()
    await ownerPendingRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    detail = page.locator('[data-testid="shift-detail"]')
    await detail.getByLabel(/Owner acknowledgement note/).fill('E2E owner note: reviewed the counter log and accepts the ₹10 short change.')
    await detail.locator('[data-testid="ack-submit"]').click()
    await expect(page.getByText('Variance acknowledged', { exact: true }).first()).toBeVisible()
    await expect(detail.locator('[data-testid="variance-ack-done"]')).toContainText('E2E owner note: reviewed the counter log and accepts the ₹10 short change.')
    await expect(detail.locator('[data-testid="variance-ack-done"]')).toContainText('Owner acknowledged')
    await expect(detail.locator('[data-testid="ack-form"]')).toHaveCount(0)
    await expect(detail.locator('[data-testid="variance-ack-done"]')).toContainText('Recorded variance -₹10.00')
    // The closed snapshot did not change: recorded expected/counted/variance remain the same.
    await expect(detail).toContainText('₹2,000.00')
    await expect(detail).toContainText('₹1,990.00')
    await expect(detail).toContainText('-₹10.00')

    // Reload: the ack is persisted, and the ₹2,000.00 shift no longer appears in the pending queue.
    await page.reload()
    await page.waitForSelector('[data-testid="recent-shifts"]')
    await page.getByRole('button', { name: 'Awaiting owner ack' }).click()
    const pendingAfter = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Awaiting owner ack' })
    await expect(pendingAfter).toHaveCount(0)
    await page.getByRole('button', { name: 'All shifts', exact: true }).click()
    const acknowledgedRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Owner acknowledged' }).filter({ hasText: '-₹10.00' }).first()
    await expect(acknowledgedRow).toBeVisible()
    await acknowledgedRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    await expect(page.locator('[data-testid="shift-detail"] [data-testid="variance-ack-done"]')).toContainText('E2E owner note: reviewed the counter log and accepts the ₹10 short change.')

    // Leave an open ₹2,000 shift for the cash-correction journey and downstream reports journeys.
    await page.getByLabel(/Opening cash/).fill('2000')
    await page.getByRole('button', { name: 'Open shift', exact: true }).click()
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.locator('[data-testid="current-shift"] [data-testid="expected-cash"]')).toHaveText('₹2,000.00')
    expect(await noHorizontalOverflow(page)).toBe(true)
  })

  test('post-close cash correction posts to the current open shift and stays linked to the closed shift; accountant posts a ledger correction', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await openClosing(page)
    await ensureOpenShift(page)

    // Pick the acknowledged ₹2,000.00 shift closed above and record a ₹5 cash-out correction.
    const acknowledgedRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Owner acknowledged' }).filter({ hasText: '-₹10.00' }).first()
    await expect(acknowledgedRow).toBeVisible()
    await acknowledgedRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    let detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail.locator('[data-testid="variance-ack-done"]')).toBeVisible()
    await expect(detail.locator('[data-testid="corrections-empty"]')).toBeVisible()

    await detail.locator('[data-testid="correction-toggle"]').click()
    let form = detail.locator('[data-testid="correction-form"]')
    await expect(form).toBeVisible()
    await expect(form.getByLabel('Correction type')).toHaveValue('cash')
    await expect(form.getByLabel('Direction')).toHaveValue('out')
    await form.getByLabel(/Correction amount/).fill('5')
    await form.getByLabel(/^Reference/).fill('E2E-BILL-1')
    await form.getByLabel(/Reason for the post-close correction/).fill('E2E: late cleaning bill paid from the drawer after close')
    // The new follow-up UI also holds 1024×768 without sideways scrolling while the correction form is open.
    await page.setViewportSize({ width: 1024, height: 768 })
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1366, height: 768 })
    await detail.locator('[data-testid="correction-submit"]').click()
    await expect(page.getByText('Post-close correction recorded', { exact: true })).toBeVisible()
    const corrections = detail.locator('[data-testid="corrections-list"]')
    await expect(corrections).toContainText('E2E: late cleaning bill paid from the drawer after close')
    await expect(corrections).toContainText('E2E-BILL-1')
    await expect(corrections).toContainText('Cash correction')
    await expect(corrections).toContainText(/SC-\d{4}/)
    await expect(corrections).toContainText('-₹5.00')
    await expect(corrections).toContainText('Cash movement posted to the open shift')
    // Recorded snapshot is unchanged; analytical adjusted expected/variance include the cash correction.
    await expect(detail.locator('[data-testid="correction-recon"]')).toContainText('Recorded expected ₹2,000.00 · recorded variance -₹10.00')
    await expect(detail.locator('[data-testid="correction-recon"]')).toContainText('₹1,995.00')
    await expect(detail.locator('[data-testid="correction-recon"]')).toContainText('-₹5.00')
    await expect(detail).toContainText('₹1,990.00')

    // The cash movement lands in the open effect shift's expected cash (₹2,000 − ₹5 = ₹1,995).
    await expect(page.locator('[data-testid="current-shift"] [data-testid="expected-cash"]')).toHaveText('₹1,995.00')
    await page.getByLabel(/Counted cash/).fill('1995')
    await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
    await expect(page.getByText('Shift closed — drawer balanced')).toBeVisible()
    await page.waitForSelector('[data-testid="shift-detail"]')
    detail = page.locator('[data-testid="shift-detail"]')
    const effectBlock = detail.locator('[data-testid="effect-corrections"]')
    await expect(effectBlock).toContainText('Cash corrections posted to this shift’s drawer')
    await expect(effectBlock).toContainText('E2E: late cleaning bill paid from the drawer after close')
    await expect(effectBlock).toContainText('E2E-BILL-1')
    await expect(effectBlock).toContainText(/SC-\d{4}/)
    await expect(effectBlock).toContainText('-₹5.00')
    await expect(effectBlock).toContainText('Cash posted to this shift’s drawer')
    await expect(detail.locator('[data-testid="corrections-empty"]')).toBeVisible()

    // Persisted across reload: the effect shift's detail still shows the linked correction.
    await page.reload()
    await page.waitForSelector('[data-testid="recent-shifts"]')
    const effectRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹1,995.00' }).first()
    await effectRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    await expect(page.locator('[data-testid="shift-detail"] [data-testid="effect-corrections"]')).toContainText('E2E: late cleaning bill paid from the drawer after close')
    await signOut(page)

    // Accountant (shift.correction.manage, not the owner) posts a ledger correction on the acknowledged shift.
    await signIn(page, 'accountant', 'Accountant#2026')
    await openClosing(page)
    const ledgerTargetRow = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Owner acknowledged' }).filter({ hasText: '-₹10.00' }).first()
    await ledgerTargetRow.getByRole('button', { name: /View summary/ }).click()
    await page.waitForSelector('[data-testid="shift-detail"]')
    detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail.locator('[data-testid="variance-ack-done"]')).toContainText('Owner acknowledged')
    await expect(detail.locator('[data-testid="ack-form"]')).toHaveCount(0)
    await detail.locator('[data-testid="correction-toggle"]').click()
    form = detail.locator('[data-testid="correction-form"]')
    await expect(form).toBeVisible()
    await form.getByLabel('Correction type').selectOption('ledger')
    await expect(form.locator('#correction-party')).toBeEnabled()
    await expect(form.locator('#correction-party option').filter({ hasText: 'Demo Customer' })).toHaveCount(1)
    await form.getByLabel('Party', { exact: true }).selectOption({ label: 'Demo Customer' })
    await expect(form.getByLabel('Direction')).toHaveValue('in')
    await form.getByLabel(/Correction amount/).fill('12.50')
    await form.getByLabel(/^Reference/).fill('E2E-LEDGER-1')
    await form.getByLabel(/Reason for the post-close correction/).fill('E2E: late delivery charge recovered from the customer')
    await form.locator('[data-testid="correction-submit"]').click()
    await expect(page.getByText('Post-close correction recorded', { exact: true })).toBeVisible()
    const ledgerList = detail.locator('[data-testid="corrections-list"]')
    await expect(ledgerList).toContainText('E2E: late delivery charge recovered from the customer')
    await expect(ledgerList).toContainText('E2E-LEDGER-1')
    await expect(ledgerList).toContainText('Ledger correction')
    await expect(ledgerList).toContainText('Customer ledger')
    await expect(ledgerList).toContainText('Demo Customer')
    await expect(ledgerList).toContainText('+₹12.50')
    await expect(ledgerList).toContainText(/SC-\d{4}/)
    // Ledger correction leaves expected cash unchanged and creates no effect-shift row.
    await expect(detail.locator('[data-testid="correction-recon"]')).toContainText('Recorded expected ₹2,000.00 · recorded variance -₹10.00')
    await expect(detail.locator('[data-testid="effect-corrections"]')).toHaveCount(0)
    await expect(detail.locator('[data-testid="shift-followup"]')).toContainText('2 linked corrections')

    // Restore the seeded-like open drawer (₹2,000) for the POS/supply/reports journeys that follow.
    // The accountant cannot open a shift, so hand back to the owner first.
    await signOut(page)
    await signIn(page, 'owner', 'Owner#2026')
    await openClosing(page)
    await page.getByLabel(/Opening cash/).fill('2000')
    await page.getByRole('button', { name: 'Open shift', exact: true }).click()
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.locator('[data-testid="current-shift"] [data-testid="expected-cash"]')).toHaveText('₹2,000.00')
  })
})

test.describe('UI phase 2d — FIN-06 accounting journals & accountant export', () => {
  test('owner posts balanced journals from committed sources, maps an unmapped expense category, sees the reconciled trial balance, exports CSV/XLSX and closes/reopens the period; roles are gated', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')

    // A real committed expense with a free-text category that has no default mapping.
    await openClosing(page)
    await ensureOpenShift(page)
    await page.getByLabel(/Expense category/).fill('Window cleaning')
    await page.getByLabel(/Expense amount/).fill('25')
    await page.getByLabel(/Paid to/).fill('Window Works')
    await page.getByLabel(/Expense note/).fill('E2E: quarter-end window cleaning')
    await page.getByRole('button', { name: /Record expense/ }).click()
    await expect(page.getByText('Expense recorded', { exact: true })).toBeVisible()

    // Accounting tab: journals not posted yet; the unmapped category is flagged and export is locked.
    await page.goto('/reports?tab=accounting')
    await page.waitForSelector('[data-testid="report-accounting"]')
    await expect(page.getByRole('heading', { name: /Accounting journals/ })).toBeVisible()
    await expect(page.getByTestId('accounting-unmapped')).toContainText('Window cleaning')
    await expect(page.getByTestId('accounting-export-locked')).toBeVisible()
    await expect(page.locator('[data-testid="accounting-export-xlsx"]')).toHaveCount(0)

    // Post everything mapped: the unmapped expense is NOT posted (no incomplete/suspense journal) and still blocks export.
    await page.getByTestId('accounting-post-button').click()
    await expect(page.getByText(/Posted \d+ journal entr/)).toBeVisible()
    await expect(page.getByTestId('accounting-unmapped')).toContainText('Window cleaning')
    await expect(page.getByTestId('accounting-export-locked')).toBeVisible()
    await expect(page.getByText('Trial balance balanced', { exact: true })).toBeVisible()

    // Map the category to Cleaning & Housekeeping (5100) through the UI, then post the remaining journal.
    await page.getByLabel('Account for Window cleaning').selectOption('5100')
    await page.getByRole('button', { name: 'Map category' }).click()
    await expect(page.getByText('Expense category mapped', { exact: true })).toBeVisible()
    await expect(page.getByTestId('accounting-post-button')).toBeVisible()
    await page.getByTestId('accounting-post-button').click()
    await expect(page.getByText(/Posted 1 journal entry/)).toBeVisible()

    // Balanced trial balance, all control accounts reconciled, export links unlocked.
    await expect(page.locator('[data-testid="accounting-unmapped"]')).toHaveCount(0)
    await expect(page.getByText('Trial balance balanced', { exact: true })).toBeVisible()
    await expect(page.getByText('Controls reconcile', { exact: true })).toBeVisible()
    const tb = page.getByTestId('accounting-trial-balance')
    await expect(tb).toContainText('Cleaning & Housekeeping')
    await expect(tb).toContainText('5100')
    await expect(tb).toContainText('TOTAL')
    await expect(page.getByTestId('accounting-reconciliation')).toContainText('All controls agree')
    const reconRows = page.locator('[data-testid="accounting-reconciliation"] tbody tr')
    const reconCount = await reconRows.count()
    expect(reconCount).toBeGreaterThanOrEqual(10)
    for (let i = 0; i < reconCount; i += 1) {
      await expect(reconRows.nth(i)).toContainText('Reconciles')
      await expect(reconRows.nth(i)).not.toContainText('Difference')
    }
    await expect(page.getByTestId('accounting-journals')).toContainText('Window cleaning')
    await expect(page.locator('[data-testid="accounting-journal-entry"]').first()).toBeVisible()

    // Download the journal register CSV and the multi-sheet accountant workbook (XLSX).
    await expect(page.getByTestId('accounting-export-csv')).toBeVisible()
    const [csvDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('accounting-export-csv').click()])
    expect(csvDownload.suggestedFilename()).toBe('accountant-journal-register-to-2026-12-22.csv')
    const csvText = readFileSync(await csvDownload.path(), 'utf8')
    expect(csvText.split('\n')[0]).toContain('entryNo,entryDate,period,sourceType,sourceRef')
    expect(csvText).toContain('Window cleaning')
    expect(csvText).toContain('JV-000001')

    const [xlsxDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('accounting-export-xlsx').click()])
    expect(xlsxDownload.suggestedFilename()).toBe('accountant-export-to-2026-12-22.xlsx')
    const workbook = XLSX.read(readFileSync(await xlsxDownload.path()), { type: 'buffer' })
    expect(workbook.SheetNames).toEqual(expect.arrayContaining(['Journal', 'JournalLines', 'TrialBalance', 'ChartOfAccounts', 'Reconciliation', 'Mappings', 'Periods']))
    const lines = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets.JournalLines)
    expect(lines.some((row) => String(row.accountCode) === '5100' && String(row.entryDescription).includes('Window cleaning'))).toBe(true)

    // Period close → status/export gate → owner-only reopen → open again for downstream journeys.
    const periodRow = page.getByTestId('accounting-period-2026-12')
    await expect(periodRow).toContainText('Open')
    await page.getByTestId('accounting-close-2026-12').click()
    await expect(page.getByText('Period 2026-12 closed', { exact: true }).first()).toBeVisible()
    await expect(periodRow).toContainText('Closed')
    await expect(page.getByText('Current period closed', { exact: true })).toBeVisible()
    await expect(page.getByTestId('accounting-periods')).toContainText('Closed-period frontier: 2026-12')
    await expect(page.getByTestId('accounting-reopen-2026-12')).toBeVisible()
    await page.getByTestId('accounting-reopen-2026-12').click()
    await expect(page.getByText('Period 2026-12 reopened', { exact: true })).toBeVisible()
    await expect(periodRow).toContainText('Open')
    await expect(page.getByTestId('accounting-periods')).not.toContainText('Closed-period frontier: 2026-12')
    expect(await noHorizontalOverflow(page)).toBe(true)
    await signOut(page)

    // Accountant: full accounting tab, no owner-only reopen control after close; can manage posting/mapping.
    await signIn(page, 'accountant', 'Accountant#2026')
    await page.goto('/reports?tab=accounting')
    await page.waitForSelector('[data-testid="report-accounting"]')
    await expect(page.getByRole('tab', { name: /Accounting & journals/ })).toBeVisible()
    await expect(page.getByTestId('accounting-export-xlsx')).toBeVisible()
    await page.getByTestId('accounting-close-2026-12').click()
    await expect(page.getByText('Period 2026-12 closed', { exact: true }).first()).toBeVisible()
    await expect(page.getByTestId('accounting-reopen-2026-12')).toHaveCount(0)
    await expect(page.getByTestId('accounting-period-2026-12')).toContainText('Reopen: owner only')
    await signOut(page)

    // Cashier: no Accounting tab, no accounting report; the server also refuses the endpoints.
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/reports?tab=accounting')
    await page.waitForSelector('[data-testid="report-dashboard"]')
    await expect(page.getByRole('tab')).toHaveCount(1)
    await expect(page.getByRole('tab', { name: /Accounting/ })).toHaveCount(0)
    await expect(page.getByTestId('report-accounting')).toHaveCount(0)
    const cashierStatus = await page.evaluate(async () => (await fetch('/api/accounting/overview')).status)
    expect(cashierStatus).toBe(403)
  })
})

test.describe('UI phase 2d — reports & exports (RPT-01..04, FIN-04/05)', () => {
  test('owner reports load from their real endpoints; inventory CSV downloads real rows; date and expiry filters show honest empty states', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')

    // Overview now carries real owner metrics from GET /reports/dashboard (no placeholder totals).
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
    await expect(page.getByText('Live from the local ledger')).toBeVisible()
    await expect(page.getByText('Sales billed (incl. GST)', { exact: true })).toBeVisible()
    await expect(page.getByText(/Figures for business date/)).toBeVisible()

    await page.goto('/reports')
    await page.waitForSelector('[data-testid="report-dashboard"]')

    // Dashboard: full financial view for the owner, all nine report tabs (incl. FIN-06 Accounting & journals and EXP-05 Expiry & recovery), no redaction notice.
    await expect(page.getByRole('tab')).toHaveCount(9)
    await expect(page.getByRole('heading', { name: /Today at the counter/ })).toBeVisible()
    await expect(page.getByText('Full financial view')).toBeVisible()
    await expect(page.locator('[data-testid="redaction-notice"]')).toHaveCount(0)
    await expect(page.getByText('Sales billed (incl. GST)', { exact: true })).toBeVisible()
    await expect(page.getByText('Customer dues', { exact: true })).toBeVisible()
    await expect(page.getByText('Collections', { exact: true })).toBeVisible()

    // GST & tax register: loads with reconciliation and a same-origin CSV download.
    await page.getByRole('tab', { name: /GST & tax/ }).click()
    await page.waitForSelector('[data-testid="report-tax"]')
    await expect(page.getByRole('heading', { name: /GST register/ })).toBeVisible()
    await expect(page.getByText(/All registers reconcile|Check differences/)).toBeVisible()
    const taxCsv = page.locator('[data-testid="report-tax"] a.rpt-csv')
    await expect(taxCsv).toBeVisible()
    const taxHref = await taxCsv.getAttribute('href')
    expect(taxHref).toContain('/api/reports/tax?')
    expect(taxHref).toContain('format=csv')
    const [taxDownload] = await Promise.all([page.waitForEvent('download'), taxCsv.click()])
    expect(taxDownload.suggestedFilename()).toBe(`tax-register-${DEMO_BUSINESS_DATE}-to-${DEMO_BUSINESS_DATE}.csv`)
    const taxText = readFileSync(await taxDownload.path(), 'utf8')
    expect(taxText.split('\n')[0]).toContain('register,documentType,documentNo')

    // Empty state: a period with no documents must say so, not show zero rows as data.
    await page.locator('input[name="reportFrom"]').fill('2020-01-01')
    await page.locator('input[name="reportTo"]').fill('2020-01-01')
    await expect(page.getByText('No tax register rows in this period')).toBeVisible()
    await expect(page.locator('[data-testid="report-tax"] .rpt-empty')).toBeVisible()
    await page.getByRole('button', { name: 'Business day', exact: true }).click()

    // Inventory valuation: real seeded lots, reconciliation, and a CSV download containing real rows.
    await page.getByRole('tab', { name: /Inventory/ }).click()
    await page.waitForSelector('[data-testid="report-inventory"]')
    await expect(page.getByRole('heading', { name: new RegExp(`Stock on hand as of 22 Dec 2026`) })).toBeVisible()
    await expect(page.locator('[data-testid="report-inventory"]')).toContainText('DEMO-PARA-500')
    await expect(page.locator('[data-testid="report-inventory"]')).toContainText('Reconciles')
    const inventoryCsv = page.locator('[data-testid="report-inventory"] a.rpt-csv')
    await expect(inventoryCsv).toBeVisible()
    const [inventoryDownload] = await Promise.all([page.waitForEvent('download'), inventoryCsv.click()])
    expect(inventoryDownload.suggestedFilename()).toBe(`inventory-valuation-${DEMO_BUSINESS_DATE}.csv`)
    const inventoryText = readFileSync(await inventoryDownload.path(), 'utf8')
    expect(inventoryText.split('\n')[0]).toContain('productId,skuCode,productName')
    expect(inventoryText).toContain('DEMO-PARA-500')

    // Empty state from a filter: the seeded lots have no expired stock as of the business date.
    await page.getByLabel('Expiry filter').selectOption('expired')
    await expect(page.getByText('No stock lots match this view')).toBeVisible()
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await expect(page.locator('[data-testid="report-inventory"]')).toContainText('DEMO-PARA-500')

    // COGS & profit: with no sales in this run it shows its honest empty state; if billing happened, metrics + breakdown do.
    await page.getByRole('tab', { name: /COGS & profit/ }).click()
    await page.waitForSelector('[data-testid="report-profit"]')
    await expect(page.getByRole('heading', { name: /COGS & gross profit/ })).toBeVisible()
    await expect(page.locator('[data-testid="report-profit"]')).toContainText(/Net revenue \(ex-tax\)|No sales or returns in this period/)
    if ((await page.getByText('Net revenue (ex-tax)', { exact: true }).count()) > 0) {
      await expect(page.getByRole('button', { name: /By invoice/ })).toBeVisible()
      await expect(page.getByText('Gross margin', { exact: true })).toBeVisible()
    }

    // ABC analysis: dead-stock lots (or the ranked sales table when a journey billed) come from the seeded stock.
    await page.getByRole('tab', { name: /ABC & dead stock/ }).click()
    await page.waitForSelector('[data-testid="report-abc"]')
    await expect(page.getByRole('heading', { name: /ABC & dead stock/ })).toBeVisible()
    await expect(page.getByText('Dead stock lots', { exact: true })).toBeVisible()
    await expect(page.locator('[data-testid="report-abc"]')).toContainText(/DEMO-PARA-500|No dead stock in this window/)

    // Sales summary and operator audit render from their endpoints (content depends on the run's activity).
    await page.getByRole('tab', { name: /Sales summary/ }).click()
    await page.waitForSelector('[data-testid="report-sales"]')
    await expect(page.getByRole('heading', { name: /Sales summary/ })).toBeVisible()

    await page.getByRole('tab', { name: /Operator audit/ }).click()
    await page.waitForSelector('[data-testid="report-audit"]')
    await expect(page.getByRole('heading', { name: /Operator audit & event register/ })).toBeVisible()
    await expect(page.getByText('Events in view', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: /Export audit CSV/ })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
  })

  test('cashier and pharmacist get role-filtered reports and redaction; a failed report is shown honestly and recovers on retry', async ({ page }) => {
    // Cashier starts in the counter workspace; the sidebar Overview is the redacted live panel.
    await signIn(page, 'cashier', 'Cashier#2026')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
    await expect(page.getByText('Redacted view for your role')).toBeVisible()
    await expect(page.getByText('Financial figures are hidden for your role')).toBeVisible()
    await expect(page.getByText('Sales billed (incl. GST)', { exact: true })).toHaveCount(0)

    // Cashier: only the safe dashboard subset — no sales, dues, COGS or cost valuations; no CSV exports.
    await page.goto('/reports')
    await page.waitForSelector('[data-testid="report-dashboard"]')
    await expect(page.getByRole('tab')).toHaveCount(1)
    await expect(page.getByRole('tab', { name: /Owner dashboard/ })).toBeVisible()
    await expect(page.getByText('Financial figures are hidden for your role')).toBeVisible()
    await expect(page.locator('[data-testid="redaction-notice"]')).toBeVisible()
    await expect(page.getByText('Sales billed (incl. GST)', { exact: true })).toHaveCount(0)
    await expect(page.getByText('Customer dues', { exact: true })).toHaveCount(0)
    await expect(page.getByText('Collections', { exact: true })).toBeVisible()
    await expect(page.locator('a.rpt-csv')).toHaveCount(0)
    const cashierStatuses = await page.evaluate(async () => {
      const status = async (path: string) => (await fetch(path)).status
      return { tax: await status('/api/reports/tax'), audit: await status('/api/reports/audit'), profit: await status('/api/reports/profit'), sales: await status('/api/reports/sales') }
    })
    expect(cashierStatuses).toEqual({ tax: 403, audit: 403, profit: 403, sales: 403 })
    await signOut(page)

    // Pharmacist: dashboard (redacted) + inventory + profit + ABC + expiry & recovery; no tax/audit/sales report. Profit CSV is allowed.
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    await page.goto('/reports')
    await page.waitForSelector('[data-testid="report-dashboard"]')
    await expect(page.getByRole('tab')).toHaveCount(5)
    await expect(page.getByRole('tab', { name: /Inventory/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /COGS & profit/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /ABC & dead stock/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Expiry & recovery/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /GST & tax/ })).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /Operator audit/ })).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /Sales summary/ })).toHaveCount(0)
    await expect(page.getByText('Financial figures are hidden for your role')).toBeVisible()
    await page.getByRole('tab', { name: /COGS & profit/ }).click()
    await page.waitForSelector('[data-testid="report-profit"]')
    await expect(page.locator('[data-testid="report-profit"] a.rpt-csv')).toBeVisible()
    await signOut(page)

    // Owner: a failed report fetch surfaces an honest error (no stale figures) and recovers with Try again.
    await signIn(page, 'owner', 'Owner#2026')
    await page.route(/\/api\/reports\/tax\?/, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'SYNTHETIC_REPORT_FAILURE', message: 'Synthetic report failure for E2E' } }) }),
    )
    await page.goto('/reports')
    await page.waitForSelector('[data-testid="report-dashboard"]')
    await page.getByRole('tab', { name: /GST & tax/ }).click()
    await expect(page.getByText('The GST / tax register could not be loaded')).toBeVisible()
    await expect(page.getByText(/Synthetic report failure for E2E/)).toBeVisible()
    await expect(page.locator('[data-testid="report-tax"]')).toHaveCount(0)
    await page.unroute(/\/api\/reports\/tax\?/)
    await page.getByRole('button', { name: /Try again/ }).click()
    await page.waitForSelector('[data-testid="report-tax"]')
    await expect(page.getByText('The GST / tax register could not be loaded')).toHaveCount(0)
    await expect(page.getByText('Synthetic report failure for E2E')).toHaveCount(0)
    await expect(page.getByRole('heading', { name: /GST register/ })).toBeVisible()
  })

  test('daily close and reports hold 1024×768 without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await signIn(page, 'owner', 'Owner#2026')

    await openClosing(page)
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.goto('/reports')
    await page.waitForSelector('[data-testid="report-dashboard"]')
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.getByRole('tab', { name: /Inventory/ }).click()
    await page.waitForSelector('[data-testid="report-inventory"]')
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.getByRole('tab', { name: /GST & tax/ }).click()
    await page.waitForSelector('[data-testid="report-tax"]')
    expect(await noHorizontalOverflow(page)).toBe(true)
  })
})
