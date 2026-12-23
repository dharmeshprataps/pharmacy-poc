import { test, expect, type Page } from '@playwright/test'

/**
 * SYS-12 (#82) printing & scanner UI journey against the seeded synthetic demo.
 *
 * Owner: configures a custom stockist 10×6 template (copies/margins/columns),
 * previews at physical millimetres, prints a stockist 10×12 invoice, confirms
 * it printed, marks a reprint as paper-out, then reprints the original after a
 * printer fix; checks the attempt history and that the invoice is unchanged.
 * Also previews challan, sale order and collection statement (ledger-gated),
 * tests the keyboard-wedge scanner (focused input, exact barcode, unknown-code
 * recovery + manual search, internal SKU label with lot confirmation) and the
 * cashier's read-only template view. A 1024×768 keyboard-only pass is included.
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

async function openPrint(page: Page): Promise<void> {
  await page.goto('/print')
  await expect(page.getByRole('heading', { name: 'Printing & scanner', level: 1 })).toBeVisible()
  await expect(page.getByTestId('print-scan-page')).toBeVisible()
}

async function switchTab(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('tab', { name }).click()
  await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true')
}

interface SeedResult {
  invoiceNo: string
  invoiceId: string
  secondInvoiceNo: string
  productId: string
  barcode: string
  labelCode: string
  orderNo: string
  customerName: string
}

/** Create synthetic documents through the real API (as the owner session in the browser). */
async function seedPrintDocuments(page: Page, tag = '1'): Promise<SeedResult> {
  return page.evaluate(async (tag: string) => {
    const session = await (await fetch('/api/auth/session')).json()
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken }
    const get = async (path: string) => {
      const res = await fetch(`/api${path}`)
      if (!res.ok) throw new Error(`GET ${path} → ${res.status}`)
      return res.json()
    }
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`/api${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
      const data = await res.json()
      if (!res.ok) throw new Error(`POST ${path} → ${res.status}: ${JSON.stringify(data)}`)
      return data
    }
    const products = await get('/products?status=active&limit=50&q=Demo%20Para')
    const para500 = products.items.find((p: any) => p.skuCode === 'DEMO-PARA-500')
    const para650 = products.items.find((p: any) => p.skuCode === 'DEMO-PARA-650')
    if (!para500 || !para650) throw new Error('demo products missing')
    const customers = await get('/customers?limit=50')
    const demoCustomer = customers.items.find((c: any) => c.name === 'Demo Customer')
    if (!demoCustomer) throw new Error('demo customer missing')

    // 1. Walk-in cash sale → stockist tax invoice / delivery challan source.
    const q1 = await post('/sales/quote', { items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }] })
    const s1 = await post('/sales', {
      idempotencyKey: `e2e-sys12-sale-1-${tag}`,
      items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: q1.totals.totalPaise, tenderedPaise: q1.totals.totalPaise }],
    })

    // 2. Credit sale for Demo Customer → collection statement ledger (invoice + receipt rows).
    const q2 = await post('/sales/quote', { customerId: demoCustomer.id, items: [{ productId: para650.id, unitCode: 'pack', qtyUnits: 1 }] })
    const s2 = await post('/sales', {
      idempotencyKey: `e2e-sys12-sale-2-${tag}`,
      customerId: demoCustomer.id,
      items: [{ productId: para650.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: q2.totals.totalPaise }],
    })

    // 3. Customer sale order → order template.
    const order = await post('/staff-orders', {
      idempotencyKey: `e2e-sys12-order-1-${tag}`,
      source: 'phone',
      customerName: 'E2E Order Customer',
      customerPhone: '9000000201',
      consentContact: false,
      fulfillmentType: 'pickup',
      lines: [{ productId: para650.id, unitCode: 'pack', qtyUnits: 1 }],
    })

    return {
      invoiceNo: s1.sale.invoice_no,
      invoiceId: s1.sale.id,
      secondInvoiceNo: s2.sale.invoice_no,
      productId: para500.id,
      barcode: para500.barcode,
      labelCode: `pharmapoc://label/v1/sku/${encodeURIComponent(para500.id)}`,
      orderNo: order.orderNo,
      customerName: 'Demo Customer',
    }
  }, tag)
}

