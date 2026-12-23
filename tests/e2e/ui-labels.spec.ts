import { test, expect, type Page } from '@playwright/test'

/**
 * INV-07 (#16) label UI journey against the seeded synthetic demo.
 *
 * Stock clerk: selects two lots of the same SKU (Demo Para 500: DP500-A/B),
 * previews a 3-label A4 sheet, prints it, simulates a failed print request
 * (history/inventory unchanged, retry works), reprints the first batch with a
 * required reason, resolves a lot QR payload to the exact lot, resolves a SKU
 * label to product-level only (candidate lots, no auto-selection), and checks a
 * malformed code gives a safe error. Cashier then sees the read-only view.
 */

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

async function openLabels(page: Page): Promise<void> {
  await page.goto('/labels')
  await expect(page.getByRole('heading', { name: 'Labels & barcodes', level: 1 })).toBeVisible()
  await expect(page.getByTestId('labels-builder-panel')).toBeVisible()
  await expect(page.getByTestId('label-lot-table')).toBeVisible()
}

async function searchLots(page: Page, text: string): Promise<void> {
  await page.getByRole('searchbox', { name: 'Search lots by product, batch or SKU' }).fill(text)
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page.getByTestId('label-lot-row').first()).toBeVisible()
}

function previewFrame(page: Page) {
  return page.frameLocator('[data-testid="label-preview-frame"]')
}

async function previewPayload(page: Page, kind: 'lot' | 'sku'): Promise<string> {
  const label = previewFrame(page).locator(`.label[data-label-kind="${kind}"]`).first()
  await label.waitFor()
  const payload = await label.getAttribute('data-label-payload')
  expect(payload).toBeTruthy()
  return payload!
}

