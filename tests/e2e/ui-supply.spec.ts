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
  await expect(page.locator('.app-shell')).toBeVisible()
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
    // The shared e2e DB may already hold scans from an earlier spec (e.g. the PUR-08
    // desktop-fallback journey runs alphabetically before this file), so only assert
    // the zero-scan empty state when the list is genuinely empty instead of assuming a
    // globally empty DB. The rest of this test filters rows by its own unique scan IDs.
    await page.locator('.supply-empty, .supply-scan-table').first().waitFor()
    if ((await page.locator('.supply-scan-table tbody tr').count()) === 0) {
      await expect(page.getByText('No scan packages have arrived yet.')).toBeVisible()
    } else {
      await expect(page.locator('.supply-scan-table tbody tr').first()).toBeVisible()
    }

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

    // --- review workspace: source photo, editable rows, mapping status, confidence and evidence ---
    await expect(page.locator('.supply-mono-title')).toHaveText(CLEAN_OCR_ID)
    await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible()
    await expect(page.locator('.supply-scan-row')).toHaveCount(2)
    await expect(page.locator('.supply-scan-row').first()).toContainText('Demo Para 500')
    await expect(page.locator('.supply-scan-row').first()).toContainText('Confidence 96%')
    await expect(page.getByText('Matches the declared total')).toBeVisible()
    await expect(page.getByText('DP500-A').first()).toBeVisible()
    await expect(page.locator('.ocrw-source-img')).toBeVisible()
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
    await expect(page.getByTestId('row-outcome-2')).toContainText('Matched')
    // Draft creation is blocked until every row is explicitly verified and the final confirmation is ticked.
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toBeDisabled()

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

    // --- create a draft from the reviewed scan; rows map through the catalogue ---
    await page.locator('select[name="scanSupplierOverride"]').scrollIntoViewIfNeeded()
    await expect(page.locator('input[name="draftInvoiceNo"]')).toHaveValue('DD/2026/0042')
    await page.getByRole('button', { name: /Confirm all reviewed rows/ }).click()
    await page.locator('input[name="ocrConfirmReview"]').check()
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toBeEnabled()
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


  test('keyboard-driven multi-line purchase grid: Enter/Shift+Enter navigation, add/duplicate row, live source-vs-computed totals, inline error jump, save and post once', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toBeVisible()
    await page.getByRole('button', { name: /New purchase draft/ }).first().click()
    await expect(page.getByRole('heading', { name: 'New purchase draft' })).toBeVisible()

    // Primary input autofocus: supplier select is focused on entry.
    await expect(page.locator('#purchase-supplier')).toBeFocused()
    const startedAt = Date.now()

    // Header via keyboard: supplier -> invoice no -> invoice date.
    await page.locator('#purchase-supplier').selectOption({ label: 'Demo Distributors (SUP-01)' })
    await page.locator('#purchase-supplier').press('Enter')
    await expect(page.locator('input[name="purchaseInvoiceNo"]')).toBeFocused()
    await page.keyboard.type('KBD-001')
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="purchaseInvoiceDate"]')).toBeFocused()

    // Line 1: indexed medicine lookup, Enter selects the match and moves to Batch.
    await page.locator('input[name="line-0-search"]').fill('Demo Para 500')
    await page.locator('.supply-product-result').filter({ hasText: 'Demo Para 500' }).first().waitFor()
    await page.locator('input[name="line-0-search"]').press('Enter')
    await expect(page.locator('input[name="line-0-batch"]')).toBeFocused()
    await page.keyboard.type('KBD-B1')
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="line-0-expiry"]')).toBeFocused()
    // Shift+Enter moves back to the previous cell (Batch); Enter moves forward again.
    await page.keyboard.press('Shift+Enter')
    await expect(page.locator('input[name="line-0-batch"]')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="line-0-expiry"]')).toBeFocused()
    await page.locator('input[name="line-0-expiry"]').fill('2027-12-31')
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="line-0-qty"]')).toBeFocused()
    // Prefilled/numeric cells are replaced (not appended) then Enter moves on.
    await page.locator('input[name="line-0-qty"]').fill('2')
    await page.keyboard.press('Enter') // free
    await expect(page.locator('input[name="line-0-free"]')).toBeFocused()
    await page.locator('input[name="line-0-free"]').fill('0')
    await page.keyboard.press('Enter') // accepted (auto-synced with billed qty)
    await expect(page.locator('input[name="line-0-accepted"]')).toBeFocused()
    await expect(page.locator('input[name="line-0-accepted"]')).toHaveValue('2')
    await page.keyboard.press('Enter') // rejected
    await expect(page.locator('input[name="line-0-rejected"]')).toBeFocused()
    await page.keyboard.press('Enter') // short
    await expect(page.locator('input[name="line-0-short"]')).toBeFocused()
    await page.keyboard.press('Enter') // unit
    await expect(page.locator('select[name="line-0-unit"]')).toBeFocused()
    await page.keyboard.press('Enter') // PTR
    await expect(page.locator('input[name="line-0-ptr"]')).toBeFocused()
    await page.keyboard.type('24.00')
    await page.keyboard.press('Enter') // MRP (prefilled from the catalogue pack MRP)
    await expect(page.locator('input[name="line-0-mrp"]')).toBeFocused()
    await page.locator('input[name="line-0-mrp"]').fill('30.00')
    await page.keyboard.press('Enter') // GST (prefilled 12)
    await expect(page.locator('input[name="line-0-tax"]')).toBeFocused()
    await page.keyboard.press('Enter') // HSN (prefilled 30049099)
    await expect(page.locator('input[name="line-0-hsn"]')).toBeFocused()
    await page.keyboard.press('Enter') // discount (prefilled 0.00)
    await expect(page.locator('input[name="line-0-discount"]')).toBeFocused()
    await page.keyboard.press('Enter') // Enter on the last cell adds a new row and focuses its medicine lookup
    // Enter in the last cell adds a new row and focuses its medicine lookup.
    await expect(page.locator('input[name="line-1-search"]')).toBeFocused()

    // Line 2 via keyboard, then Enter at the last cell would add a third row: remove that spare row.
    await page.keyboard.type('Demo Para 650')
    await page.locator('.supply-product-result').filter({ hasText: 'Demo Para 650' }).first().waitFor()
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="line-1-batch"]')).toBeFocused()
    await page.keyboard.type('KBD-B2')
    await page.keyboard.press('Enter')
    await page.locator('input[name="line-1-expiry"]').fill('2027-11-30')
    await page.keyboard.press('Enter')
    await page.locator('input[name="line-1-qty"]').fill('1')
    await page.keyboard.press('Enter') // free
    await expect(page.locator('input[name="line-1-free"]')).toBeFocused()
    await page.locator('input[name="line-1-free"]').fill('0')
    await page.keyboard.press('Enter') // accepted
    await expect(page.locator('input[name="line-1-accepted"]')).toBeFocused()
    await page.keyboard.press('Enter') // rejected
    await expect(page.locator('input[name="line-1-rejected"]')).toBeFocused()
    await page.keyboard.press('Enter') // short
    await expect(page.locator('input[name="line-1-short"]')).toBeFocused()
    await page.keyboard.press('Enter') // unit
    await expect(page.locator('select[name="line-1-unit"]')).toBeFocused()
    await page.keyboard.press('Enter') // PTR
    await expect(page.locator('input[name="line-1-ptr"]')).toBeFocused()
    await page.keyboard.type('26.00')
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="line-1-mrp"]')).toBeFocused()
    await page.locator('input[name="line-1-mrp"]').fill('36.00')
    await page.keyboard.press('Enter') // tax
    await expect(page.locator('input[name="line-1-tax"]')).toBeFocused()
    await page.keyboard.press('Enter') // hsn
    await expect(page.locator('input[name="line-1-hsn"]')).toBeFocused()
    await page.keyboard.press('Enter') // discount
    await expect(page.locator('input[name="line-1-discount"]')).toBeFocused()
    await page.keyboard.press('Enter') // Enter on the last cell adds row 3
    await expect(page.locator('.pgrid tbody tr[data-line]')).toHaveCount(3)
    await page.getByRole('button', { name: 'Remove line 3' }).click()
    await expect(page.locator('.pgrid tbody tr[data-line]')).toHaveCount(2)

    // Live computed total: line1 2*24.00 + 12% = 53.76; line2 1*26.00 + 12% = 29.12 -> 82.88.
    const summary = page.locator('.pgrid-summary')
    await expect(summary).toContainText('₹82.88')
    await expect(summary).toContainText('No bill total entered')
    await page.locator('input[name="purchaseDeclaredTotal"]').fill('80.00')
    await expect(summary).toContainText('Difference −₹2.88 vs source')
    await page.locator('input[name="purchaseDeclaredTotal"]').fill('82.88')
    await expect(summary).toContainText('Source total matches computed total')

    // Duplicate-row warning is advisory: duplicating line 2 repeats product+batch+expiry; nothing is blocked yet.
    await page.getByRole('button', { name: 'Duplicate line 2' }).click()
    await expect(page.locator('.pgrid tbody tr[data-line]')).toHaveCount(3)
    await expect(page.locator('.pgrid-warning-summary')).toContainText('DUPLICATE_LINE')
    await page.getByRole('button', { name: 'Remove line 3' }).click()
    await expect(page.locator('.pgrid tbody tr[data-line]')).toHaveCount(2)

    // Inline blocking error + jump-to-blocking-cell while keeping every other entry.
    await page.locator('input[name="line-0-batch"]').fill('')
    await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'New purchase draft' })).toBeVisible()
    await expect(page.getByRole('alert', { name: 'Validation issues' })).toContainText('1 issue blocks posting')
    await expect(page.getByRole('alert', { name: 'Validation issues' })).toContainText('BATCH_REQUIRED')
    await expect(page.locator('input[name="line-0-batch"]')).toHaveAttribute('aria-invalid', 'true')
    await expect(page.locator('input[name="line-0-batch"]')).toBeFocused()
    await expect(page.locator('input[name="line-0-qty"]')).toHaveValue('2')
    await page.keyboard.type('KBD-B1')
    await expect(page.locator('.pgrid-issue-summary')).toHaveCount(0)

    await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()
    await expect(page.getByRole('heading', { name: /Invoice KBD-001/ })).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await expect(page.getByText('Declared total matches')).toBeVisible()
    await expect(page.getByText('Computed bill total').locator('..')).toContainText('₹82.88')
    const elapsedMs = Date.now() - startedAt
    test.info().annotations.push({ type: 'keyboard-entry', description: `2-line keyboard entry + validation completed in ${elapsedMs} ms` })

    // Post once, then verify the ledger/receipt reconciliation through the API.
    await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
    await page.getByRole('button', { name: /Yes, post purchase/ }).click()
    await expect(page.getByText(/Purchase KBD-001 posted\./)).toBeVisible()
    await expect(page.locator('.supply-detail-head .status-pill').first()).toHaveText('Posted')
    await expect(page.getByRole('button', { name: 'Post purchase', exact: true })).toHaveCount(0)

    const list = await apiGet(page, '/purchases?q=KBD-001')
    expect(list.body.total).toBe(1)
    const posted = list.body.items[0]
    expect(posted.status).toBe('posted')
    expect(posted.total_paise).toBe(8288)
    const detail = await apiGet(page, `/purchases/${posted.id}`)
    expect(detail.body.lots).toHaveLength(2)
    expect(detail.body.lots.reduce((sum: number, lot: { received_base_qty: number }) => sum + lot.received_base_qty, 0)).toBe(30)
    expect(detail.body.ledgerEntries.some((entry: { amount_paise: number }) => entry.amount_paise === 8288)).toBe(true)

    // A repeated post attempt is rejected and cannot duplicate stock or the payable.
    const duplicate = await apiPost(page, `/purchases/${posted.id}/post`, { idempotencyKey: 'kbd-001-second-post' })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('PURCHASE_ALREADY_POSTED')
    const lotsAfter = await apiGet(page, `/purchases/${posted.id}`)
    expect(lotsAfter.body.lots).toHaveLength(2)
    expect(lotsAfter.body.ledgerEntries.filter((entry: { amount_paise: number }) => entry.amount_paise === 8288)).toHaveLength(1)
  })

  test('OCR review workspace: mixed correct/unmatched/unreadable rows, mapping + total filters and jump-to-error, explicit verification, reviewed draft into the edit grid, mismatch caught before a single post', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/scanner')
    const scan = JSON.parse(readFileSync(new URL('../fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
    scan.scanId = 'ocr-ux-workspace-0001'
    const imported = await apiPost(page, '/ocr/import', scan)
    expect(imported.status).toBe(200)
    expect(imported.body).toMatchObject({ scanId: 'ocr-ux-workspace-0001', status: 'parsed', rowCount: 2 })

    await page.getByRole('button', { name: /Refresh scans/ }).click()
    await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-ux-workspace-0001' }).getByRole('button', { name: /Review/ }).click()
    await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible()
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
    await expect(page.getByTestId('row-outcome-2')).toContainText('Matched')

    // Source photo is loaded beside the rows from the authenticated, permissioned image endpoint.
    const img = page.locator('.ocrw-source-img')
    await expect(img).toBeVisible()
    expect(await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
    expect(await noHorizontalOverflow(page)).toBe(true)
    // Raw image bytes / base64 never appear in the JSON API.
    const scanApi = await apiGet(page, '/ocr/scans/ocr-ux-workspace-0001')
    expect(JSON.stringify(scanApi.body)).not.toContain('imageBase64')
    expect(JSON.stringify(scanApi.body)).not.toContain(scan.imageBase64)
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toBeDisabled()

    // Mixed review: row 1 becomes unmatched + missing batch; row 2 gets an invalid (past) expiry.
    await page.locator('input[name="ocrLine-1-batch"]').fill('')
    await page.locator('input[name="ocrLine-1-product"]').fill('Totally Unknown Medicine')
    await expect(page.getByTestId('row-outcome-1')).toContainText('Unmatched')
    await expect(page.locator('.pgrid-issue-summary')).toContainText('PRODUCT_UNMATCHED')
    await expect(page.locator('.pgrid-issue-summary')).toContainText('BATCH_REQUIRED')
    await page.locator('input[name="ocrLine-2-expiry"]').fill('2026-12-01')
    await expect(page.locator('.pgrid-issue-summary')).toContainText('EXPIRY_NOT_FUTURE')

    // Textual filters: unmatched/ambiguous and needs-attention show only the problem row; all rows restores both.
    await page.getByRole('button', { name: /Unmatched \/ ambiguous/ }).click()
    await expect(page.locator('.ocrw-row')).toHaveCount(1)
    await expect(page.locator('.ocrw-row').first()).toContainText('Unmatched')
    await page.getByRole('button', { name: /Needs attention/ }).click()
    await expect(page.locator('.ocrw-row')).toHaveCount(2)
    await page.getByRole('button', { name: /All rows/ }).click()
    await expect(page.locator('.ocrw-row')).toHaveCount(2)

    // Jump to next issue puts focus into a flagged field without losing the other row's edits.
    await page.getByRole('button', { name: 'Jump to next issue', exact: true }).click()
    await expect(page.locator('.ocrw-fields input:focus, .ocrw-fields select:focus')).toHaveCount(1)

    // Correct row 1 via the indexed medicine lookup (Enter picks the match) and type the batch.
    const productInput = page.locator('input[name="ocrLine-1-product"]')
    await productInput.fill('Demo Para 500')
    await page.locator('.ocrw-lookup .supply-product-result').filter({ hasText: 'Demo Para 500' }).first().waitFor()
    await productInput.press('Enter')
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
    // Re-picking a catalogue product keeps the OCR-read MRP (₹80.00 as printed on the bill)
    // while GST/HSN are refreshed from the product's effective rule.
    await expect(page.locator('input[name="ocrLine-1-mrp"]')).toHaveValue('80.00')
    await expect(page.locator('input[name="ocrLine-1-tax"]')).toHaveValue('12')
    await expect(page.locator('input[name="ocrLine-1-hsn"]')).toHaveValue('30049099')
    await page.locator('input[name="ocrLine-1-batch"]').fill('DP500-A')
    await page.locator('input[name="ocrLine-2-expiry"]').fill('2027-10-31')
    await expect(page.getByText('EXPIRY_NOT_FUTURE')).toHaveCount(0)

    // Source vs computed discrepancy: changing the declared total blocks draft creation until reconciled.
    await page.locator('input[name="draftDeclaredTotal"]').fill('860.00')
    await expect(page.locator('.ocrw-totals')).toContainText('Differs from the declared total')
    await expect(page.locator('.pgrid-issue-summary')).toContainText('TOTAL_MISMATCH')
    await page.locator('input[name="draftDeclaredTotal"]').fill('868.00')
    await expect(page.locator('.ocrw-totals')).toContainText('Source total matches computed total')
    await expect(page.locator('.ocrw-totals')).toContainText('₹868.00')

    // Explicit verification: rows must be confirmed and the final checkbox ticked before the button enables.
    await page.locator('input[name="ocrConfirmRow-2"]').check()
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: /Confirm all reviewed rows/ }).click()
    await expect(page.locator('.pgrid-issue-summary')).toContainText('REVIEW_CONFIRMATION_REQUIRED')
    await page.locator('input[name="ocrConfirmReview"]').check()
    await expect(page.locator('.pgrid-issue-summary')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Create purchase draft', exact: true })).toBeEnabled()

    // Unique invoice for this reviewed draft; header edits reset the final confirmation until ticked again.
    await page.locator('input[name="draftInvoiceNo"]').fill('UX-OCR-0001')
    await expect(page.locator('input[name="ocrConfirmReview"]')).not.toBeChecked()
    await page.locator('input[name="ocrConfirmReview"]').check()
    await page.getByRole('button', { name: 'Create purchase draft', exact: true }).click()
    await expect(page.getByText('Purchase draft created', { exact: true })).toBeVisible()
    await expect(page.getByText(/2 of 2 row\(s\) matched a catalogue product/)).toBeVisible()
    await expect(page.locator('.supply-mapping-result tbody tr')).toHaveCount(2)
    await expect(page.locator('.supply-mapping-result')).toContainText('matched')

    // Draft creation never posts stock/ledger and stores the verified review snapshot with the scan.
    const createdList = await apiGet(page, '/purchases?q=UX-OCR-0001')
    expect(createdList.body.total).toBe(1)
    const purchaseId = createdList.body.items[0].id
    const createdDetail = await apiGet(page, `/purchases/${purchaseId}`)
    expect(createdDetail.body.purchase.status).toBe('draft')
    expect(createdDetail.body.validation.valid).toBe(true)
    expect(createdDetail.body.lots).toHaveLength(0)
    expect(createdDetail.body.ledgerEntries).toHaveLength(0)
    const scanAfter = await apiGet(page, '/ocr/scans/ocr-ux-workspace-0001')
    expect(scanAfter.body.scan.status).toBe('draft_created')
    expect(scanAfter.body.scan.draftPurchaseId).toBe(purchaseId)
    expect(scanAfter.body.scan.review).toMatchObject({ confirmed: true })
    expect(scanAfter.body.scan.review.rows).toHaveLength(2)
    expect(scanAfter.body.scan.review.rows[0]).toMatchObject({ confirmed: true, batchNo: 'DP500-A', outcome: 'matched' })

    // The reviewed draft opens in the same editable purchase grid.
    await page.getByRole('button', { name: /Open purchase draft/ }).first().click()
    await expect(page.getByRole('heading', { name: /Invoice UX-OCR-0001/ })).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await page.getByRole('button', { name: /Edit draft/ }).click()
    await expect(page.getByRole('heading', { name: /Edit purchase draft/ })).toBeVisible()
    await page.waitForTimeout(900)
    await expect(page.locator('.pgrid tbody tr[data-line]')).toHaveCount(2)

    // Change a reviewed quantity -> live computed total no longer reconciles with the declared bill total.
    await page.locator('input[name="line-0-qty"]').fill('12')
    await expect(page.locator('.pgrid-summary')).toContainText('Difference −₹134.40 vs source')
    await page.getByRole('button', { name: 'Save & validate draft', exact: true }).click()
    // Blocked in the editor: entries are kept and the declared-total cell is focused for correction.
    await expect(page.getByRole('heading', { name: /Edit purchase draft/ })).toBeVisible()
    await expect(page.getByRole('alert', { name: 'Validation issues' })).toContainText('TOTAL_MISMATCH')
    await expect(page.locator('input[name="purchaseDeclaredTotal"]')).toBeFocused()
    await expect(page.locator('input[name="line-0-qty"]')).toHaveValue('12')

    await page.locator('input[name="purchaseDeclaredTotal"]').fill('1002.40')
    await expect(page.locator('.pgrid-summary')).toContainText('Source total matches computed total')
    await page.getByRole('button', { name: 'Save & validate draft', exact: true }).click()
    await expect(page.getByRole('heading', { name: /Invoice UX-OCR-0001/ })).toBeVisible()
    await expect(page.getByText(/updated and validated/)).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await expect(page.getByText('Computed bill total').locator('..')).toContainText('₹1,002.40')

    // Still draft (no stock) until the explicit owner post.
    const beforePost = await apiGet(page, `/purchases/${purchaseId}`)
    expect(beforePost.body.purchase.status).toBe('draft')
    expect(beforePost.body.lots).toHaveLength(0)

    await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
    await page.getByRole('button', { name: /Yes, post purchase/ }).click()
    await expect(page.getByText(/Purchase UX-OCR-0001 posted\./)).toBeVisible()
    await expect(page.locator('.supply-detail-head .status-pill').first()).toHaveText('Posted')

    const afterPost = await apiGet(page, `/purchases/${purchaseId}`)
    expect(afterPost.body.purchase.status).toBe('posted')
    expect(afterPost.body.purchase.total_paise).toBe(100240)
    expect(afterPost.body.lots).toHaveLength(2)
    // 12 accepted packs (10 base each) + the 2 free packs from the reviewed row = 140 base units.
    expect(afterPost.body.lots.find((lot: { batch_no: string }) => lot.batch_no === 'DP500-A').received_base_qty).toBe(140)
    expect(afterPost.body.lots.find((lot: { batch_no: string }) => lot.batch_no === 'VC-A').received_base_qty).toBe(50)
    expect(afterPost.body.ledgerEntries.some((entry: { amount_paise: number }) => entry.amount_paise === 100240)).toBe(true)
  })

  test('CSV/XLSX import preview loads matched and unmatched rows into the same editable grid; unmatched mapping blocks save until corrected', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/receiving')
    await page.getByRole('button', { name: /New purchase draft/ }).first().click()
    await page.getByRole('heading', { name: 'New purchase draft' }).waitFor()
    await page.locator('#purchase-supplier').selectOption({ label: 'Demo Distributors (SUP-01)' })
    await page.locator('input[name="purchaseInvoiceNo"]').fill('CSV-GRID-001')

    const csv = [
      'Product,Batch,Expiry,Qty,Free,PTR,MRP,Tax%,HSN,Discount,Total',
      'Demo Para 500,CSV-B1,12/2027,2,0,24.00,30.00,12,30049099,0,53.76',
      'Mystery Tonic 100ml,CSV-B2,12/2027,1,0,35.00,42.00,12,,0,39.20',
    ].join('\r\n')
    await page.locator('input[name="purchaseImportFile"]').setInputFiles({ name: 'csv-grid.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })

    await expect(page.getByText('CSV / XLSX preview loaded into the grid')).toBeVisible()
    await expect(page.locator('.pgrid tbody tr[data-line]')).toHaveCount(2)
    await expect(page.locator('input[name="line-0-batch"]')).toHaveValue('CSV-B1')
    await expect(page.locator('input[name="line-0-ptr"]')).toHaveValue('24.00')
    await expect(page.locator('input[name="line-0-mrp"]')).toHaveValue('30.00')
    // A CSV preview is read-only: nothing is saved until the grid is validated/saved.
    expect((await apiGet(page, '/purchases?q=CSV-GRID-001')).body.total).toBe(0)

    // The unmatched CSV row has no catalogue product and blocks saving until mapped.
    await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()
    await expect(page.getByRole('alert', { name: 'Validation issues' })).toContainText('PRODUCT_UNMATCHED')
    await expect(page.getByRole('heading', { name: 'New purchase draft' })).toBeVisible()

    // Resolve the unmatched row through the indexed medicine lookup (reviewer choice), reconcile the bill total and save.
    await page.locator('input[name="line-1-search"]').fill('Demo Vitamin C')
    await page.locator('.supply-product-result').filter({ hasText: 'Demo Vitamin C' }).first().waitFor()
    await page.locator('.supply-product-result').filter({ hasText: 'Demo Vitamin C' }).first().click()
    await page.waitForTimeout(600)
    await page.locator('input[name="purchaseDeclaredTotal"]').fill('92.96')
    await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()

    await expect(page.getByRole('heading', { name: /Invoice CSV-GRID-001/ })).toBeVisible()
    await expect(page.getByText('Validation passed — ready to post')).toBeVisible()
    await expect(page.getByText('CSV / XLSX import')).toBeVisible()
    const saved = await apiGet(page, '/purchases?q=CSV-GRID-001')
    expect(saved.body.total).toBe(1)
    expect(saved.body.items[0]).toMatchObject({ status: 'draft', source: 'csv_import', source_filename: 'csv-grid.csv', total_paise: 9296 })
    const detail = await apiGet(page, `/purchases/${saved.body.items[0].id}`)
    expect(detail.body.purchase.source_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(detail.body.lines[1]).toMatchObject({ product_id: expect.any(String), batch_no: 'CSV-B2', qty_units: 1, unit_code: 'pack' })
    expect(detail.body.lots).toHaveLength(0)
  })

  test('125% scaling equivalent (1093×614): receiving list/edit grid and the scanner review workspace stay inside the viewport and preserve edits across the source toggle', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.setViewportSize({ width: 1093, height: 614 })

    // A draft to open in the edit grid.
    const supplierLookup = await apiGet(page, '/suppliers?q=SUP-01')
    const productLookup = await apiGet(page, '/products?q=Demo%20Para%20500')
    const product = productLookup.body.items.find((item: { skuCode: string }) => item.skuCode === 'DEMO-PARA-500')
    const created = await apiPost(page, '/purchases', {
      supplierId: supplierLookup.body.items[0].id,
      invoiceNo: 'SCALE-001',
      invoiceDate: '2026-12-22',
      declaredTotalPaise: 2688,
      lines: [
        {
          productId: product.id,
          productNameText: 'Demo Para 500',
          batchNo: 'SCALE-B1',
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

    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Purchase bills' })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'SCALE-001' }).getByRole('button', { name: /Open/ }).click()
    await expect(page.getByRole('heading', { name: /Invoice SCALE-001/ })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.getByRole('button', { name: /Edit draft/ }).click()
    await expect(page.getByRole('heading', { name: /Edit purchase draft/ })).toBeVisible()
    await page.waitForTimeout(700)
    // The wide grid scrolls inside its own region; the page itself must not scroll horizontally.
    expect(await noHorizontalOverflow(page)).toBe(true)
    expect(await page.locator('.pgrid-scroll').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

    // Scanner review workspace at 125%-equivalent width: source starts collapsed; toggling it keeps edits.
    const scan = JSON.parse(readFileSync(new URL('../fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
    scan.scanId = 'ocr-ux-scale-0001'
    const imported = await apiPost(page, '/ocr/import', scan)
    expect(imported.status).toBe(200)
    await page.goto('/scanner')
    await page.getByRole('button', { name: /Refresh scans/ }).click()
    await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-ux-scale-0001' }).getByRole('button', { name: /Review/ }).click()
    await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible()
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
    expect(await noHorizontalOverflow(page)).toBe(true)
    await expect(page.locator('.ocrw-source-img')).not.toBeVisible()
    await page.locator('input[name="ocrLine-1-batch"]').fill('SCALE-X')
    await page.getByRole('button', { name: /Show source photo/ }).click()
    await expect(page.locator('.ocrw-source-img')).toBeVisible()
    await expect(page.locator('input[name="ocrLine-1-batch"]')).toHaveValue('SCALE-X')
    expect(await noHorizontalOverflow(page)).toBe(true)
  })


  test('host USB/local-file import: Import file loads the phone export, opens the review workspace, rejects bad files, dedupes repeats and never posts stock', async ({ page, browser }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/scanner')
    await expect(page.getByRole('heading', { name: 'Android invoice scanner', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Import file', exact: true })).toBeVisible()
    await expect(page.getByText('No Wi-Fi? Import the phone’s invoice file.')).toBeVisible()
    await expect(page.locator('.supply-import-hint')).toContainText('Save invoice for USB')

    const beforeScans = (await apiGet(page, '/ocr/scans?limit=100')).body.total as number
    const beforePurchases = (await apiGet(page, '/purchases?limit=1')).body.total as number
    const scan = JSON.parse(readFileSync(new URL('../fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
    scan.scanId = 'ocr-host-import-0001'
    const file = { name: 'invoice-20261223-host1.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(scan)) }
    await page.locator('input[name="scanImportFile"]').setInputFiles(file)

    await expect(page.getByText('Scan file imported', { exact: true })).toBeVisible()
    const importedNotice = page.locator('.alert-success').filter({ hasText: 'Scan file imported' })
    await expect(importedNotice).toContainText('ocr-host-import-0001')
    await expect(importedNotice).toContainText('2 parsed row(s)')
    await expect(importedNotice).toContainText('never posts stock')
    // The imported package opens straight into the OCR review workspace (no extra click).
    await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible()
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
    await expect(page.locator('.ocrw-source-img')).toBeVisible()

    // API evidence: USB channel, parsed, no draft and no purchase created.
    const imported = await apiGet(page, '/ocr/scans/ocr-host-import-0001')
    expect(imported.status).toBe(200)
    expect(imported.body.scan).toMatchObject({ scanId: 'ocr-host-import-0001', sourceChannel: 'usb', status: 'parsed' })
    expect((await apiGet(page, '/purchases?limit=1')).body.total).toBe(beforePurchases)
    expect((await apiGet(page, '/ocr/scans?limit=100')).body.total).toBe(beforeScans + 1)

    // Back to the list: the new package is shown as a USB/local-file row.
    await page.getByRole('button', { name: /All scan packages/ }).first().click()
    const row = page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-host-import-0001' })
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('USB / local file')
    await expect(row).toContainText('Parsed · needs review')

    // Importing the same file again is acknowledged as a duplicate: no second scan; the existing package opens.
    await page.locator('input[name="scanImportFile"]').setInputFiles(file)
    await expect(page.getByText('This scan file was already imported', { exact: true })).toBeVisible()
    await expect(page.locator('.alert-info').filter({ hasText: 'already imported' })).toContainText('nothing was duplicated')
    await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible()
    expect((await apiGet(page, '/ocr/scans?limit=100')).body.total).toBe(beforeScans + 1)
    await page.getByRole('button', { name: /All scan packages/ }).first().click()

    // Wrong file type / wrong JSON shape: friendly error, nothing stored.
    await page.locator('input[name="scanImportFile"]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('just some notes') })
    await expect(page.getByRole('alert').filter({ hasText: 'Scan file could not be imported' })).toContainText('NOT_JSON')
    await page.locator('input[name="scanImportFile"]').setInputFiles({ name: 'other.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ hello: 'world' })) })
    await expect(page.getByRole('alert').filter({ hasText: 'Scan file could not be imported' })).toContainText('NOT_SCAN_PACKAGE')
    await expect(page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-host-import-0001' })).toHaveCount(1)
    expect((await apiGet(page, '/ocr/scans?limit=100')).body.total).toBe(beforeScans + 1)

    // Same scanId with different content: explicit conflict, nothing silently overwritten.
    const changed = JSON.parse(JSON.stringify(scan))
    changed.pages[0].blocks[0].text = 'EDITED TAX INVOICE'
    await page.locator('input[name="scanImportFile"]').setInputFiles({ name: file.name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(changed)) })
    await expect(page.getByRole('alert').filter({ hasText: 'Scan file could not be imported' })).toContainText('SCAN_ID_CONFLICT')
    expect((await apiGet(page, '/ocr/scans?limit=100')).body.total).toBe(beforeScans + 1)
    expect((await apiGet(page, '/purchases?limit=1')).body.total).toBe(beforePurchases)

    // 1024×768: import control + hint stay inside the viewport.
    await page.setViewportSize({ width: 1024, height: 768 })
    await expect(page.getByRole('button', { name: 'Import file', exact: true })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1366, height: 768 })

    // A cashier can review scans but has no import control, hint or file input.
    const cashierContext = await browser.newContext()
    const cashierPage = await cashierContext.newPage()
    try {
      await signIn(cashierPage, 'cashier', 'Cashier#2026')
      await cashierPage.goto('/scanner')
      await expect(cashierPage.getByRole('heading', { name: 'Android invoice scanner', exact: true })).toBeVisible()
      await expect(cashierPage.getByRole('button', { name: 'Import file', exact: true })).toHaveCount(0)
      await expect(cashierPage.locator('input[name="scanImportFile"]')).toHaveCount(0)
      await expect(cashierPage.getByText('No Wi-Fi? Import the phone’s invoice file.')).toHaveCount(0)
    } finally {
      await cashierContext.close()
    }
  })

  test('host pairing screen shows this PC’s reachable address + port or an honest warning, aligns copy with the Android app, and reflects the phone-sent device name', async ({ page, request }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/scanner')
    await page.getByRole('tab', { name: /Devices & pairing/ }).click()
    await expect(page.getByRole('heading', { name: 'Pair a shop Android phone' })).toBeVisible()

    const panel = page.getByTestId('pairing-address-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('This computer’s address')
    const port = new URL(page.url()).port
    const primary = page.getByTestId('pairing-primary-address')
    await expect(page.locator('[data-testid="pairing-primary-address"], [data-testid="pairing-address-warning"]').first()).toBeVisible()
    const hasLanAddress = (await primary.count()) > 0
    if (hasLanAddress) {
      const address = (await primary.innerText()).trim()
      expect(address).toMatch(/^\d{1,3}(\.\d{1,3}){3}:\d+$/)
      expect(address.endsWith(`:${port}`)).toBe(true)
      await expect(panel).toContainText('Ready for a phone on Wi-Fi')
      await expect(panel).toContainText(`http://${address}`)
    } else {
      // No private LAN adapter on this machine: the warning must be honest, never a fake LAN address.
      await expect(page.getByTestId('pairing-address-warning')).toBeVisible()
      await expect(page.getByTestId('pairing-address-warning')).toContainText(/no private Wi-Fi\/LAN IPv4 address|listening only on 127\.0\.0\.1/)
    }

    // Copy aligned with the Android app (Pair phone, its own device name, no stale Pair with store / name field).
    const bodyText = await page.locator('body').innerText()
    expect(bodyText).toContain('Pair phone')
    expect(bodyText).not.toContain('Pair with store')
    expect(bodyText).not.toContain('and a device name')
    await expect(panel).toContainText('The phone app accepts a private local address only')
    await expect(page.getByRole('heading', { name: 'Paired devices' })).toBeVisible()

    await page.getByRole('button', { name: /Generate pairing code/ }).click()
    const code = (await page.getByTestId('pairing-code').innerText()).trim()
    expect(code).toMatch(/^[A-Z2-9]{8}$/)
    const postCodeSteps = page.locator('.supply-steps').last()
    await expect(postCodeSteps).toContainText('Pair phone')
    await expect(postCodeSteps).toContainText('the name it sent')
    if (hasLanAddress) await expect(postCodeSteps).toContainText((await primary.innerText()).trim())
    await expect(page.getByText('Pair with store')).toHaveCount(0)

    // Pair with a phone-sent device name; Paired devices reflects that name and the host has no name input.
    const paired = await request.post('/api/devices/pair', { data: { code, name: 'Pharmacy Scanner (E2E Pixel 8)' } })
    expect(paired.status()).toBe(200)
    await page.getByRole('button', { name: 'Refresh devices', exact: true }).click()
    const device = page.locator('.supply-device').filter({ hasText: 'Pharmacy Scanner (E2E Pixel 8)' })
    await expect(device).toBeVisible()
    await expect(device).toContainText('Active')
    await expect(page.locator('input[name="deviceName"], input[placeholder*="device name" i]')).toHaveCount(0)

    // 1024×768 and 125%-equivalent width: pairing screen + address panel stay inside the viewport.
    await page.setViewportSize({ width: 1024, height: 768 })
    await expect(panel).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1093, height: 614 })
    await expect(panel).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
    await page.setViewportSize({ width: 1366, height: 768 })
  })

  test('OCR workspace product pick prefills blank MRP plus GST/HSN from the catalogue (visible + editable), keeps an OCR-read MRP, and Shift+Enter moves back a cell', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/scanner')
    const scan = JSON.parse(readFileSync(new URL('../fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
    scan.scanId = 'ocr-host-prefill-0001'
    expect((await apiPost(page, '/ocr/import', scan)).status).toBe(200)
    await page.getByRole('button', { name: /Refresh scans/ }).click()
    await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-host-prefill-0001' }).getByRole('button', { name: /Review/ }).click()
    await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible()
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')

    // Deliberately wrong/blank OCR values for row 1: MRP cleared, GST 5, HSN 11111111, PTR 35.00.
    await page.locator('input[name="ocrLine-1-mrp"]').fill('')
    await page.locator('input[name="ocrLine-1-tax"]').fill('5')
    await page.locator('input[name="ocrLine-1-hsn"]').fill('11111111')
    await page.locator('input[name="ocrLine-1-ptr"]').fill('35.00')
    await expect(page.locator('.pgrid-issue-summary')).toContainText('TOTAL_MISMATCH')

    // Choose the catalogue product Demo Vitamin C: its dated rule is 12% GST / HSN 30045090, pack unit, MRP ₹42.00.
    const productInput = page.locator('input[name="ocrLine-1-product"]')
    await productInput.fill('Demo Vitamin C')
    await page.locator('.ocrw-lookup .supply-product-result').filter({ hasText: 'Demo Vitamin C' }).first().waitFor()
    await productInput.press('Enter')
    await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
    await expect(page.locator('input[name="ocrLine-1-mrp"]')).toHaveValue('42.00')
    await expect(page.locator('input[name="ocrLine-1-tax"]')).toHaveValue('12')
    await expect(page.locator('input[name="ocrLine-1-hsn"]')).toHaveValue('30045090')
    await expect(page.locator('select[name="ocrLine-1-unit"]')).toHaveValue('pack')
    // After the catalogue lookup resolves, focus moves to Batch (and any pending
    // async row update is done) before we continue editing other fields.
    await expect(page.locator('input[name="ocrLine-1-batch"]')).toBeFocused()

    // Row 1 is now 10 × ₹35.00 + 12% = ₹392.00; row 2 is ₹196.00; declared bill total ₹588.00 reconciles.
    await page.locator('input[name="draftDeclaredTotal"]').fill('588.00')
    await expect(page.locator('.ocrw-totals')).toContainText('Source total matches computed total')
    await expect(page.locator('.ocrw-totals')).toContainText('₹588.00')

    // The prefilled values are ordinary editable inputs: changing MRP keeps the edit.
    await page.locator('input[name="ocrLine-1-mrp"]').fill('43.00')
    await expect(page.locator('input[name="ocrLine-1-mrp"]')).toHaveValue('43.00')
    await page.locator('input[name="ocrLine-1-mrp"]').fill('42.00')

    // Shift+Enter from Batch moves to the medicine cell; Enter moves forward again.
    await page.locator('input[name="ocrLine-1-batch"]').focus()
    await page.keyboard.press('Shift+Enter')
    await expect(page.locator('input[name="ocrLine-1-product"]')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('input[name="ocrLine-1-batch"]')).toBeFocused()
  })
})
