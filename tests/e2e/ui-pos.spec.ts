import { test, expect, type Page } from '@playwright/test'

/**
 * Connected POS screens (task-34): counter billing, invoices & returns, and the
 * prescription workspace. Every test starts from the seeded synthetic demo and
 * creates only its own synthetic records; the shared demo DB is never reset by
 * a test. API calls used for setup run in the signed-in browser context so they
 * exercise the same permissions and CSRF rules as the UI.
 */

async function signIn(page: Page, username: string, password: string, target = '/login'): Promise<void> {
  await page.goto(target)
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

interface ApiInit {
  method?: 'GET' | 'POST'
  body?: unknown
}

async function apiCall<T = any>(page: Page, path: string, init: ApiInit = {}): Promise<T> {
  return page.evaluate(
    async ({ path, init }) => {
      const session = await fetch('/api/auth/session').then((response) => response.json())
      const response = await fetch(`/api${path}`, {
        method: init.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': session.csrfToken ?? '' },
        credentials: 'same-origin',
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`API ${init.method ?? 'GET'} ${path} failed (${response.status}): ${text}`)
      return JSON.parse(text)
    },
    { path, init },
  )
}

async function demoProduct(page: Page, query: string): Promise<{ id: string; name: string; totalSaleable: number }> {
  const res = await apiCall<{ items: Array<{ id: string; name: string; totalSaleable: number }> }>(page, `/products?status=active&q=${encodeURIComponent(query)}`)
  const item = res.items.find((candidate) => candidate.name.toLowerCase().includes(query.toLowerCase()))
  if (!item) throw new Error(`Synthetic demo product not found for query: ${query}`)
  return item
}

async function demoCustomer(page: Page): Promise<{ id: string; name: string }> {
  const res = await apiCall<{ items: Array<{ id: string; name: string }> }>(page, '/customers?q=Demo%20Customer')
  const match = res.items.find((candidate) => candidate.name === 'Demo Customer')
  if (!match) throw new Error('Synthetic demo customer not found')
  return match
}

function invoiceFromText(text: string): string {
  const match = /DEMO\d{4,}/.exec(text)
  if (!match) throw new Error(`No invoice number in: ${text.slice(0, 200)}`)
  return match[0]
}

test.describe('Connected POS — counter billing', () => {
  test('cashier searches the real catalogue, previews GST, posts a cash sale; receipt prints and the invoice opens', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    const para = await demoProduct(page, 'Demo Para 500')
    const customer = await demoCustomer(page)

    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await page.getByLabel('Search products').fill('Para 500')
    await expect(page.getByTestId('product-result').filter({ hasText: 'Demo Para 500' })).toBeVisible()
    await page.getByRole('button', { name: 'Add Demo Para 500' }).click()

    const cartLine = page.getByTestId('cart-line').filter({ hasText: 'Demo Para 500' })
    await expect(cartLine).toBeVisible()
    await expect(page.getByTestId('bill-total')).toHaveText('₹30.00')
    await expect(page.getByTestId('quote-taxable')).toHaveText('₹26.79')

    await page.getByLabel('Quantity for Demo Para 500').fill('2')
    await expect(page.getByTestId('bill-total')).toHaveText('₹60.00')
    await expect(page.getByTestId('quote-taxable')).toHaveText('₹53.57')
    await expect(page.getByTestId('quote-gst')).toHaveText('₹6.43')
    await expect(page.getByLabel('Cash amount')).toHaveValue('60.00')

    await page.getByLabel('Customer (optional)').selectOption(customer.id)
    await expect(page.getByTestId('bill-total')).toHaveText('₹60.00')
    // Confirm the FEFO lot allocation shown on the line before payment.
    await page.getByRole('button', { name: 'Confirm lots for Demo Para 500' }).click()
    await expect(cartLine.getByTestId('lots-confirmed')).toContainText('DP500-A')
    await page.getByRole('button', { name: /Post sale/ }).click()

    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    await expect(success.getByRole('heading', { name: 'Sale posted' })).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success).toContainText('Demo Customer')
    await expect(success).toContainText('Demo Para 500')
    await expect(success).toContainText('DP500-A')
    await expect(success).toContainText('₹60.00')

    // Adding a variant clears the lookup; search again after posting to see the reduced saleable stock without a reload.
    await page.getByLabel('Search products').fill('Para 500')
    await expect(page.getByTestId('product-result').filter({ hasText: 'Demo Para 500' })).toContainText(`Saleable ${para.totalSaleable - 20} tablet`)

    // First print through the receipt endpoint: printable HTML in the receipt preview and a print event in the log.
    await success.getByRole('button', { name: 'Print thermal receipt' }).click()
    await expect(success.getByRole('heading', { name: /Print preview/ })).toBeVisible()
    const receiptFrame = page.frameLocator('iframe[title="Printable receipt"]')
    await expect(receiptFrame.locator('body')).toContainText(invoiceNo)

    // Follow the link to the persisted invoice.
    await success.getByRole('button', { name: 'Open invoice' }).click()
    await expect(page).toHaveURL(new RegExp(`/invoices\\?invoice=${invoiceNo}`))
    const detail = page.getByTestId('invoice-detail')
    await expect(detail).toBeVisible()
    await expect(detail.getByRole('heading', { name: new RegExp(invoiceNo) })).toBeVisible()
    await expect(detail).toContainText('Demo Customer')
    await expect(detail).toContainText('Demo Para 500')
    await expect(detail).toContainText('DP500-A')
    await expect(detail).toContainText('₹60.00')
    await expect(detail.getByTestId('print-events')).toContainText('Print')
    await expect(detail.getByTestId('print-events')).toContainText('thermal')
  })

  test('with no open shift, billing and cash refunds get NO_OPEN_SHIFT guidance with a link to daily close; the shift is restored', async ({ page }) => {
    // The demo seeds an open shift and the API falls back to any open store shift, so this
    // journey first closes the current shift through the real shift API, then restores it.
    await signIn(page, 'owner', 'Owner#2026')
    let closedShiftId = ''
    try {
      // Create a cash invoice while the shift is open, so the refund path can also be checked without one.
      const para = await demoProduct(page, 'Demo Para 650')
      const sale = await apiCall<{ sale: { invoice_no: string } }>(page, '/sales', {
        method: 'POST',
        body: {
          idempotencyKey: `e2e-noshift-sale-${Date.now()}`,
          items: [{ productId: para.id, unitCode: 'pack', qtyUnits: 1 }],
          tenders: [{ mode: 'cash', amountPaise: 3600 }],
        },
      })
      const invoiceNo = sale.sale.invoice_no

      const current = await apiCall<{ shift: { id: string } | null; expectedCashPaise: number | null }>(page, '/shifts/current')
      if (!current.shift) throw new Error('Expected the seeded demo to have an open shift')
      closedShiftId = current.shift.id
      await apiCall(page, `/shifts/${closedShiftId}/close`, {
        method: 'POST',
        body: { countedCashPaise: current.expectedCashPaise ?? 0, idempotencyKey: `e2e-close-${Date.now()}`, notes: 'E2E: close to exercise NO_OPEN_SHIFT' },
      })

      await page.goto('/billing')
      await page.getByLabel('Search products').fill('Para 650')
      await page.getByRole('button', { name: 'Add Demo Para 650' }).click()
      await expect(page.getByTestId('bill-total')).toHaveText('₹36.00')
      await page.getByRole('button', { name: 'Confirm lots for Demo Para 650' }).click()

      await page.getByRole('button', { name: /Post sale/ }).click()
      await expect(page.getByText('Cash shift required', { exact: true })).toBeVisible()
      await expect(page.getByText('Open a cash shift before posting a sale')).toBeVisible()
      // The cart is still intact so the operator can retry after opening a shift.
      await expect(page.getByTestId('cart-line').filter({ hasText: 'Demo Para 650' })).toBeVisible()
      const closeLink = page.getByRole('link', { name: /Go to Daily close/ })
      await expect(closeLink).toBeVisible()
      await closeLink.click()
      await expect(page.getByRole('heading', { name: 'Daily close', exact: true })).toBeVisible()

      // A cash refund needs an open shift too; the invoice is real and the attempt is rejected before any write.
      await page.goto(`/invoices?invoice=${invoiceNo}`)
      const detail = page.getByTestId('invoice-detail')
      await expect(detail).toBeVisible()
      await detail.getByLabel('Return quantity for Demo Para 650').fill('10')
      await detail.getByLabel('Return reason').fill('E2E cash refund without a shift')
      await detail.getByRole('button', { name: 'Create return' }).click()
      await expect(page.getByText('Open a cash shift before processing a cash refund')).toBeVisible()
      await expect(page.getByRole('link', { name: /Go to Daily close/ })).toBeVisible()
      await expect(detail.getByTestId('returns-section')).toContainText('No returns recorded')
    } finally {
      if (closedShiftId) {
        // Restore an open shift so the remaining journeys can take cash, even if an assertion above failed.
        const after = await apiCall<{ shift: { id: string } | null }>(page, '/shifts/current')
        if (!after.shift) {
          await apiCall(page, '/shifts/open', {
            method: 'POST',
            body: { openingCashPaise: 200000, notes: 'E2E: restore open shift after NO_OPEN_SHIFT check', idempotencyKey: `e2e-open-${Date.now()}` },
          })
        }
      }
    }
  })
})