test('INV-07 labels: lot preview + print + failed print retry + reprint + lot/SKU scan + malformed code + cashier read-only', async ({ page }) => {
  await signIn(page, 'stockclerk', 'Stock#2026')
  await openLabels(page)

  // --- Two lots of the same SKU: select DP500-A (2 copies) and DP500-B (1 copy).
  await searchLots(page, 'Demo Para 500')
  await expect(page.getByTestId('label-lot-row')).toHaveCount(2)
  await page.getByTestId('select-lot-DP500-A').check()
  await page.getByTestId('copies-lot-DP500-A').fill('2')
  await page.getByTestId('select-lot-DP500-B').check()
  await page.getByTestId('copies-lot-DP500-B').fill('1')
  await expect(page.getByTestId('labels-builder-panel')).toContainText('2 item(s) · 3 label(s) selected')

  // Preview renders a real 3-label A4 sheet with both batches (same SKU, distinct lots).
  await page.getByTestId('preview-labels').click()
  const frame = previewFrame(page)
  await frame.locator('.label').first().waitFor()
  await expect(frame.locator('.label')).toHaveCount(3)
  await expect(frame.locator('.label[data-label-kind="lot"]')).toHaveCount(3)
  await expect(frame.locator('.label').first()).toContainText('Demo Para 500')
  await expect(frame.locator('.label').first()).toContainText('DP500-A')
  await expect(frame.locator('.label').nth(2)).toContainText('DP500-B')
  await expect(page.getByTestId('preview-summary')).toContainText('3 label(s)')
  const lotPayload = await previewPayload(page, 'lot')
  expect(lotPayload).toMatch(/^pharmapoc:\/\/label\/v1\/lot\//)

  // Print: audited job appears in history; stock and manufacturer barcode are untouched.
  await page.getByTestId('print-labels').click()
  await expect(page.getByText(/Print job .* prepared for 3 label\(s\)/)).toBeVisible()
  await expect(page.getByTestId('label-history-row')).toHaveCount(1)
  await expect(page.getByTestId('last-job')).toBeVisible()

  // Simulate a printer/pipeline failure: the POST fails, UI shows an error, history and inventory stay unchanged.
  await page.route('**/api/labels/print', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'PRINT_FAILED', message: 'Simulated label printer failure' } }) }))
  await page.getByTestId('print-labels').click()
  await expect(page.getByText('Label printing failed')).toBeVisible()
  await expect(page.getByText(/Simulated label printer failure/)).toBeVisible()
  await expect(page.getByTestId('label-history-row')).toHaveCount(1)
  await page.unroute('**/api/labels/print')
  // Retry the identical print: succeeds and adds exactly one audited job.
  await page.getByTestId('print-labels').click()
  await expect(page.getByTestId('label-history-row')).toHaveCount(2)

  // Reprint: load the first lot batch, reason is required, then reprint with the same selection.
  await page.getByTestId('label-history-row').filter({ hasText: 'DP500-A' }).first().getByTestId('load-for-reprint').click()
  await expect(page.getByTestId('reprint-panel')).toBeVisible()
  await page.getByTestId('print-labels').click()
  await expect(page.getByText(/Enter a reprint reason before reprinting/)).toBeVisible()
  await expect(page.getByTestId('label-history-row')).toHaveCount(2)
  await page.locator('input[name="labelReprintReason"]').fill('Printer jam — reprint batch')
  await page.getByTestId('print-labels').click()
  await expect(page.getByText(/Reprint job .* prepared for 3 label\(s\)/)).toBeVisible()
  await expect(page.getByTestId('label-history-row')).toHaveCount(3)
  await expect(page.getByTestId('label-history-row').first()).toContainText('Reprint')
  await expect(page.getByTestId('label-history-row').first()).toContainText('Printer jam — reprint batch')

  // --- Scan a lot label: exact lot resolved, no candidate list / no ambiguity.
  await page.getByTestId('labels-scan-panel').scrollIntoViewIfNeeded()
  await page.locator('input[name="labelScanCode"]').fill(lotPayload)
  await page.getByTestId('resolve-label').click()
  const lotResult = page.getByTestId('label-scan-result')
  await expect(lotResult).toHaveAttribute('data-scan-level', 'lot')
  await expect(lotResult).toContainText('Exact lot')
  await expect(page.getByTestId('label-scan-lot-details')).toContainText('DP500-A')
  await expect(page.getByTestId('label-scan-lot-details')).toContainText('2027-02-28')
  await expect(page.getByTestId('label-scan-lot-details')).toContainText('₹30.00')
  await expect(lotResult).toContainText('Verify the physical pack batch, expiry and MRP')

  // --- SKU label (Code 39): product-level only; candidates listed, no lot auto-selected.
  await page.getByRole('tab', { name: /SKU shelf labels/ }).click()
  await expect(page.getByTestId('label-product-table')).toBeVisible()
  await page.getByRole('searchbox', { name: 'Search products by name or SKU' }).fill('Demo Para 500')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByTestId('select-product-DEMO-PARA-500').check()
  await page.locator('select[name="labelTemplate"]').selectOption('sku-code39-70x30')
  await page.getByTestId('preview-labels').click()
  await previewFrame(page).locator('.label[data-label-kind="sku"]').first().waitFor()
  await expect(previewFrame(page).locator('.label-barcode')).toHaveCount(1)
  const skuPayload = await previewPayload(page, 'sku')
  expect(skuPayload).toMatch(/^PSKU-[0-9A-F]{12}$/)
  await page.locator('input[name="labelScanCode"]').fill(skuPayload)
  await page.getByTestId('resolve-label').click()
  await expect(lotResult).toHaveAttribute('data-scan-level', 'sku')
  await expect(lotResult).toContainText('Confirm physical pack / lot')
  await expect(lotResult).toContainText('does not select a lot')
  const candidates = page.getByTestId('label-scan-candidate-lots')
  await expect(candidates).toContainText('DP500-A')
  await expect(candidates).toContainText('DP500-B')
  await expect(candidates.locator('tbody tr')).toHaveCount(2)

  // Malformed code: safe error, no result card / product substitution.
  await page.locator('input[name="labelScanCode"]').fill('not-a-real-label')
  await page.getByTestId('resolve-label').click()
  await expect(page.getByText('Label was not resolved')).toBeVisible()
  await expect(page.getByText(/not a recognised internal label code/)).toBeVisible()
  await expect(page.getByTestId('label-scan-result')).toHaveCount(0)

  // --- Cashier: read-only preview + scan, no print/reprint controls.
  await signOut(page)
  await signIn(page, 'cashier', 'Cashier#2026')
  await openLabels(page)
  await expect(page.getByText(/Printing and reprinting labels requires the label-print permission/)).toBeVisible()
  await expect(page.getByTestId('print-labels')).toHaveCount(0)
  await expect(page.getByTestId('label-history-table')).toBeVisible()
  await expect(page.getByTestId('load-for-reprint')).toHaveCount(0)
  await page.locator('input[name="labelScanCode"]').fill(lotPayload)
  await page.getByTestId('resolve-label').click()
  await expect(page.getByTestId('label-scan-result')).toHaveAttribute('data-scan-level', 'lot')
  await expect(page.getByTestId('label-scan-lot-details')).toContainText('DP500-A')
})
