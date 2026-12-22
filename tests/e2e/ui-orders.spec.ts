import { test, expect, type Page } from '@playwright/test'

/**
 * CRM-04 — phone/message orders screen, end to end against the real local API
 * and seeded demo data. One synthetic caller is taken from intake to a billed
 * invoice through the actual UI; role read-only access and validation errors
 * are checked too. Restricted (Rx) gating is covered by the integration suite
 * (staff-orders.test.ts) and the pr capture screenshots.
 */

const CASHIER = { username: 'cashier', password: 'Cashier#2026' }
const ACCOUNTANT = { username: 'accountant', password: 'Accountant#2026' }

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
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

test.describe('CRM-04 phone & message orders UI', () => {
  test('takes a phone order, holds stock, records a deposit and bills the ready units to a completed order', async ({ page }) => {
    await signIn(page, CASHIER.username, CASHIER.password)
    await page.goto('/orders')
    await expect(page.getByRole('heading', { name: 'Phone & message orders', exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Order queue' })).toBeVisible()
    await expect(page.getByText('No phone or message orders yet.')).toBeVisible()

    // Intake form opens; validation refuses an empty caller before any request.
    await page.getByRole('button', { name: 'New phone order' }).click()
    await expect(page.getByRole('heading', { name: 'Take a phone / message order' })).toBeVisible()
    await page.getByRole('button', { name: 'Record order' }).click()
    await expect(page.getByText('Caller name is required for a staff-entered order.')).toBeVisible()
    await expect(page.getByText('No phone or message orders yet.')).toHaveCount(0)

    // WhatsApp without recorded consent is refused (consent is required for messaging orders).
    await page.locator('select[name="orderSource"]').selectOption('whatsapp')
    await page.locator('input[name="orderCallerName"]').fill('UI Synthetic Caller')
    await page.locator('input[name="orderCallerPhone"]').fill('9111100201')
    await page.getByRole('button', { name: 'Record order' }).click()
    await expect(page.getByText(/Messaging orders need recorded consent/)).toBeVisible()

    // Switch back to a phone call and take one pack of Demo Para 500.
    await page.locator('select[name="orderSource"]').selectOption('phone')
    const productSelect = page.locator('select[name="orderProduct-line-1"]')
    await expect(productSelect.locator('option', { hasText: 'Demo Para 500' })).toHaveCount(1)
    await productSelect.selectOption({ label: 'Demo Para 500 — DEMO-PARA-500' })
    await expect(page.locator('select[name="orderUnit-line-1"]')).toHaveValue('pack')
    await page.locator('input[name="orderQty-line-1"]').fill('1')
    await page.getByRole('button', { name: 'Record order' }).click()

    await expect(page.getByText(/Order SO-0001 recorded for UI Synthetic Caller/)).toBeVisible()
    await expect(page.getByRole('heading', { name: /SO-0001 · UI Synthetic Caller/ })).toBeVisible()
    const detail = page.getByRole('region', { name: 'Order detail' })
    await expect(detail).toContainText('Waiting')
    await expect(detail.getByRole('row', { name: /Demo Para 500/ })).toContainText('10 base open')
    await expect(detail.getByRole('row', { name: /Demo Para 500/ })).toContainText('Strip of 10 tablets (10 base)')
    await expect(page.getByRole('table', { name: 'Phone and message orders' }).getByRole('row', { name: /UI Synthetic Caller/ })).toContainText('SO-0001')

    // Hold the available stock → order becomes ready and the line shows held units.
    await detail.getByRole('button', { name: 'Reserve every available unit' }).click()
    await expect(page.getByText(/Reserved every available saleable unit for SO-0001/)).toBeVisible()
    await expect(page.getByRole('heading', { name: /SO-0001 · UI Synthetic Caller/ })).toContainText('Ready')
    await expect(detail.getByRole('row', { name: /Demo Para 500/ })).toContainText('1 pack held')

    // Record a ₹10 cash deposit against the caller; it becomes an unapplied customer advance.
    await detail.locator('input[name="depositAmount"]').fill('10.00')
    await detail.locator('input[name="depositRef"]').fill('UI-DEP-1')
    await detail.getByRole('button', { name: 'Record deposit' }).click()
    await expect(page.getByText(/Deposit ₹10\.00 received \(CASH\)/)).toBeVisible()
    await expect(detail).toContainText('₹10.00 received')
    await expect(detail).toContainText('₹10.00 unapplied')
    const depositTable = detail.getByRole('table', { name: 'Deposits on this order' })
    await expect(depositTable.getByRole('row', { name: /UI-DEP-1/ })).toContainText('₹10.00')

    // Preview the bill: invoice ₹30.00, deposit applied ₹10.00, collect ₹20.00 at the counter.
    await detail.getByRole('button', { name: /Preview bill/ }).click()
    await expect(detail.locator('.order-quote')).toContainText('₹30.00')
    await expect(detail.locator('.order-quote-total')).toContainText('₹20.00')
    await expect(detail.locator('input[name="orderTenderAmount"]')).toHaveValue('20.00')

    // A wrong tender is refused client-side with a clear amount-to-collect message.
    await detail.locator('input[name="orderTenderAmount"]').fill('30.00')
    await detail.getByRole('button', { name: 'Bill & complete' }).click()
    await expect(page.getByText(/Tenders must equal the amount to collect at the counter: ₹20\.00/)).toBeVisible()
    await detail.locator('input[name="orderTenderAmount"]').fill('20.00')
    await detail.getByRole('button', { name: 'Bill & complete' }).click()

    await expect(page.getByText(/Invoice DEMO0001 posted for ₹30\.00 \(deposit applied ₹10\.00\)/)).toBeVisible()
    await expect(page.getByRole('heading', { name: /SO-0001 · UI Synthetic Caller/ })).toContainText('Completed')
    await expect(detail.getByRole('table', { name: 'Linked invoices' }).getByRole('row', { name: /DEMO0001/ })).toContainText('₹30.00')
    await expect(detail).toContainText('₹10.00 applied to this order')
    // Lifecycle timeline records the real transitions, newest last.
    await expect(detail.locator('.order-events')).toContainText('Order taken')
    await expect(detail.locator('.order-events')).toContainText('Deposit receipt recorded')
    await expect(detail.locator('.order-events')).toContainText('Deposit applied to invoice')
    await expect(detail.locator('.order-events')).toContainText('Order completed')
    await expect(noHorizontalOverflow(page)).resolves.toBe(true)

    // Completed order no longer offers the action/billing strip, and the queue can find it under All.
    await expect(detail.getByRole('button', { name: 'Bill & complete' })).toHaveCount(0)
    await page.getByRole('button', { name: 'All', exact: true }).click()
    await expect(page.getByRole('table', { name: 'Phone and message orders' }).getByRole('row', { name: /UI Synthetic Caller/ })).toContainText('Completed')

    // 1024×768 responsive check: the queue Open action is fully inside the viewport (the conductor
    // flagged the right-edge Open action being clipped before the CRM-04 responsive fix).
    await page.setViewportSize({ width: 1024, height: 768 })
    const openAt1024 = page.getByRole('button', { name: 'Open order SO-0001', exact: true })
    await expect(openAt1024).toBeVisible()
    const openBox = await openAt1024.boundingBox()
    expect(openBox).not.toBeNull()
    expect(Math.round(openBox!.x + openBox!.width)).toBeLessThanOrEqual(1024)
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1366, height: 768 })

    // Read-only role: accountant sees the queue and detail but cannot take or bill an order.
    await signOut(page)
    await signIn(page, ACCOUNTANT.username, ACCOUNTANT.password)
    await page.goto('/orders')
    await expect(page.getByRole('heading', { name: 'Phone & message orders', exact: true })).toBeVisible()
    await expect(page.getByText(/Your role can view the order queue and open orders/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'New phone order' })).toHaveCount(0)
    await page.getByRole('button', { name: 'All', exact: true }).click()
    const row = page.getByRole('table', { name: 'Phone and message orders' }).getByRole('row', { name: /UI Synthetic Caller/ })
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: /Open order SO-0001/ }).click()
    const roDetail = page.getByRole('region', { name: 'Order detail' })
    await expect(roDetail).toContainText('DEMO0001')
    await expect(roDetail.getByRole('button', { name: 'Reserve every available unit' })).toHaveCount(0)
    await expect(roDetail.getByRole('button', { name: 'Bill & complete' })).toHaveCount(0)
    await expect(roDetail.getByRole('button', { name: 'Record deposit' })).toHaveCount(0)
  })

  test('blocks a restricted Schedule X product at intake with a clear error and creates nothing', async ({ page }) => {
    await signIn(page, CASHIER.username, CASHIER.password)
    await page.goto('/orders')
    await page.getByRole('button', { name: 'New phone order' }).click()
    await page.locator('input[name="orderCallerName"]').fill('UI Blocked Caller')
    await page.locator('input[name="orderCallerPhone"]').fill('9111100202')
    const productSelect = page.locator('select[name="orderProduct-line-1"]')
    await expect(productSelect.locator('option', { hasText: 'Demo Sedacare X' })).toHaveCount(1)
    await productSelect.selectOption({ label: 'Demo Sedacare X — DEMO-CTRL-X' })
    await expect(page.locator('select[name="orderUnit-line-1"]')).toHaveValue('pack')
    await page.getByRole('button', { name: 'Record order' }).click()
    await expect(page.getByText(/The action was not completed|The order was not recorded/)).toBeVisible()
    await expect(page.getByText(/PRODUCT_BLOCKED/)).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Take a phone / message order' })).toBeVisible()
    // The order list is unchanged (no order was written).
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByRole('table', { name: 'Phone and message orders' }).getByRole('row', { name: /UI Blocked Caller/ })).toHaveCount(0)
  })
})
