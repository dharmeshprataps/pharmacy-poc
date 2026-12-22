import { test, expect, type Page } from '@playwright/test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * ON-03 (#3) guided legacy ERP migration + reconciliation — real browser journey.
 *
 * Drives the wizard on /migrations with the committed synthetic legacy ERP export:
 * inspect per-file mapping → stage dry run → expected-vs-actual reconciliation →
 * map unmatched legacy aliases → pre-migration backup → owner cutover → immutable
 * report → duplicate source-document rejection. No vendor credentials or internet.
 */

const FIXTURE_DIR = resolve(process.cwd(), 'tests/fixtures/erp-migration')
const BACKUP_PASS = 'Migration#Backup2026'
let backupDir = ''

test.beforeAll(() => {
  backupDir = mkdtempSync(join(tmpdir(), 'pharmacy-migration-e2e-'))
})
test.afterAll(() => {
  if (backupDir) rmSync(backupDir, { recursive: true, force: true })
})

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function apiCall<T = any>(page: Page, path: string, init: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH'; body?: unknown } = {}): Promise<{ status: number; body: T }> {
  return page.evaluate(async ({ path: target, init: options }) => {
    const session = await fetch('/api/auth/session').then((response) => response.json())
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
    const response = await fetch(`/api${target}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }, { path, init })
}

async function selectByOptionText(page: Page, ariaLabel: string, needle: string): Promise<void> {
  const select = page.locator(`select[aria-label="${ariaLabel}"]`)
  await expect(select).toBeVisible()
  const value = await select.evaluate((element, search) => {
    const option = [...(element as HTMLSelectElement).options].find((candidate) => (candidate.textContent ?? '').includes(search))
    return option?.value ?? ''
  }, needle)
  expect(value, `option containing ${needle} for ${ariaLabel}`).not.toBe('')
  const response = page.waitForResponse((res) => res.url().includes('/mapping') && res.request().method() === 'PATCH')
  await select.selectOption(value)
  expect((await response).status()).toBe(200)
}

test('owner runs the guided legacy ERP migration: field mapping, side-by-side reconciliation, pre-migration backup, cutover report and duplicate-source rejection', async ({ page }) => {
  await signIn(page, 'owner', 'Owner#2026')

  // Configure the existing local encrypted backup destination for the required pre-migration backup.
  const pass = await apiCall(page, '/backups/passphrase', { method: 'POST', body: { passphrase: BACKUP_PASS } })
  expect(pass.status).toBe(200)
  const settings = await apiCall(page, '/backups/settings', { method: 'PUT', body: { destinationDir: backupDir, retainCount: 10 } })
  expect(settings.status).toBe(200)

  // Dedicated synthetic masters for this journey (unique names, no 'Demo' substring) so the migration never mutates seeded demo stock/parties.
  const existingProduct = await apiCall(page, '/products', {
    method: 'POST',
    body: { skuCode: 'E2E-ERP-PRODUCT', name: 'E2E ERP Existing Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null, rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic ON-03 e2e master' } },
  })
  expect(existingProduct.status, JSON.stringify(existingProduct.body)).toBe(200)
  const existingSupplier = await apiCall(page, '/suppliers', { method: 'POST', body: { code: 'E2E-ERP-SUP', name: 'E2E ERP Existing Supplier', gstin: '27AAACX1234E1Z5', stateCode: '27', paymentTermsDays: 30 } })
  expect(existingSupplier.status, JSON.stringify(existingSupplier.body)).toBe(200)
  const existingCustomer = await apiCall(page, '/customers', { method: 'POST', body: { name: 'E2E ERP Existing Customer', phone: '9321099603', consent: true } })
  expect(existingCustomer.status, JSON.stringify(existingCustomer.body)).toBe(200)

  const summaryBefore = (await apiCall<{ totals: { saleableQtyBase: number; saleableValuePaise: number } }>(page, '/inventory/summary')).body
  const listBefore = (await apiCall<{ items: unknown[]; total: number }>(page, '/migrations?limit=20')).body
  expect(listBefore.total).toBe(0)

  await page.goto('/migrations')
  await expect(page.getByRole('heading', { name: 'Legacy ERP migration', exact: true })).toBeVisible()
  await expect(page.getByTestId('mig-step-1')).toHaveAttribute('aria-selected', 'true')
  await page.locator('#mig-preset').selectOption('legacy-erp-export')
  await page.locator('input[name="mig-asof"]').fill('2026-12-22')
  await page.locator('input[name="mig-source-label"]').fill('Legacy ERP cutover — synthetic fixture')
  await page.locator('input[name="mig-notes"]').fill('ON-03 browser acceptance journey')

  // Upload the five synthetic legacy exports (legacy header names, aliases + unmatched IDs).
  const files: Array<[string, string]> = [
    ['products', 'legacy-erp-products.csv'],
    ['suppliers', 'legacy-erp-suppliers.csv'],
    ['customers', 'legacy-erp-customers.csv'],
    ['opening_lots', 'legacy-erp-lots.csv'],
    ['opening_balances', 'legacy-erp-balances.csv'],
  ]
  for (const [dataset, filename] of files) await page.locator(`#mig-file-${dataset}`).setInputFiles(join(FIXTURE_DIR, filename))

  // Step 1: inspect and review the per-file canonical field mapping.
  await page.getByTestId('mig-inspect').click()
  await expect(page.getByTestId('mig-inspect-result')).toBeVisible()
  await expect(page.getByTestId('mig-inspect-result')).toContainText('All required fields mapped')
  await expect(page.locator('#mig-map-products-sourceId')).toHaveValue('Item ID')
  await expect(page.locator('#mig-map-products-skuCode')).toHaveValue('Item Code')
  await expect(page.locator('#mig-map-opening_lots-productSourceId')).toHaveValue('Item Ref')
  await expect(page.locator('#mig-map-opening_balances-balancePaise')).toHaveValue('Outstanding')
  await expect(page.locator('#mig-map-opening_balances-partySourceId')).toHaveValue('Party Ref')
  await expect(page.locator('#mig-map-opening_lots-lotSourceId')).toHaveValue('Lot Key')
  await expect(page.locator('#mig-map-opening_lots-mrpPaise')).toHaveValue('MRP')

  // Step 2: stage the dry run. Nothing posts; expected totals start incomplete.
  await page.getByTestId('mig-stage').click()
  await expect(page.getByTestId('mig-recon-table')).toBeVisible()
  await expect(page.getByTestId('mig-recon-row-openingStockValuePaise')).toContainText('Expected missing')
  await expect(page.getByTestId('mig-step-2')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.mig-blocker-list')).toContainText('RECONCILIATION_INCOMPLETE')
  await expect(page.locator('.mig-blocker-list')).toContainText('UNRESOLVED_IMPORT_ROWS')
  await expect(page.locator('.mig-blocker-list')).toContainText('PRE_MIGRATION_BACKUP_REQUIRED')
  await expect(page.locator('.mig-unresolved-table')).toContainText('ERP-P-EXIST')
  await expect(page.locator('.mig-unresolved-table')).toContainText('ERP-V-EXIST')
  await expect(page.locator('.mig-unresolved-table')).toContainText('ERP-C-EXIST')

  // Enter the legacy cutover trial-balance controls (₹ in the UI, stored as integer paise).
  await page.locator('#mig-expected-openingStockValuePaise').fill('2415.00')
  await page.locator('#mig-expected-customerDuesPaise').fill('2700.00')
  await page.locator('#mig-expected-supplierDuesPaise').fill('13300.00')
  await page.locator('#mig-expected-openingStockBaseQty').fill('410')
  await page.locator('#mig-expected-supplierAdvancesPaise').fill('0.00')
  await page.locator('#mig-expected-customerAdvancesPaise').fill('100.00')
  const saveResponse = page.waitForResponse((res) => res.url().includes('/reconciliation') && res.request().method() === 'PATCH')
  await page.getByTestId('mig-save-reconciliation').click()
  expect((await saveResponse).status()).toBe(200)
  // Legacy aliases are still unmatched: actual totals are lower than expected, so four discrepancies need resolution.
  await expect(page.getByTestId('mig-recon-row-openingStockValuePaise')).toContainText('Discrepancy')
  await expect(page.getByTestId('mig-recon-row-customerDuesPaise')).toContainText('Discrepancy')
  await expect(page.getByTestId('mig-recon-row-supplierDuesPaise')).toContainText('Discrepancy')
  await expect(page.getByTestId('mig-recon-row-openingStockBaseQty')).toContainText('Discrepancy')
  await expect(page.locator('.mig-blocker-list')).toContainText('RECONCILIATION_DISCREPANCY_UNRESOLVED')
  // Nothing has posted during staging or reconciliation.
  const summaryMid = (await apiCall<{ totals: { saleableQtyBase: number; saleableValuePaise: number } }>(page, '/inventory/summary')).body
  expect(summaryMid.totals).toEqual(summaryBefore.totals)

  // Map the unmatched legacy IDs/aliases to existing internal masters through the wizard selects.
  await selectByOptionText(page, 'Map product source ERP-P-EXIST to an existing SKU', 'E2E-ERP-PRODUCT')
  // Mapping the product alias reveals that LEG-LOT-5's legacy vendor alias ERP-V-EXIST is also unmatched; map the shared supplier alias.
  await expect(page.locator('.mig-unresolved-table')).toContainText('UNKNOWN_SUPPLIER')
  await selectByOptionText(page, 'Map supplier party ERP-V-EXIST to an existing supplier', 'E2E-ERP-SUP')
  await expect(page.getByTestId('mig-recon-row-openingStockValuePaise')).toContainText('Matched')
  await expect(page.getByTestId('mig-recon-row-supplierDuesPaise')).toContainText('Matched')
  await selectByOptionText(page, 'Map customer party ERP-C-EXIST to an existing customer', '9321099603')
  await expect(page.getByTestId('mig-recon-row-customerDuesPaise')).toContainText('Matched')
  // Side-by-side opening totals now reconcile: expected == actual for stock valuation, customer dues and supplier dues.
  await expect(page.getByTestId('mig-recon-row-openingStockValuePaise')).toContainText('₹2,415.00')
  await expect(page.getByTestId('mig-recon-row-customerDuesPaise')).toContainText('₹2,700.00')
  await expect(page.getByTestId('mig-recon-row-supplierDuesPaise')).toContainText('₹13,300.00')
  await expect(page.getByTestId('mig-bills-table')).toContainText('LEG-OPEN-SUP-002')
  await expect(page.getByTestId('mig-bills-table')).toContainText('E2E ERP Existing Supplier')
  await expect(page.getByTestId('mig-bills-table')).toContainText('LEG-OPEN-CUST-002')
  await expect(page.getByTestId('mig-bills-table')).toContainText('E2E ERP Existing Customer')
  await expect(page.getByTestId('mig-bills-table')).toContainText('Customer advance')
  await expect(page.locator('.mig-blocker-list')).toContainText('PRE_MIGRATION_BACKUP_REQUIRED')
  await expect(page.locator('.mig-blocker-list')).not.toContainText('RECONCILIATION_DISCREPANCY_UNRESOLVED')

  // Step 3: pre-migration backup is required; owner creates it, confirms no-undo, then approves.
  await page.getByTestId('mig-continue-backup').click()
  await expect(page.getByTestId('mig-step-3')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('mig-backup')).toBeVisible()
  await expect(page.getByTestId('mig-approve')).toBeDisabled()
  const backupResponse = page.waitForResponse((res) => res.url().endsWith('/backup') && res.request().method() === 'POST')
  await page.getByTestId('mig-backup').click()
  expect((await backupResponse).status()).toBe(200)
  await expect(page.locator('.alert-success').filter({ hasText: 'Pre-migration backup verified' })).toBeVisible()
  await expect(page.locator('.mig-kv')).toContainText('backup-pharmacy-manual-')
  await expect(page.locator('.mig-kv')).toContainText('verified')
  await expect(page.getByTestId('mig-approve')).toBeDisabled()
  await page.locator('#mig-confirm-cutover').check()
  await expect(page.getByTestId('mig-approve')).toBeEnabled()
  const approveResponse = page.waitForResponse((res) => res.url().includes('/approve') && res.request().method() === 'POST')
  await page.getByTestId('mig-approve').click()
  expect((await approveResponse).status()).toBe(200)
  await expect(page.getByTestId('mig-report')).toBeVisible()
  await expect(page.getByTestId('mig-step-4')).toHaveAttribute('aria-selected', 'true')

  // Step 4: immutable approved cutover report with provenance, bill-level liabilities and CSV download.
  await expect(page.getByTestId('mig-report')).toContainText('Approved cutover report')
  await expect(page.getByTestId('mig-report')).toContainText('Download CSV report')
  await expect(page.getByTestId('mig-report')).toContainText('No-undo policy')
  await expect(page.getByTestId('mig-report')).toContainText('Source files, fingerprints & field mapping')
  await expect(page.getByTestId('mig-report')).toContainText('Imported opening records')
  await expect(page.getByTestId('mig-report')).toContainText('LEG-OPEN-SUP-002')
  await expect(page.getByTestId('mig-report')).toContainText('₹2,415.00')
  await expect(page.getByTestId('mig-report')).toContainText('₹13,300.00')
  await expect(page.getByTestId('mig-report')).toContainText('Demo Owner')
  await expect(page.getByTestId('mig-recon-table')).toContainText('Matched')
  await expect(page.getByTestId('mig-step-3')).toBeDisabled()
  await expect(page.locator('.mig-report')).not.toContainText('Save reconciliation')

  // Posted state: +410 base units / +₹2,415.00 opening valuation exactly once; history shows the approved cutover.
  const summaryAfter = (await apiCall<{ totals: { saleableQtyBase: number; saleableValuePaise: number } }>(page, '/inventory/summary')).body
  expect(summaryAfter.totals.saleableQtyBase).toBe(summaryBefore.totals.saleableQtyBase + 410)
  expect(summaryAfter.totals.saleableValuePaise).toBe(summaryBefore.totals.saleableValuePaise + 241500)
  const listAfter = (await apiCall<{ items: Array<{ id: string; status: string; sourceFingerprint: string }>; total: number }>(page, '/migrations?limit=20')).body
  expect(listAfter.total).toBe(1)
  expect(listAfter.items[0]).toMatchObject({ status: 'approved' })
  const migrationId = listAfter.items[0].id
  await expect(page.getByTestId('mig-report')).toContainText(listAfter.items[0].sourceFingerprint)
  const csv = await page.evaluate(async (id) => {
    const response = await fetch(`/api/migrations/${id}/report?format=csv`)
    return { status: response.status, text: await response.text() }
  }, migrationId)
  expect(csv.status).toBe(200)
  expect(csv.text).toContain('Status,APPROVED')
  expect(csv.text).toContain('Opening stock valuation')
  expect(csv.text).toContain('2415.00')
  expect(csv.text).toContain('2700.00')
  expect(csv.text).toContain('13300.00')
  expect(csv.text).toContain('LEG-OPEN-SUP-002')
  expect(csv.text).toContain('No-undo policy')
  expect(csv.text).toContain('Migration audit event')

  // Re-uploading the exact source files is rejected as a duplicate source document; no new migration/history entry is created.
  await page.getByTestId('mig-report').getByRole('button', { name: /Start another migration/ }).click()
  await expect(page.getByTestId('mig-step-1')).toHaveAttribute('aria-selected', 'true')
  for (const [dataset, filename] of files) await page.locator(`#mig-file-${dataset}`).setInputFiles(join(FIXTURE_DIR, filename))
  await page.getByTestId('mig-inspect').click()
  await expect(page.getByTestId('mig-inspect-result')).toBeVisible()
  const duplicateResponse = page.waitForResponse((res) => {
    const url = new URL(res.url())
    return res.request().method() === 'POST' && url.pathname === '/api/migrations'
  })
  await page.getByTestId('mig-stage').click()
  expect((await duplicateResponse).status()).toBe(409)
  await expect(page.locator('.alert-error')).toContainText('already cut over')
  const listFinal = (await apiCall<{ items: Array<{ id: string; status: string }>; total: number }>(page, '/migrations?limit=20')).body
  expect(listFinal.total).toBe(1)
  expect(listFinal.items[0]).toMatchObject({ id: migrationId, status: 'approved' })
  const summaryFinal = (await apiCall<{ totals: { saleableQtyBase: number; saleableValuePaise: number } }>(page, '/inventory/summary')).body
  expect(summaryFinal.totals).toEqual(summaryAfter.totals)
})