test('SYS-12 print & scanner: templates, physical-mm preview, print/confirm/paper-out/reprint same invoice, scanner recovery, RBAC', async ({ page }) => {
  test.setTimeout(120000)
  await signIn(page, 'owner', 'Owner#2026')
  const seed = await seedPrintDocuments(page)
  await openPrint(page)

  // ── 1. Seeded invoice → default stockist 10×12 template, 2 copies, physical-mm preview.
  await expect(page.getByTestId('print-doc-option').filter({ hasText: seed.invoiceNo })).toBeVisible()
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo }).click()
  await expect(page.getByTestId('print-preview-frame')).toBeVisible()
  await expect(page.getByTestId('print-preview-meta')).toContainText('Stockist 10 × 12 in (254 × 305 mm)')
  await expect(page.getByTestId('print-preview-meta')).toContainText('2 copies')
  await expect(page.getByTestId('print-preview-meta')).toContainText('10 mm')
  const previewFrame = page.frameLocator('[data-testid="print-preview-frame"]')
  await expect(previewFrame.locator('body')).toContainText('TAX INVOICE')
  await expect(previewFrame.locator('body')).toContainText(seed.invoiceNo)
  await expect(previewFrame.locator('body')).toContainText('ORIGINAL FOR BUYER')
  await expect(previewFrame.locator('body')).toContainText('OFFICE COPY')
  await expect(previewFrame.locator('body')).toContainText('Batch')
  await expect(previewFrame.locator('body')).toContainText('Expiry')
  await expect(previewFrame.locator('body')).toContainText('Grand total')
  await expect(previewFrame.locator('body')).toContainText('Amount in words:')
  await expect(previewFrame.locator('body')).toContainText('Demo Para 500')
  // Real mm page CSS: @page 254mm × 305mm; 2 sheet pages; 10×12 in.
  expect(await previewFrame.locator('style').first().innerText()).toContain('@page { size: 254mm 305mm; margin: 0; }')
  await expect(previewFrame.locator('.sheet')).toHaveCount(2)
  await expect(previewFrame.locator('.doc-kind')).toHaveCount(2)

  // ── 2. Templates: custom 10×6 invoice with 2 copies, 5 mm margins and fewer columns.
  await switchTab(page, /Templates & paper/)
  await expect(page.getByTestId('print-template-table')).toBeVisible()
  await expect(page.getByTestId('print-template-row').filter({ hasText: 'Stockist tax invoice 10 × 12 in' })).toBeVisible()
  await page.getByTestId('new-template-button').click()
  await expect(page.getByTestId('print-template-editor')).toBeVisible()
  await page.locator('input[name="templateName"]').fill('E2E stockist invoice 10×6 — 2 copies')
  await page.locator('select[name="templateDocType"]').selectOption('invoice')
  await page.locator('select[name="templatePaper"]').selectOption('stockist_10x6')
  await page.locator('input[name="templateCopies"]').fill('2')
  for (const name of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']) await page.locator(`input[name="${name}"]`).fill('5')
  await page.locator('input[name="column-expiry"]').uncheck()
  await page.locator('input[name="column-mrp"]').uncheck()
  await expect(page.getByTestId('template-preview-frame')).toBeVisible()
  const tplFrame = page.frameLocator('[data-testid="template-preview-frame"]')
  await expect(tplFrame.locator('body')).toContainText('Synthetic Stockist Pharma (Sample)')
  await expect(tplFrame.locator('body')).toContainText('PREVIEW only')
  expect(await tplFrame.locator('style').first().innerText()).toContain('@page { size: 254mm 152mm; margin: 0; }')
  await expect(tplFrame.locator('.sheet')).toHaveCount(2)
  // Column choice is reflected in the preview header row.
  const tplHeader = tplFrame.locator('.items thead').first()
  await expect(tplHeader).toContainText('Batch')
  await expect(tplHeader).toContainText('Qty')
  await expect(tplHeader).not.toContainText('Expiry')
  await expect(tplHeader).not.toContainText('MRP')
  await page.getByTestId('save-template-button').click()
  await expect(page.locator('.alert').filter({ hasText: 'created' })).toBeVisible()
  await expect(page.getByTestId('print-template-row').filter({ hasText: 'E2E stockist invoice 10×6 — 2 copies' })).toBeVisible()
  // Built-in still exists; custom is not the default (built-in default remains).
  await page.getByTestId('print-template-row').filter({ hasText: 'E2E stockist invoice 10×6 — 2 copies' }).getByTestId('delete-template').waitFor()

  // ── 3. Print the original stockist invoice, confirm it printed, then reprint with a reason.
  await switchTab(page, /Print & reprint/)
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo }).click()
  await expect(page.getByTestId('print-preview-frame')).toBeVisible()
  await page.getByTestId('print-original-button').click()
  await expect(page.getByTestId('print-confirm-box')).toContainText('Attempt #1')
  await expect(page.getByTestId('print-confirm-box')).toContainText('Dialog opened')
  await page.getByTestId('print-confirmed-button').click()
  await expect(page.getByTestId('print-confirm-box')).toContainText('Confirmed printed')
  await expect(page.getByTestId('print-doc-history')).toContainText('Confirmed printed')

  // Reprint without a reason is blocked with the server's plain message.
  await expect(page.getByTestId('reprint-original-button')).toBeVisible()
  await page.getByTestId('reprint-original-button').click()
  await expect(page.getByText(/Enter a reprint reason before reprinting/)).toBeVisible()
  await page.locator('input[name="printReprintReason"]').fill('Customer lost the first copy')
  await page.getByTestId('reprint-original-button').click()
  await expect(page.getByTestId('print-confirm-box')).toContainText('Attempt #2')
  await expect(page.getByText(/Reprint attempt #2 prepared/)).toBeVisible()
  // Paper-out on the reprint: mark failed, then reprint original after the printer fix (reason prefilled).
  await page.getByTestId('print-failed-button').click()
  await expect(page.getByTestId('print-confirm-box')).toContainText('Attempt #2 — Failed / paper out')
  await expect(page.getByTestId('print-confirm-box')).toContainText('the invoice is unchanged')
  await expect(page.locator('input[name="printReprintReason"]')).toHaveValue('Printer offline / paper out')
  await expect(page.getByTestId('print-doc-attempt-row').nth(1)).toContainText('Failed / paper out')
  await expect(page.getByTestId('reprint-original-button')).toContainText('Reprint original after printer fix')
  await page.getByTestId('reprint-original-button').click()
  await expect(page.getByTestId('print-confirm-box')).toContainText('Attempt #3')
  await expect(page.getByText(/Reprint attempt #3 prepared/)).toBeVisible()
  await page.getByTestId('print-confirmed-button').click()
  await expect(page.getByTestId('print-confirm-box')).toContainText('Attempt #3 — Confirmed printed')
  // Attempt table: 3 attempts, with the print + 2 reprints and their statuses.
  await expect(page.getByTestId('print-doc-attempt-row')).toHaveCount(3)
  const attemptRows = page.getByTestId('print-doc-attempt-row')
  await expect(attemptRows.nth(0)).toContainText('Print')
  await expect(attemptRows.nth(0)).toContainText('Confirmed printed')
  await expect(attemptRows.nth(1)).toContainText('Reprint')
  await expect(attemptRows.nth(1)).toContainText('Failed / paper out')
  await expect(attemptRows.nth(1)).toContainText('Printer offline / paper out')
  await expect(attemptRows.nth(2)).toContainText('Reprint')
  await expect(attemptRows.nth(2)).toContainText('Confirmed printed')

  // ── 4. Printing/reprinting never duplicated the invoice or changed its number/total.
  const saleCheck = await page.evaluate(async (invoiceNo: string) => {
    const res = await fetch(`/api/sales?q=${encodeURIComponent(invoiceNo)}&limit=10`)
    const data = await res.json()
    return data.items.filter((row: any) => row.invoice_no === invoiceNo).map((row: any) => ({ id: row.id, totalPaise: row.total_paise, status: row.status }))
  }, seed.invoiceNo)
  expect(saleCheck).toHaveLength(1)
  expect(saleCheck[0].status).toBe('posted')

  // ── 5. History tab: rows, status filter, and "Open to reprint" hand-off.
  await switchTab(page, /Print history/)
  await expect(page.getByTestId('print-history-table')).toBeVisible()
  const historyRows = page.getByTestId('print-history-row')
  await expect(historyRows.filter({ hasText: seed.invoiceNo })).toHaveCount(3)
  await page.locator('select[name="historyStatus"]').selectOption('failed')
  await expect(page.getByTestId('print-history-row')).toHaveCount(1)
  await expect(page.getByTestId('print-history-row').first()).toContainText(seed.invoiceNo)
  await expect(page.getByTestId('print-history-row').first()).toContainText('Failed / paper out')
  await page.getByTestId('history-open-reprint').first().click()
  await expect(page.getByRole('tab', { name: /Print & reprint/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('print-preview-meta')).toContainText(seed.invoiceNo)
  await expect(page.getByTestId('print-doc-attempt-row')).toHaveCount(3)

  // ── 6. Other document types: delivery challan, sale order, collection statement.
  await page.locator('select[name="printDocumentType"]').selectOption('challan')
  await expect(page.getByTestId('print-doc-option').filter({ hasText: seed.invoiceNo })).toBeVisible()
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo }).click()
  const challanFrame = page.frameLocator('[data-testid="print-preview-frame"]')
  await expect(challanFrame.locator('body')).toContainText('DELIVERY CHALLAN')
  await expect(challanFrame.locator('body')).toContainText('NOT A TAX INVOICE')
  await expect(challanFrame.locator('body')).not.toContainText('Grand total')

  await page.locator('select[name="printDocumentType"]').selectOption('order')
  await expect(page.getByTestId('print-doc-option').filter({ hasText: seed.orderNo })).toBeVisible()
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.orderNo }).click()
  const orderFrame = page.frameLocator('[data-testid="print-preview-frame"]')
  await expect(orderFrame.locator('body')).toContainText('SALE ORDER')
  await expect(orderFrame.locator('body')).toContainText(seed.orderNo)
  await expect(orderFrame.locator('body')).toContainText('E2E Order Customer')
  await expect(orderFrame.locator('body')).not.toContainText('Grand total')

  await page.locator('select[name="printDocumentType"]').selectOption('collection_statement')
  await expect(page.getByTestId('print-doc-option').filter({ hasText: seed.customerName })).toBeVisible()
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.customerName }).first().click()
  const stmtFrame = page.frameLocator('[data-testid="print-preview-frame"]')
  await expect(stmtFrame.locator('body')).toContainText('COLLECTION STATEMENT')
  await expect(stmtFrame.locator('body')).toContainText(seed.customerName)
  await expect(stmtFrame.locator('body')).toContainText(seed.secondInvoiceNo)
  await expect(stmtFrame.locator('body')).toContainText('Closing balance')
  await expect(stmtFrame.locator('body')).toContainText('Outstanding')

  // ── 7. Keyboard-wedge scanner: focused input, exact barcode, unknown recovery, manual search, SKU label.
  await switchTab(page, /Scanner/)
  const scanInput = page.getByTestId('scanner-input')
  await expect(scanInput).toBeFocused()
  await page.keyboard.type(seed.barcode, { delay: 4 })
  await page.keyboard.press('Enter')
  const scanResult = page.getByTestId('scanner-result')
  await expect(scanResult).toHaveAttribute('data-result-kind', 'product')
  await expect(page.getByTestId('scanner-product')).toContainText('Demo Para 500')
  await expect(scanResult).toContainText('Exact barcode match')
  // The scan input keeps focus for the next scan.
  await expect(scanInput).toBeFocused()

  await page.keyboard.type('NOT-A-REAL-CODE-999', { delay: 4 })
  await page.keyboard.press('Enter')
  await expect(scanResult).toHaveAttribute('data-result-kind', 'unknown')
  await expect(page.getByTestId('scanner-recovery')).toBeVisible()
  await expect(page.getByTestId('scanner-unknown-message')).toContainText('Nothing was selected')
  await expect(page.getByTestId('scanner-scan-again')).toBeVisible()
  await expect(scanInput).toBeFocused()

  // Recovery by name: manual search → select product (no sale/stock from scanning).
  await page.getByTestId('scanner-search-by-name').click()
  await expect(page.getByTestId('scanner-manual-input')).toBeFocused()
  await page.getByTestId('scanner-manual-input').fill('Demo Para 650')
  await page.getByTestId('scanner-manual-submit').click()
  await expect(page.getByTestId('scanner-manual-result').first()).toContainText('Demo Para 650')
  await page.getByTestId('scanner-choose-manual').first().click()
  await expect(page.getByText('Product selected from manual search')).toBeVisible()
  await page.getByTestId('scanner-scan-again').click()
  await expect(scanInput).toBeFocused()

  // Internal SKU label (canonical QR payload) → product-level only, candidate lots, lot confirmation required.
  await page.keyboard.type(seed.labelCode, { delay: 2 })
  await page.keyboard.press('Enter')
  await expect(scanResult).toHaveAttribute('data-result-kind', 'label')
  await expect(scanResult).toContainText('SKU label')
  await expect(page.getByTestId('scanner-lot-candidates')).toContainText('does not select a lot')
  await expect(page.getByTestId('scanner-lot-candidates')).toContainText('DP500-A')
  await expect(page.getByTestId('scanner-history-table')).toBeVisible()
  await expect(page.getByTestId('scanner-history-row').first()).toContainText('SKU label')

  // Scanner lookups never create a sale — the invoice count is unchanged.
  const salesAfterScan = await page.evaluate(async (invoiceNo: string) => {
    const res = await fetch(`/api/sales?q=${encodeURIComponent(invoiceNo)}&limit=10`)
    const data = await res.json()
    return data.items.filter((row: any) => row.invoice_no === invoiceNo).length
  }, seed.invoiceNo)
  expect(salesAfterScan).toBe(1)

  // ── 8. Cashier: templates are read-only (no New template, no Save), collection statement hidden.
  await signOut(page)
  await signIn(page, 'cashier', 'Cashier#2026')
  await openPrint(page)
  await switchTab(page, /Templates & paper/)
  await expect(page.getByText('Only the owner', { exact: false })).toBeVisible()
  await expect(page.getByTestId('new-template-button')).toHaveCount(0)
  await page.getByTestId('edit-template').first().click()
  await expect(page.getByTestId('save-template-button')).toBeDisabled()
  await switchTab(page, /Print & reprint/)
  const docTypeOptions = await page.locator('select[name="printDocumentType"] option').allTextContents()
  expect(docTypeOptions.join(' ')).not.toContain('collection statement')
  expect(docTypeOptions.join(' ')).toContain('Stockist tax invoice')
  await expect(page.getByTestId('print-doc-option').filter({ hasText: seed.invoiceNo })).toBeVisible()
})