test.describe('Connected POS — prescriptions', () => {
  test('cashier captures in status-only mode; owner reads the full record but cannot verify; pharmacist verifies; stock_clerk is restricted', async ({ page }) => {
    const reference = `RX-E2E-${Date.now().toString(36).toUpperCase()}`
    await signIn(page, 'cashier', 'Cashier#2026')
    const azith = await demoProduct(page, 'Demo Azith 250')

    await page.goto('/prescriptions')
    await expect(page.getByRole('heading', { name: 'Prescription workspace', exact: true })).toBeVisible()
    await expect(page.getByText('Status-only view for counter staff')).toBeVisible()

    // Empty state through a real API filter.
    await page.getByLabel('Rx date from').fill('2030-01-01')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.locator('.pos-list-panel')).toContainText('No prescriptions match these filters.')
    await page.getByRole('button', { name: 'Clear' }).click()

    // Capture as the counter role, with client validation first.
    await page.getByRole('button', { name: 'New prescription' }).click()
    await expect(page.getByRole('heading', { name: 'Capture a prescription' })).toBeVisible()
    await page.getByRole('button', { name: 'Capture prescription' }).click()
    await expect(page.getByText('Patient name is required.')).toBeVisible()

    await page.getByLabel('Patient name').fill('E2E Rx Patient')
    await page.getByLabel('Patient age').fill('36')
    await page.getByLabel('Prescriber name').fill('Dr E2E Rao')
    await page.getByLabel('Prescriber registration no.').fill('MH-E2E-1001')
    await page.getByLabel('Prescription date').fill('2026-12-22')
    await page.getByLabel('Prescription reference').fill(reference)
    await page.getByLabel('Product for line 1').selectOption(azith.id)
    await page.getByLabel('Authorised qty (base) for line 1').fill('10')
    await page.getByLabel('Refills allowed for line 1').fill('1')
    // Optional protected attachment: a synthetic 1x1 PNG, never a real prescription image.
    await page.getByLabel('Prescription attachment (optional)').setInputFiles({
      name: 'rx-synthetic.png',
      mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    })
    await expect(page.getByText(/rx-synthetic\.png/)).toBeVisible()
    await page.getByRole('button', { name: 'Capture prescription' }).click()

    const cashierDetail = page.getByTestId('rx-detail')
    await expect(cashierDetail).toBeVisible()
    await expect(cashierDetail.getByTestId('rx-status')).toContainText('Captured')
    await expect(page.getByText('Status-only view', { exact: true })).toBeVisible()
    await expect(page.getByText(/Prescription .* captured/)).toBeVisible()
    // The API's status-only projection never carries patient, prescriber or reference PII into the counter UI.
    await expect(page.getByText('E2E Rx Patient')).toHaveCount(0)
    await expect(page.getByText('Dr E2E Rao')).toHaveCount(0)
    await expect(cashierDetail).not.toContainText(reference)
    await expect(cashierDetail.getByTestId('rx-attachment')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Verify selected lines' })).toHaveCount(0)

    // Owner: full record + history, but no clinical verification authority.
    await signOut(page)
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/prescriptions')
    await page.getByLabel('Search patient, prescriber or reference').fill(reference)
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await page.locator('tr').filter({ hasText: reference }).getByRole('button', { name: /Open/ }).click()
    const ownerDetail = page.getByTestId('rx-detail')
    await expect(ownerDetail).toContainText('E2E Rx Patient')
    await expect(ownerDetail).toContainText('Dr E2E Rao')
    await expect(ownerDetail).toContainText('MH-E2E-1001')
    await expect(ownerDetail.getByTestId('rx-status')).toContainText('Captured')
    await expect(ownerDetail.getByRole('button', { name: 'Verify selected lines' })).toHaveCount(0)
    await expect(ownerDetail).toContainText('Verification requires the pharmacist role')

    // Attachment access is authorized + audited: the owner holds rx.attachment.read and can open the synthetic image.
    const attachment = ownerDetail.getByTestId('rx-attachment')
    await expect(attachment).toContainText('rx-synthetic.png')
    await expect(attachment).toContainText('image/png')
    await attachment.getByRole('button', { name: 'Open protected attachment' }).click()
    await expect(ownerDetail.getByTestId('attachment-preview')).toBeVisible()
    await expect(ownerDetail.getByTestId('attachment-preview').locator('img')).toBeVisible()
    await expect(ownerDetail.getByTestId('attachment-preview')).toContainText('audited')

    // Pharmacist: verify the selected (default-selected matched) line.
    await signOut(page)
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    await page.goto('/prescriptions')
    await page.getByLabel('Search patient, prescriber or reference').fill(reference)
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await page.locator('tr').filter({ hasText: reference }).getByRole('button', { name: /Open/ }).click()
    const phDetail = page.getByTestId('rx-detail')
    await expect(phDetail).toContainText('E2E Rx Patient')
    await expect(phDetail.getByTestId('rx-status')).toContainText('Captured')
    await phDetail.getByRole('button', { name: 'Verify selected lines' }).click()
    await expect(phDetail.getByTestId('rx-status')).toContainText('Verified')
    await expect(page.getByText(/Verified 1 line/)).toBeVisible()
    await expect(page.locator('tr').filter({ hasText: reference })).toContainText('Verified')

    // Stock clerk holds neither rx.read nor sale.create: the route guard shows the permission state.
    await signOut(page)
    await signIn(page, 'stockclerk', 'Stock#2026')
    await page.goto('/prescriptions')
    await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()
  })

  test('prescription capture rejects a text/html attachment in the UI and stores no attachment', async ({ page }) => {
    const reference = `RX-MIME-E2E-${Date.now().toString(36).toUpperCase()}`
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    const azith = await demoProduct(page, 'Demo Azith 250')
    await page.goto('/prescriptions')
    await page.getByRole('button', { name: 'New prescription' }).click()
    await expect(page.getByRole('heading', { name: 'Capture a prescription' })).toBeVisible()

    // `accept` is advisory only: a hostile text/html file must be refused by the form itself and never attached.
    await page.getByLabel('Prescription attachment (optional)').setInputFiles({
      name: 'payload.html',
      mimeType: 'text/html',
      buffer: Buffer.from('<html><body><script>window.__attachmentXss = true</script></body></html>'),
    })
    await expect(page.getByText('Only JPEG, PNG, WebP or PDF attachments are accepted.')).toBeVisible()
    await expect(page.getByText(/payload\.html/)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Remove attachment' })).toHaveCount(0)

    // Capture without choosing a valid file: the stored record must have no attachment at all.
    await page.getByLabel('Patient name').fill('E2E MIME Guard Patient')
    await page.getByLabel('Prescriber name').fill('Dr E2E MIME')
    await page.getByLabel('Prescription date').fill('2026-12-22')
    await page.getByLabel('Prescription reference').fill(reference)
    await page.getByLabel('Product for line 1').selectOption(azith.id)
    await page.getByLabel('Authorised qty (base) for line 1').fill('10')
    await page.getByRole('button', { name: 'Capture prescription' }).click()

    const detail = page.getByTestId('rx-detail')
    await expect(detail).toBeVisible()
    await expect(detail).toContainText(reference)
    await expect(detail.getByTestId('rx-attachment')).toContainText('No attachment was stored with this prescription.')
    await expect(detail.getByTestId('rx-attachment')).not.toContainText('payload.html')
  })

  test('billing Rx gate blocks an H1 item until a verified prescription is chosen; H1 register lists the supply and exports CSV', async ({ page }) => {
    const reference = `RX-H1-E2E-${Date.now().toString(36).toUpperCase()}`
    // The capture + verify UI journey is covered above; this sets up a verified H1 prescription through the same API.
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    const coldcare = await demoProduct(page, 'Demo ColdCare')
    const rx = await apiCall<{ id: string }>(page, '/prescriptions', {
      method: 'POST',
      body: {
        patient: { name: 'H1 E2E Patient', age: 45, gender: 'male', address: '9 Synthetic Street' },
        prescriber: { name: 'Dr H1 E2E', regNo: 'MH-H1-9001', address: 'Clinic Road' },
        rxDate: '2026-12-22',
        reference,
        lines: [{ productId: coldcare.id, authorizedQtyBase: 10, prescribedText: 'ColdCare', refillsAllowed: 0, matchStatus: 'matched' }],
      },
    })
    await apiCall(page, `/prescriptions/${rx.id}/verify`, { method: 'POST', body: {} })
    await signOut(page)

    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await page.getByLabel('Search products').fill('ColdCare')
    await page.getByRole('button', { name: 'Add Demo ColdCare' }).click()

    // Restricted item in the cart with no prescription: quote is blocked and the guidance link is shown.
    await expect(page.getByText('Prescription required', { exact: true })).toBeVisible()
    await expect(page.getByText('A verified prescription is required for prescription-only items in this sale')).toBeVisible()
    await expect(page.getByRole('link', { name: /Open prescription workspace/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Post sale/ })).toBeDisabled()

    // Choosing the verified prescription (status-only option for a cashier) unlocks the quote and posting.
    await page.getByLabel('Prescription (required for Rx items)').selectOption(rx.id)
    await expect(page.getByText('A verified prescription is required for prescription-only items in this sale')).toHaveCount(0)
    await expect(page.getByTestId('bill-total')).toHaveText('₹65.00')
    const postButton = page.getByRole('button', { name: /Post sale/ })
    await expect(postButton).toBeDisabled()
    await page.getByRole('button', { name: 'Confirm lots for Demo ColdCare' }).click()
    await expect(page.getByTestId('lots-confirmed')).toContainText('CC-H1-A')
    await expect(postButton).toBeEnabled()
    await postButton.click()

    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success).toContainText('Demo ColdCare')
    await expect(success).toContainText('₹65.00')

    // H1 register read + CSV export as the pharmacist.
    await signOut(page)
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    await page.goto('/prescriptions')
    await page.getByLabel('H1 from date').fill('2026-12-22')
    await page.getByLabel('H1 to date').fill('2026-12-22')
    await page.getByRole('button', { name: 'Load H1 register' }).click()
    const h1Panel = page.locator('.pos-h1-panel')
    await expect(h1Panel).toContainText('H1 E2E Patient')
    await expect(h1Panel).toContainText('Demo ColdCare')
    await expect(h1Panel).toContainText(invoiceNo)
    await expect(h1Panel).toContainText(reference)

    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export H1 CSV' }).click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toContain('h1-register')
    const stream = await download.createReadStream()
    let csv = ''
    for await (const chunk of stream) csv += chunk.toString()
    expect(csv).toContain('H1 E2E Patient')
    expect(csv).toContain('Demo ColdCare')
    expect(csv).toContain(invoiceNo)
    expect(csv).toContain(reference)
  })
})

