import { readFileSync } from 'node:fs'
import * as XLSX from 'xlsx'
import { test, expect, type Page } from '@playwright/test'

/**
 * EXP-05 — Reports → Expiry & recovery UI journey on the seeded synthetic demo:
 * create a lot with a short expiry and an overdue, partially credited supplier claim at 22 Dec;
 * verify exposure/recovery/overdue/aging; assign lot and claim follow-up tasks; drill into the
 * lot movements and claim documents; download lots CSV, claims CSV and the XLSX workbook; check
 * 1024 layout and role boundaries.
 */

const BD = '2026-12-22'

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

async function e2eApi(page: Page, path: string, method = 'GET', body?: Record<string, unknown>): Promise<{ status: number; body: any }> {
  return page.evaluate(
    async ({ path: apiPath, method: httpMethod, body: payload }) => {
      const session = await (await fetch('/api/auth/session')).json()
      const response = await fetch(`/api${apiPath}`, {
        method: httpMethod,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      })
      return { status: response.status, body: await response.json().catch(() => null) }
    },
    { path, method, body },
  )
}

async function noHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
}

test.describe('UI phase 2e — EXP-05 expiry exposure, aging & realized recovery', () => {
  test('owner sees overdue uncollected claims and at-risk lots, drills into movements/claim documents, assigns fol-low-ups, exports totals and roles stay gated', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')

    // ---- prepare real synthetic data through the public API: a short-expiry purchase on 10 Nov,
    //      a return dispatched on 10 Nov (42 days old at 22 Dec) and a partial credit note on 22 Dec.
    const session = await page.evaluate(async () => (await fetch('/api/auth/session')).json())
    void session
    const products = await e2eApi(page, '/products?limit=200')
    const suppliers = await e2eApi(page, '/suppliers?limit=50')
    const para = (products.body.items as Array<any>).find((p) => p.skuCode === 'DEMO-PARA-500' || p.sku_code === 'DEMO-PARA-500')
    const sup = (suppliers.body.items as Array<any>).find((s) => s.code === 'SUP-01')
    expect(para).toBeTruthy()
    expect(sup).toBeTruthy()
    expect((await e2eApi(page, '/store', 'PUT', { businessDate: '2026-11-10' })).status).toBe(200)
    const draft = await e2eApi(page, '/purchases', 'POST', {
      supplierId: sup.id,
      invoiceNo: 'E2E/EXP05/001',
      invoiceDate: '2026-11-10',
      paymentMode: 'credit',
      declaredTotalPaise: 67200,
      lines: [{ productId: para.id, batchNo: 'E2E-EXPA', expiryDate: '2027-01-10', qtyUnits: 10, freeUnits: 0, unitCode: 'pack', ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 1200 }],
    })
    expect(draft.status, JSON.stringify(draft.body)).toBe(200)
    const posted = await e2eApi(page, `/purchases/${draft.body.purchase.id}/post`, 'POST', { idempotencyKey: 'e2e-exp05-pur-post' })
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    const queue = await e2eApi(page, '/expiry/queue?days=all')
    const lot = (queue.body.items as Array<any>).find((item) => item.batchNo === 'E2E-EXPA')
    expect(lot).toBeTruthy()
    const ret = await e2eApi(page, '/supplier-returns', 'POST', { lotId: lot.lotId, qtyBase: 20, reason: 'expiry' })
    expect(ret.status, JSON.stringify(ret.body)).toBe(200)
    const dispatched = await e2eApi(page, `/supplier-returns/${ret.body.id}/dispatch`, 'POST')
    expect(dispatched.status, JSON.stringify(dispatched.body)).toBe(200)
    expect((await e2eApi(page, '/store', 'PUT', { businessDate: BD })).status).toBe(200)
    const cn = await e2eApi(page, `/supplier-returns/${ret.body.id}/events`, 'POST', { type: 'credit_note', amountPaise: 4000, reference: 'CN-E2E-EXP05', note: 'Partial supplier credit' })
    expect(cn.status, JSON.stringify(cn.body)).toBe(200)
    const returnNo = ret.body.returnNo as string

    // ---- report loads with overdue claim, exposure, recovery and alerts.
    await page.goto('/reports?tab=expiry')
    await page.waitForSelector('[data-testid="report-expiry-exposure"]')
    await expect(page.getByRole('heading', { name: /Expiry exposure & recovery/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Expiry & recovery/ })).toBeVisible()
    await expect(page.getByTestId('expiry-alerts')).toContainText(/overdue unresolved claim/i)
    await expect(page.getByTestId('expiry-alerts')).toContainText('1 overdue unresolved claim')
    await expect(page.getByTestId('expiry-recovery')).toContainText('Realized vs unrealized recovery')
    await expect(page.getByTestId('expiry-recovery')).toContainText('₹120.00') // expected 12000 paise
    await expect(page.getByTestId('expiry-recovery')).toContainText('₹40.00') // realized credit 4000
    await expect(page.getByTestId('expiry-recovery')).toContainText('₹80.00') // unresolved 8000
    await expect(page.getByTestId('expiry-claims-table')).toContainText(returnNo)
    await expect(page.getByTestId(`expiry-claim-row-${returnNo}`)).toContainText('Overdue')
    await expect(page.getByTestId(`expiry-claim-row-${returnNo}`)).toContainText('₹80.00')

    // ---- claim drill-down: events, ledger credit, dispatch evidence and slip link; assign claim follow-up.
    await page.getByTestId(`expiry-claim-row-${returnNo}`).getByRole('button', { name: 'View claim' }).click()
    const claimPanel = page.getByTestId('expiry-claim-drilldown')
    await expect(claimPanel).toBeVisible()
    await expect(claimPanel).toContainText('credit_note')
    await expect(claimPanel).toContainText('CN-E2E-EXP05')
    await expect(claimPanel).toContainText('supplier_return_dispatch')
    await expect(claimPanel).toContainText('Open supplier return slip')
    await expect(claimPanel.locator('a', { hasText: 'Open supplier return slip' })).toHaveAttribute('href', `/api/supplier-returns/${ret.body.id}/slip?format=html`)
    await claimPanel.getByLabel(`Claim assignee for ${returnNo}`).selectOption({ label: 'Demo Pharmacist' })
    await claimPanel.getByLabel(`Claim due date for ${returnNo}`).fill('2026-12-30')
    await claimPanel.getByLabel(`Claim task note for ${returnNo}`).fill('Chase the remaining credit')
    await page.getByTestId('expiry-assign-claim').click()
    await expect(page.getByText('Claim follow-up assigned', { exact: true })).toBeVisible()
    await expect(claimPanel).toContainText('Demo Pharmacist')
    await expect(claimPanel).toContainText('Chase the remaining credit')
    await claimPanel.getByRole('button', { name: 'Close claim' }).click()
    await expect(page.getByTestId(`expiry-claim-row-${returnNo}`)).toContainText('Demo Pharmacist')

    // ---- lot drill-down: movements, supplier return document, tasks; assign a lot task (owner dimension).
    await page.getByTestId('expiry-drill-lot-E2E-EXPA').click()
    const lotPanel = page.getByTestId('expiry-drilldown')
    await expect(lotPanel).toBeVisible()
    await expect(lotPanel).toContainText('E2E-EXPA')
    await expect(lotPanel).toContainText('Stock movements on/before as-of')
    await expect(lotPanel).toContainText('supplier_return_dispatch')
    await expect(lotPanel).toContainText(returnNo)
    await lotPanel.getByLabel('Assignee for E2E-EXPA').selectOption({ label: 'Demo Stock Clerk' })
    await lotPanel.getByLabel('Due date for E2E-EXPA').fill('2026-12-20')
    await lotPanel.getByLabel('Task note for E2E-EXPA').fill('Call supplier about the short-expiry batch')
    await page.getByTestId('expiry-assign-lot').click()
    await expect(page.getByText('Follow-up task assigned', { exact: true })).toBeVisible()
    await expect(lotPanel).toContainText('Demo Stock Clerk')
    await expect(lotPanel).toContainText('Call supplier about the short-expiry batch')
    // Overdue task alert appears (due 20 Dec, as-of 22 Dec); owner grouping shows the lot task owner and the claim task owner.
    await expect(page.getByTestId('expiry-alerts')).toContainText(/follow-up task.*past due/i)
    await page.getByTestId('expiry-groups').getByRole('button', { name: /Owner \(task\)/ }).click()
    await expect(page.getByTestId('expiry-groups')).toContainText('Demo Stock Clerk')
    await expect(page.getByTestId('expiry-groups')).toContainText('Demo Pharmacist')
    await lotPanel.getByRole('button', { name: 'Mark done' }).first().click()
    await expect(page.getByText('Task completed', { exact: true })).toBeVisible()
    await lotPanel.getByRole('button', { name: 'Close lot' }).click()

    // ---- filters: 30-day window narrows the exposure; reset restores.
    await page.locator('#exp-window').selectOption('30')
    await page.waitForTimeout(350)
    await expect(page.getByTestId('expiry-buckets')).toContainText('Within 30 days')
    await page.getByRole('button', { name: 'Reset filters' }).click()
    await page.waitForTimeout(350)

    // ---- exports: lots CSV, claims CSV, XLSX workbook (real downloads).
    const [lotsDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('expiry-export-lots-csv').click()])
    expect(lotsDl.suggestedFilename()).toBe(`expiry-exposure-lots-${BD}.csv`)
    const lotsCsv = readFileSync(await lotsDl.path(), 'utf8')
    expect(lotsCsv.split('\n')[0]).toContain('lotId,productId,skuCode,productName,batchNo,expiryDate,daysToExpiry,bucket')
    expect(lotsCsv).toContain('E2E-EXPA')
    expect(lotsCsv).toContain('TOTAL,')
    const [claimsDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('expiry-export-claims-csv').click()])
    expect(claimsDl.suggestedFilename()).toBe(`expiry-exposure-claims-${BD}.csv`)
    const claimsCsv = readFileSync(await claimsDl.path(), 'utf8')
    expect(claimsCsv).toContain(returnNo)
    expect(claimsCsv).toContain('TOTAL,')
    const [xlsxDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('expiry-export-xlsx').click()])
    expect(xlsxDl.suggestedFilename()).toBe(`expiry-exposure-${BD}.xlsx`)
    const workbook = XLSX.read(readFileSync(await xlsxDl.path()), { type: 'buffer' })
    expect(workbook.SheetNames).toEqual(expect.arrayContaining(['About', 'Definitions', 'Summary', 'ExposureByLot', 'Claims', 'Aging', 'Groupings', 'Reconciliation', 'Trends', 'Alerts']))
    const exportedClaims = XLSX.utils.sheet_to_json<any>(workbook.Sheets.Claims)
    expect(exportedClaims.some((row) => row.returnNo === returnNo)).toBe(true)
    const definitionRows = XLSX.utils.sheet_to_json<any>(workbook.Sheets.Definitions)
    expect(definitionRows.some((row) => row.metric === 'unrealizedRecoveryPaise')).toBe(true)

    // ---- layout: no page-level horizontal overflow at 1024×768.
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.waitForTimeout(300)
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1366, height: 768 })
    await signOut(page)

    // ---- RBAC: cashier has no Expiry & recovery tab / report (403); stock clerk can view and gets the assign form.
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/reports?tab=expiry')
    await page.waitForSelector('[data-testid="report-dashboard"]')
    await expect(page.getByRole('tab')).toHaveCount(1)
    await expect(page.getByRole('tab', { name: /Expiry & recovery/ })).toHaveCount(0)
    const cashierStatus = await page.evaluate(async () => (await fetch('/api/reports/expiry-exposure')).status)
    expect(cashierStatus).toBe(403)
    await signOut(page)

    await signIn(page, 'stockclerk', 'Stock#2026')
    await page.goto('/reports?tab=expiry')
    await page.waitForSelector('[data-testid="report-expiry-exposure"]')
    await expect(page.getByRole('tab', { name: /Expiry & recovery/ })).toBeVisible()
    await page.getByTestId('expiry-drill-lot-E2E-EXPA').click()
    await expect(page.getByTestId('expiry-drilldown')).toContainText('Assign lot follow-up')
    await signOut(page)
  })
})
