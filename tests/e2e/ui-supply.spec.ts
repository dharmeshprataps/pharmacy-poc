import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'

/**
 * UI E2E for the connected receiving + scanner screens (task-35).
 *
 * The suite runs against the seeded demo server started by playwright.config.ts
 * (fresh `.e2e-data` per run). Tests in this file run in order and build on the
 * records created by the real UI/API journey: a posted manual purchase, a
 * stock-clerk draft posted by the owner, a no-open-shift cash purchase, an OCR
 * scan package imported from the synthetic fixture and turned into a draft.
 */

const CLEAN_OCR_ID = 'ocr-e2e-supply-0001'

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), / })).toBeVisible()
}

/** Call a JSON API as the currently signed-in browser session (CSRF included). */
async function apiGet(page: Page, path: string): Promise<{ status: number; body: any }> {
  return page.evaluate(async (target) => {
    const response = await fetch(`/api${target}`)
    return { status: response.status, body: await response.json() }
  }, path)
}

async function apiPost(page: Page, path: string, body: unknown): Promise<{ status: number; body: any }> {
  return page.evaluate(
    async ({ target, payload }) => {
      const session = await (await fetch('/api/auth/session')).json()
      const response = await fetch(`/api${target}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: JSON.stringify(payload),
      })
      return { status: response.status, body: await response.json() }
    },
    { target: path, payload: body },
  )
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

/** Fill the one-line manual purchase draft form and save it. Returns after the draft detail renders. */
async function createManualDraft(
  page: Page,
  options: {
    supplierLabel: string
    invoiceNo: string
    productName: string
    batchNo: string
    expiryDate: string
    qty: string
    ptr: string
    mrp: string
    declaredTotal?: string
    paymentMode?: 'credit' | 'cash'
  },
): Promise<void> {
  await page.getByRole('button', { name: /New purchase draft/ }).first().click()
  await expect(page.getByRole('heading', { name: 'New purchase draft' })).toBeVisible()
  await page.locator('#purchase-supplier').selectOption({ label: options.supplierLabel })
  await page.locator('input[name="purchaseInvoiceNo"]').fill(options.invoiceNo)
  if (options.paymentMode === 'cash') {
    await page.locator('#purchase-payment-mode').selectOption('cash')
  }
  if (options.declaredTotal !== undefined) {
    await page.locator('input[name="purchaseDeclaredTotal"]').fill(options.declaredTotal)
  }
  await page.locator('input[name="line-0-search"]').fill(options.productName)
  const result = page.locator('.supply-product-result').filter({ hasText: options.productName }).first()
  await expect(result).toBeVisible()
  await result.click()
  await expect(page.locator('input[name="line-0-batch"]')).toBeVisible()
  await expect(page.locator('input[name="line-0-mrp"]')).not.toHaveValue('')
  await page.locator('input[name="line-0-batch"]').fill(options.batchNo)
  await page.locator('input[name="line-0-expiry"]').fill(options.expiryDate)
  await page.locator('input[name="line-0-qty"]').fill(options.qty)
  await page.locator('input[name="line-0-ptr"]').fill(options.ptr)
  await page.locator('input[name="line-0-mrp"]').fill(options.mrp)
  await page.getByRole('button', { name: /Save purchase draft/ }).click()
  await expect(page.getByText(/Purchase draft .* saved\./)).toBeVisible()
}

test.describe('UI supply — receiving + scanner', () => {
  test('owner creates a manual purchase draft, reconciles it, posts it, and the posted bill persists with lots and a payable', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toBeVisible()

    // Honest empty state before any purchase exists (fresh seeded DB).
    await expect(page.getByText('No purchase bills yet.')).toBeVisible()
    await expect(page.getByRole('button', { name: /New purchase draft/ }).first()).toBeVisible()

    await createManualDraft(page, {
      supplierLabel: 'Demo Distributors (SUP-01)',
      invoiceNo: 'E2E-PUR-001',
      productName: 'Demo Para 500',
      batchNo: 'E2E-B1',
      expiryDate: '2027-12-31',
      qty: '2',
      ptr: '24.00',
      mrp: '30.00',
      declaredTotal: '53.76',
    })

    // Draft detail: header, declared-total reconciliation, validation pass and posting control.
    await expect(page.getByRole('heading', { name: /Invoice E2E-PUR-001/ })).toBeVisible()
    await expect(page.getByText('Declared total matches')).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await expect(page.getByText('Landed', { exact: false }).first()).toBeVisible()

    // Posting is a two-step confirmation and cannot be triggered by the first click alone.
    await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
    await expect(page.getByRole('button', { name: /Yes, post purchase/ })).toBeVisible()
    await expect(page.getByText('Confirm posting E2E-PUR-001?')).toBeVisible()
    await page.getByRole('button', { name: /Yes, post purchase/ }).click()

    await expect(page.getByText(/Purchase E2E-PUR-001 posted\./)).toBeVisible()
    await expect(page.getByRole('heading', { name: /Invoice E2E-PUR-001/ })).toBeVisible()
    await expect(page.getByText('What posting recorded')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Post purchase', exact: true })).toHaveCount(0)

    // The posted snapshot shows the created lot and the supplier ledger entry.
    await expect(page.locator('table').filter({ hasText: 'E2E-B1' }).first()).toBeVisible()
    await expect(page.getByText('Supplier ledger & payments')).toBeVisible()

    const list = await apiGet(page, '/purchases?q=E2E-PUR-001')
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(1)
    const posted = list.body.items[0]
    expect(posted.status).toBe('posted')
    expect(posted.total_paise).toBe(5376)
    expect(posted.declared_total_paise).toBe(5376)

    const detail = await apiGet(page, `/purchases/${posted.id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.lots).toHaveLength(1)
    expect(detail.body.lots[0]).toMatchObject({ batch_no: 'E2E-B1', received_base_qty: 20 })
    expect(detail.body.ledgerEntries.some((entry: { amount_paise: number }) => entry.amount_paise === 5376)).toBe(true)

    // Back to the list: row, search, status filter and persistence across reload.
    await page.getByRole('button', { name: 'All purchases' }).click()
    await expect(page.getByRole('heading', { name: 'Purchase bills' })).toBeVisible()
    await expect(page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-PUR-001' })).toHaveCount(1)

    await page.locator('input[name="purchaseSearch"]').fill('E2E-PUR-001')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-PUR-001' })).toHaveCount(1)

    await page.locator('select[name="purchaseStatusFilter"]').selectOption('draft')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.getByText('No purchase bills match these filters.')).toBeVisible()

    await page.getByRole('button', { name: 'Clear filters' }).first().click()
    await expect(page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-PUR-001' })).toHaveCount(1)

    await page.reload()
    await expect(page.getByRole('heading', { name: 'Purchase bills' })).toBeVisible()
    await page.locator('input[name="purchaseSearch"]').fill('E2E-PUR-001')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-PUR-001' }).getByRole('button', { name: /Open/ }).click()
    await expect(page.getByRole('heading', { name: /Invoice E2E-PUR-001/ })).toBeVisible()
    await expect(page.getByText('What posting recorded')).toBeVisible()
  })

  test('stock clerk prepares and validates a draft but cannot post; the owner posts the same draft', async ({ page }) => {
    await signIn(page, 'stockclerk', 'Stock#2026')
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toBeVisible()
    await expect(page.getByText('Draft preparation without posting')).toBeVisible()

    await createManualDraft(page, {
      supplierLabel: 'Sample Pharma Agencies (SUP-02)',
      invoiceNo: 'E2E-CLERK-001',
      productName: 'Demo Para 650',
      batchNo: 'E2E-C2',
      expiryDate: '2027-11-30',
      qty: '1',
      ptr: '26.00',
      mrp: '36.00',
    })

    await expect(page.getByRole('heading', { name: /Invoice E2E-CLERK-001/ })).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await expect(page.getByText('Posting requires the purchase.post permission (owner)')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Post purchase', exact: true })).toHaveCount(0)
    await expect(page.getByText('Read-only for your role')).toBeVisible()

    // A stock clerk may still re-run validation and the draft result stays valid.
    await page.getByRole('button', { name: /Validate draft/ }).click()
    await expect(page.getByText('Draft re-validated against the current catalogue, supplier, pack units and business date.')).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()

    // The owner signs in on a new session and posts the clerk's draft.
    await page.context().clearCookies()
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/receiving')
    const draftRow = page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-CLERK-001' })
    await expect(draftRow).toHaveCount(1)
    await expect(draftRow).toContainText('Draft')
    await draftRow.getByRole('button', { name: /Open/ }).click()
    await expect(page.getByRole('heading', { name: /Invoice E2E-CLERK-001/ })).toBeVisible()
    await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
    await page.getByRole('button', { name: /Yes, post purchase/ }).click()
    await expect(page.getByText(/Purchase E2E-CLERK-001 posted\./)).toBeVisible()
    await expect(page.locator('.supply-detail-head .status-pill').first()).toHaveText('Posted')
  })

  test('a cash purchase without an open shift is blocked with an honest NO_OPEN_SHIFT message, then posts after the shift is opened', async ({ page, request }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toBeVisible()

    let shiftClosed = false
    try {
      // Close the seeded shift through the real finance API.
      const current = await apiGet(page, '/shifts/current')
      expect(current.status).toBe(200)
      expect(current.body.shift).toBeTruthy()
      const closed = await apiPost(page, `/shifts/${current.body.shift.id}/close`, {
        countedCashPaise: current.body.expectedCashPaise,
        idempotencyKey: `e2e-close-${Date.now()}`,
      })
      expect(closed.status).toBe(200)
      shiftClosed = true

      // Prepare a cash purchase draft through the real purchasing API.
      const supplierLookup = await apiGet(page, '/suppliers?q=SUP-01')
      const supplierId = supplierLookup.body.items[0].id
      const productLookup = await apiGet(page, '/products?q=Demo%20Para%20500')
      const product = productLookup.body.items.find((item: { skuCode: string }) => item.skuCode === 'DEMO-PARA-500')
      expect(product).toBeTruthy()
      const created = await apiPost(page, '/purchases', {
        supplierId,
        invoiceNo: 'E2E-CASH-001',
        invoiceDate: '2026-12-22',
        paymentMode: 'cash',
        lines: [
          {
            productId: product.id,
            productNameText: 'Demo Para 500',
            batchNo: 'E2E-CASH-B1',
            expiryDate: '2027-12-31',
            expiryPrecision: 'day',
            qtyUnits: 1,
            unitCode: 'pack',
            ptrPaise: 2400,
            mrpPaise: 3000,
            taxRateBp: 1200,
          },
        ],
      })
      expect(created.status).toBe(200)
      expect(created.body.purchase.status).toBe('draft')
      const cashPurchaseId = created.body.purchase.id

      await page.reload()
      const cashRow = page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-CASH-001' })
      await expect(cashRow).toHaveCount(1)
      await cashRow.getByRole('button', { name: /Open/ }).click()
      await expect(page.getByRole('heading', { name: /Invoice E2E-CASH-001/ })).toBeVisible()
      await expect(page.getByText('Cash purchase')).toBeVisible()
      await expect(page.getByText('Needs an open shift to post')).toBeVisible()

      await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
      await page.getByRole('button', { name: /Yes, post purchase/ }).click()

      // Clear, ledger-aware error state with no posting side effects.
      await expect(page.getByText('Open a cash shift before posting this cash purchase')).toBeVisible()
      await expect(page.getByText(/Nothing was posted and no stock or payable was recorded/)).toBeVisible()
      await expect(page.getByRole('button', { name: /Open Daily close/ })).toBeVisible()
      await expect(page.locator('.supply-detail-head .status-pill').first()).toHaveText('Draft')
      const afterBlocked = await apiGet(page, `/purchases/${cashPurchaseId}`)
      expect(afterBlocked.body.purchase.status).toBe('draft')
      expect(afterBlocked.body.lots).toHaveLength(0)
      expect(afterBlocked.body.ledgerEntries).toHaveLength(0)

      // Open a fresh shift, then retry the same posting from the draft.
      const reopened = await apiPost(page, '/shifts/open', { openingCashPaise: 200000, idempotencyKey: `e2e-open-${Date.now()}` })
      expect(reopened.status).toBe(200)
      shiftClosed = false

      await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
      await page.getByRole('button', { name: /Yes, post purchase/ }).click()
      await expect(page.getByText(/Purchase E2E-CASH-001 posted\./)).toBeVisible()
      await expect(page.locator('.supply-detail-head .status-pill').first()).toHaveText('Posted')

      const afterPost = await apiGet(page, `/purchases/${cashPurchaseId}`)
      expect(afterPost.body.purchase.status).toBe('posted')
      expect(afterPost.body.lots).toHaveLength(1)
      expect(afterPost.body.ledgerEntries.length).toBeGreaterThan(0)
      expect(afterPost.body.payments.length).toBeGreaterThan(0)
    } finally {
      // Never leak a closed shift into later tests/runs.
      const current = await apiGet(page, '/shifts/current')
      if (current.body.shift === null) {
        const reopened = await apiPost(page, '/shifts/open', { openingCashPaise: 200000, idempotencyKey: `e2e-reopen-finally-${Date.now()}` })
        expect(reopened.status).toBe(200)
      }
      void request
    }
  })

  test('owner pairs a device, revokes it, reviews a parsed OCR scan with evidence/confidence, and creates a linked purchase draft', async ({ page, request }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/scanner')
    await expect(page.getByRole('heading', { name: 'Android invoice scanner', exact: true })).toBeVisible()

    // The web screen never pretends to capture; the empty state explains the separate Android app.
    await expect(page.getByText('Capture happens in the separate Android app')).toBeVisible()
    await expect(page.getByText('No scan packages have arrived yet.')).toBeVisible()

    // --- pairing code -> pair through the public device endpoint -> device listed ---
    await page.getByRole('tab', { name: /Devices & pairing/ }).click()
    await expect(page.getByRole('heading', { name: 'Pair a shop Android phone' })).toBeVisible()
    await page.getByRole('button', { name: /Generate pairing code/ }).click()
    const codeEl = page.getByTestId('pairing-code')
    await expect(codeEl).toBeVisible()
    const code = (await codeEl.innerText()).trim()
    expect(code).toMatch(/^[A-Z2-9]{8}$/)
    await expect(page.getByText(/Valid for/)).toBeVisible()
    await expect(page.getByText(/single use/)).toBeVisible()

    const paired = await request.post('/api/devices/pair', { data: { code, name: 'E2E Android Phone' } })
    expect(paired.status()).toBe(200)
    const pairedBody = await paired.json()
    expect(pairedBody.deviceId).toBeTruthy()

    await page.getByRole('button', { name: 'Refresh devices', exact: true }).click()
    const device = page.locator('.supply-device').filter({ hasText: 'E2E Android Phone' })
    await expect(device).toBeVisible()
    await expect(device).toContainText('Active')
    await expect(device).toContainText('no uploads yet')

    // Revoking needs an explicit confirmation and is recorded.
    await device.getByRole('button', { name: 'Revoke', exact: true }).click()
    await page.getByRole('button', { name: 'Confirm revoke' }).click()
    await expect(page.getByText(/Device revoked\./)).toBeVisible()
    const revokedDevice = page.locator('.supply-device').filter({ hasText: 'E2E Android Phone' })
    await expect(revokedDevice).toContainText('Revoked')
    const devicesApi = await apiGet(page, '/devices')
    expect(devicesApi.body.items.find((item: { id: string }) => item.id === pairedBody.deviceId).active).toBe(false)

    // --- import a synthetic OCR package over the real USB/local import endpoint ---
    const scan = JSON.parse(readFileSync(new URL('../fixtures/ocr/synthetic-a.json', import.meta.url), 'utf8'))
    scan.scanId = CLEAN_OCR_ID
    const imported = await apiPost(page, '/ocr/import', scan)
    expect(imported.status).toBe(200)
    expect(imported.body).toMatchObject({ scanId: CLEAN_OCR_ID, status: 'parsed', rowCount: 2 })

    await page.getByRole('tab', { name: /Scan packages/ }).click()
    await page.getByRole('button', { name: /Refresh scans/ }).click()
    const scanRow = page.locator('.supply-scan-table tbody tr').filter({ hasText: CLEAN_OCR_ID })
    await expect(scanRow).toHaveCount(1)
    await expect(scanRow).toContainText('Parsed · needs review')
    await scanRow.getByRole('button', { name: /Review/ }).click()

    // --- parsed scan detail: header reconciliation, rows, confidence and evidence ---
    await expect(page.locator('.supply-mono-title')).toHaveText(CLEAN_OCR_ID)
    await expect(page.getByRole('heading', { name: 'Parsed invoice rows' })).toBeVisible()
    await expect(page.locator('.supply-scan-row')).toHaveCount(2)
    await expect(page.locator('.supply-scan-row').first()).toContainText('Demo Para 500')
    await expect(page.locator('.supply-scan-row').first()).toContainText('Confidence 96%')
    await expect(page.getByText('Matches the declared total')).toBeVisible()
    await expect(page.getByText('DP500-A').first()).toBeVisible()

    const evidence = page.locator('.supply-evidence').first()
    await evidence.locator('summary').click()
    await expect(evidence.getByText('Observed text')).toBeVisible()
    await expect(evidence.getByText('DP500-A').first()).toBeVisible()
    await expect(evidence.getByText('96%').first()).toBeVisible()

    // Privacy: the list/detail API and the rendered page expose no raw image/base64.
    const scanDetailApi = await apiGet(page, `/ocr/scans/${CLEAN_OCR_ID}`)
    expect(scanDetailApi.status).toBe(200)
    expect(JSON.stringify(scanDetailApi.body)).not.toContain('imageBase64')
    expect(JSON.stringify(scanDetailApi.body)).not.toContain(scan.imageBase64)
    const rendered = await page.locator('body').innerText()
    expect(rendered).not.toContain('imageBase64')
    expect(rendered).not.toContain(scan.imageBase64)
    await expect(page.getByText(/not rendered on this screen/)).toBeVisible()

    // --- create a draft from the parsed scan; rows map through the catalogue ---
    await page.locator('select[name="scanSupplierOverride"]').scrollIntoViewIfNeeded()
    await expect(page.locator('input[name="draftInvoiceNo"]')).toHaveValue('DD/2026/0042')
    await page.getByRole('button', { name: 'Create purchase draft', exact: true }).click()
    await expect(page.getByText('Purchase draft created', { exact: true })).toBeVisible()
    await expect(page.getByText(/2 of 2 row\(s\) matched a catalogue product/)).toBeVisible()
    await expect(page.locator('.supply-mapping-result tbody tr')).toHaveCount(2)
    await expect(page.locator('.supply-mapping-result')).toContainText('matched')

    // Follow the link into the created purchase detail on the receiving screen.
    await page.getByRole('button', { name: /Open purchase draft/ }).first().click()
    await expect(page).toHaveURL(/\/receiving$/)
    await expect(page.getByRole('heading', { name: /Invoice DD\/2026\/0042/ })).toBeVisible()
    await expect(page.getByText('Created from OCR scan', { exact: true })).toBeVisible()
    await expect(page.getByText('View source scan')).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await expect(page.getByText('OCR row 1 · matched')).toBeVisible()

    // The scan is now marked draft_created and still links back to the same draft.
    await page.goto('/scanner')
    await page.getByRole('button', { name: /Refresh scans/ }).click()
    const draftedRow = page.locator('.supply-scan-table tbody tr').filter({ hasText: CLEAN_OCR_ID })
    await expect(draftedRow).toContainText('Draft created')
    await expect(draftedRow.getByRole('button', { name: 'Open draft' })).toBeVisible()
    await draftedRow.getByRole('button', { name: /Review/ }).click()
    await expect(page.getByText('A purchase draft was already created from this scan')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toHaveCount(0)

    // Leave a second, still-parsed scan for the cashier read-only checks below.
    const scanB = JSON.parse(readFileSync(new URL('../fixtures/ocr/synthetic-b.json', import.meta.url), 'utf8'))
    scanB.scanId = 'ocr-e2e-supply-0002'
    const importedB = await apiPost(page, '/ocr/import', scanB)
    expect(importedB.status).toBe(200)
    expect(importedB.body).toMatchObject({ scanId: 'ocr-e2e-supply-0002', status: 'parsed', rowCount: 3 })
  })

  test('cashier gets honest read-only scanner states, cannot open receiving, and the screens hold at 1024×768', async ({ page, browser }) => {
    await signIn(page, 'cashier', 'Cashier#2026')

    // Cashier has ocr.review but no purchase.manage / device.manage.
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.goto('/scanner')
    await expect(page.getByRole('heading', { name: 'Android invoice scanner', exact: true })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)

    // The drafted scan offers no draft-opening link to a role that cannot read purchases.
    const draftedRow = page.locator('.supply-scan-table tbody tr').filter({ hasText: CLEAN_OCR_ID })
    await expect(draftedRow).toHaveCount(1)
    await expect(draftedRow.getByRole('button', { name: 'Open draft' })).toHaveCount(0)

    // A still-parsed scan shows OCR rows but an honest read-only create-draft state.
    const scanRow = page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-e2e-supply-0002' })
    await expect(scanRow).toHaveCount(1)
    await expect(scanRow).toContainText('Parsed · needs review')
    await scanRow.getByRole('button', { name: /Review/ }).click()
    await expect(page.locator('.supply-mono-title')).toHaveText('ocr-e2e-supply-0002')
    await expect(page.getByRole('heading', { name: 'Parsed invoice rows' })).toBeVisible()
    await expect(page.getByText('Creating a draft requires purchase.manage')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toHaveCount(0)
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.getByRole('tab', { name: /Devices & pairing/ }).click()
    await expect(page.getByText('Device pairing requires device.manage')).toBeVisible()
    await expect(page.getByRole('button', { name: /Generate pairing code/ })).toHaveCount(0)
    expect(await noHorizontalOverflow(page)).toBe(true)

    // Cashier cannot open the purchase list at all.
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toHaveCount(0)

    // 1024×768 check on the receiving list + a posted detail as owner.
    const ownerContext = await browser.newContext({ viewport: { width: 1024, height: 768 } })
    const ownerPage = await ownerContext.newPage()
    try {
      await signIn(ownerPage, 'owner', 'Owner#2026')
      await ownerPage.goto('/receiving')
      await expect(ownerPage.getByRole('heading', { name: 'Purchase bills' })).toBeVisible()
      expect(await noHorizontalOverflow(ownerPage)).toBe(true)
      const postedRow = ownerPage.locator('.supply-purchase-table tbody tr').filter({ hasText: 'E2E-PUR-001' })
      await expect(postedRow).toHaveCount(1)
      await postedRow.getByRole('button', { name: /Open/ }).click()
      await expect(ownerPage.getByRole('heading', { name: /Invoice E2E-PUR-001/ })).toBeVisible()
      expect(await noHorizontalOverflow(ownerPage)).toBe(true)
    } finally {
      await ownerContext.close()
    }
  })
})