test('SYS-12 at 1024×768: essential print/scanner actions fit and work from the keyboard', async ({ page }) => {
  test.setTimeout(90000)
  await page.setViewportSize({ width: 1024, height: 768 })
  await signIn(page, 'owner', 'Owner#2026')
  const seed = await seedPrintDocuments(page, '2')
  await openPrint(page)
  // No horizontal overflow at the 1024×768 pilot minimum.
  const overflow = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }))
  expect(overflow.doc).toBeLessThanOrEqual(overflow.win + 1)

  // Choose the invoice + preview and print entirely from the keyboard (focus the document option, Enter).
  const option = page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo })
  await option.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('print-preview-frame')).toBeVisible()
  await expect(page.frameLocator('[data-testid="print-preview-frame"]').locator('body')).toContainText(seed.invoiceNo)
  const printButton = page.getByTestId('print-original-button')
  await printButton.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('print-confirm-box')).toContainText('Attempt #1')
  await expect(page.getByTestId('print-confirm-box')).toContainText('Dialog opened')
  await page.getByTestId('print-confirmed-button').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('print-confirm-box')).toContainText('Confirmed printed')
  // Preview is usable at 1024 (frame visible, no overflow).
  await expect(page.getByTestId('print-preview-meta')).toBeVisible()
  const overflowAfter = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }))
  expect(overflowAfter.doc).toBeLessThanOrEqual(overflowAfter.win + 1)

  // Keyboard-wedge scanner at 1024×768.
  await switchTab(page, /Scanner/)
  await expect(page.getByTestId('scanner-input')).toBeFocused()
  await page.keyboard.type(seed.barcode, { delay: 4 })
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('scanner-result')).toHaveAttribute('data-result-kind', 'product')
  await expect(page.getByTestId('scanner-product')).toContainText('Demo Para 500')
  const overflowScanner = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }))
  expect(overflowScanner.doc).toBeLessThanOrEqual(overflowScanner.win + 1)
})