test.describe('Connected POS — invoices & returns', () => {
  test('invoice search/detail shows lines, lots and tenders; receipt preview + reprint are logged; empty state; accountant is read-only', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    const para = await demoProduct(page, 'Demo Para 500')
    const customer = await demoCustomer(page)
    const sale = await apiCall<{ sale: { invoice_no: string } }>(page, '/sales', {
      method: 'POST',
      body: {
        idempotencyKey: `e2e-invoice-${Date.now()}`,
        customerId: customer.id,
        items: [{ productId: para.id, unitCode: 'pack', qtyUnits: 1 }],
        tenders: [{ mode: 'cash', amountPaise: 3000 }],
      },
    })
    const invoiceNo = sale.sale.invoice_no

    await page.goto(`/invoices?invoice=${invoiceNo}`)
    const detail = page.getByTestId('invoice-detail')
    await expect(detail).toBeVisible()
    await expect(detail.getByRole('heading', { name: new RegExp(invoiceNo) })).toBeVisible()
    await expect(detail).toContainText('Demo Customer')
    await expect(detail).toContainText('Demo Para 500')
    await expect(detail).toContainText('DP500-A')
    await expect(detail).toContainText('Cash')
    await expect(detail.getByTestId('print-events')).toContainText('No print attempts')

    // JSON receipt preview is a read: no print event is written yet.
    await detail.getByRole('button', { name: 'Preview receipt (JSON)' }).click()
    await expect(detail.getByTestId('receipt-preview')).toBeVisible()
    await expect(detail.getByTestId('receipt-preview')).toContainText(invoiceNo)
    await expect(detail.getByTestId('print-events')).toContainText('No print attempts')

    // Reprint renders the original invoice and appends a print event.
    await detail.getByRole('button', { name: 'Reprint A4' }).click()
    await expect(page.frameLocator('iframe[title="Printable receipt"]').locator('body')).toContainText(invoiceNo)
    await expect(detail.getByTestId('print-events')).toContainText('Reprint')
    await expect(detail.getByTestId('print-events')).toContainText('a4')

    // Empty state from a real filter, then clear to find the invoice again.
    await page.getByLabel('Invoice number').fill('NO-SUCH-INVOICE-999')
    await page.getByRole('button', { name: 'Search invoices' }).click()
    await expect(page.locator('.pos-list-panel')).toContainText('No invoices match these filters.')
    await page.getByRole('button', { name: 'Clear' }).click()
    await expect(page.locator('.pos-list-panel')).toContainText(invoiceNo)

    // Accountant: full read of the invoice, but no return, void or receipt/reprint controls.
    await signOut(page)
    await signIn(page, 'accountant', 'Accountant#2026')
    await page.goto(`/invoices?invoice=${invoiceNo}`)
    const accountantDetail = page.getByTestId('invoice-detail')
    await expect(accountantDetail).toBeVisible()
    await expect(accountantDetail).toContainText('Demo Para 500')
    await expect(accountantDetail).toContainText('DP500-A')
    await expect(accountantDetail.getByRole('button', { name: /Create return/ })).toHaveCount(0)
    await expect(accountantDetail.getByRole('button', { name: /Void invoice/ })).toHaveCount(0)
    await expect(accountantDetail.getByRole('button', { name: 'Reprint A4' })).toHaveCount(0)
    await expect(accountantDetail).toContainText('read-only access')
  })

  test('cashier creates a linked return; pharmacist dispositions the quarantined lot; owner void is blocked by returns and role is gated', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    const para = await demoProduct(page, 'Demo Para 500')
    const customer = await demoCustomer(page)
    // Derive the cash tender from the real quote instead of a hardcoded ₹60: with earlier specs'
    // stock use, a 2-pack FEFO sale can span DP500-A (₹30/pack) and DP500-B (₹32/pack), so the
    // invoice total can be ₹62 (or ₹60 if both packs come from DP500-A). The quote keeps this
    // pre-existing journey correct regardless of earlier stock consumption (e.g. ui-orders.spec).
    const quote = await apiCall<{ totals: { totalPaise: number } }>(page, '/sales/quote', {
      method: 'POST',
      body: { customerId: customer.id, items: [{ productId: para.id, unitCode: 'pack', qtyUnits: 2 }] },
    })
    const sale = await apiCall<{ sale: { invoice_no: string } }>(page, '/sales', {
      method: 'POST',
      body: {
        idempotencyKey: `e2e-return-${Date.now()}`,
        customerId: customer.id,
        items: [{ productId: para.id, unitCode: 'pack', qtyUnits: 2 }],
        tenders: [{ mode: 'cash', amountPaise: quote.totals.totalPaise }],
      },
    })
    const invoiceNo = sale.sale.invoice_no

    await page.goto(`/invoices?invoice=${invoiceNo}`)
    const detail = page.getByTestId('invoice-detail')
    await expect(detail).toBeVisible()
    const returns = detail.getByTestId('returns-section')
    await expect(returns).toContainText('No returns recorded')

    await detail.getByLabel('Return quantity for Demo Para 500').fill('10')
    await detail.getByLabel('Refund mode').selectOption('cash')
    await detail.getByLabel('Return reason').fill('E2E damaged strip')
    await detail.getByRole('button', { name: 'Create return' }).click()

    await expect(returns).toContainText('RET-')
    await expect(returns).toContainText('E2E damaged strip')
    await expect(returns).toContainText('Quarantined — awaiting disposition')
    await expect(returns).toContainText('Awaiting pharmacist disposition')
    await expect(detail.getByRole('button', { name: /Record decision for batch/ })).toHaveCount(0)

    // Pharmacist: record the quarantine disposition.
    await signOut(page)
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    await page.goto(`/invoices?invoice=${invoiceNo}`)
    const phDetail = page.getByTestId('invoice-detail')
    await expect(phDetail).toBeVisible()
    await phDetail.getByLabel('Disposition for batch DP500-A', { exact: true }).selectOption('disposed')
    await phDetail.getByLabel('Disposition reason for batch DP500-A', { exact: true }).fill('E2E damaged strip destroyed')
    await phDetail.getByRole('button', { name: 'Record decision for batch DP500-A' }).click()
    const phReturns = phDetail.getByTestId('returns-section')
    await expect(phReturns).toContainText('Disposed / destroyed')
    await expect(phReturns).toContainText('E2E damaged strip destroyed')
    await expect(phDetail.getByRole('button', { name: /Record decision for batch/ })).toHaveCount(0)
    // Voiding is owner-only; the pharmacist does not see the control.
    await expect(phDetail.getByRole('button', { name: 'Void invoice' })).toHaveCount(0)

    // Owner: no return.disposition authority; void is blocked by linked returns; cash refund needs an open shift.
    await signOut(page)
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto(`/invoices?invoice=${invoiceNo}`)
    const ownerDetail = page.getByTestId('invoice-detail')
    await expect(ownerDetail).toBeVisible()
    await expect(ownerDetail.getByTestId('returns-section')).toContainText('Disposed / destroyed')
    await expect(ownerDetail.getByRole('button', { name: /Record decision for batch/ })).toHaveCount(0)

    await ownerDetail.getByRole('button', { name: 'Void invoice' }).click()
    await ownerDetail.getByLabel('Void reason').fill('E2E void attempt')
    await ownerDetail.getByRole('button', { name: 'Confirm void' }).click()
    await expect(page.getByText('A sale with returns cannot be voided')).toBeVisible()
    await expect(page.getByText('Reverse the remaining quantity through a sales return instead')).toBeVisible()
    await expect(ownerDetail.getByRole('heading', { name: new RegExp(invoiceNo) })).toContainText('Posted')

    // Owner can create a return (return.create) and the cash refund lands in the open store shift,
    // but the new quarantined lot still awaits a pharmacist's disposition.
    await ownerDetail.getByLabel('Return quantity for Demo Para 500').fill('10')
    await ownerDetail.getByLabel('Return reason').fill('E2E owner cash refund')
    await ownerDetail.getByRole('button', { name: 'Create return' }).click()
    await expect(ownerDetail.getByTestId('returns-section')).toContainText('E2E owner cash refund')
    await expect(ownerDetail.getByTestId('returns-section')).toContainText('Quarantined — awaiting disposition')
    await expect(ownerDetail.getByRole('button', { name: /Record decision for batch/ })).toHaveCount(0)
  })

  test('UPI tender posts from billing, then the owner voids the invoice and the linked void persists', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await page.getByLabel('Search products').fill('Para 650')
    await page.getByRole('button', { name: 'Add Demo Para 650' }).click()
    await expect(page.getByTestId('bill-total')).toHaveText('₹36.00')

    // Split the payment in the UI: zero cash, UPI for the full amount with a reference.
    await page.getByLabel('Cash amount').fill('0')
    await page.getByLabel('UPI amount').fill('36.00')
    await page.getByLabel('UPI reference').fill(`UPI-E2E-${Date.now()}`)
    await expect(page.getByTestId('tender-summary')).toContainText('₹36.00')
    await page.getByRole('button', { name: 'Confirm lots for Demo Para 650' }).click()
    await expect(page.getByTestId('lots-confirmed')).toContainText('DP650-A')
    await page.getByRole('button', { name: /Post sale/ }).click()

    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success).toContainText('UPI')
    await signOut(page)

    await signIn(page, 'owner', 'Owner#2026')
    await page.goto(`/invoices?invoice=${invoiceNo}`)
    const detail = page.getByTestId('invoice-detail')
    await expect(detail).toBeVisible()
    await detail.getByRole('button', { name: 'Void invoice' }).click()
    await detail.getByLabel('Void reason').fill('E2E duplicate billing')
    await detail.getByRole('button', { name: 'Confirm void' }).click()

    await expect(page.getByText(`Invoice ${invoiceNo} voided`)).toBeVisible()
    await expect(detail.getByRole('heading', { name: new RegExp(invoiceNo) })).toContainText('Voided')
    await expect(detail).toContainText('E2E duplicate billing')
    await expect(detail.getByRole('button', { name: 'Void invoice' })).toHaveCount(0)

    // Persisted across a reload: the invoice is voided and the void reason is attached to it.
    await page.reload()
    const reloaded = page.getByTestId('invoice-detail')
    await expect(reloaded).toBeVisible()
    await expect(reloaded.getByRole('heading', { name: new RegExp(invoiceNo) })).toContainText('Voided')
    await expect(reloaded).toContainText('E2E duplicate billing')
  })
})
