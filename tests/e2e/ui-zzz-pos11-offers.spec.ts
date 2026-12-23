import { test, expect, type Page } from '@playwright/test'

/**
 * POS-11 — offers & institutional quotations UI against the real local API and
 * seeded demo data. One owner-created category offer is applied to an eligible
 * row in counter billing (with the "why"), and one institutional quotation is
 * created, accepted and converted into a normal invoice through the actual UI.
 * All fixtures are synthetic (Demo Clinic / Demo Vitamin C).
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
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}

async function apiCall<T = any>(page: Page, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  return page.evaluate(
    async ({ path, init }) => {
      const session = await fetch('/api/auth/session').then((r) => r.json())
      const res = await fetch(`/api${path}`, {
        method: init.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': session.csrfToken ?? '' },
        credentials: 'same-origin',
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`API ${path} failed ${res.status}: ${text}`)
      return text ? JSON.parse(text) : null
    },
    { path, init },
  )
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

test.describe('POS-11 offers & quotations UI', () => {
  test('owner creates a category offer; cashier sees it applied to the eligible row with why, can exclude it, and posts the discounted bill', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/offers')
    await expect(page.getByRole('heading', { name: 'Offers & quotations', exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Discounts & offers/ })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('No offers or promotions yet.')).toBeVisible()

    await page.getByRole('button', { name: 'New offer' }).click()
    await expect(page.getByRole('heading', { name: 'Create a discount or non-drug promotion' })).toBeVisible()
    await page.locator('input[name="offerCode"]').fill('E2E-INST15')
    await page.locator('input[name="offerName"]').fill('E2E Institution 15%')
    await page.locator('input[name="offerCustomerCategory"]').fill('institution')
    await page.locator('input[name="offerProductCategory"]').fill('Wellness')
    await page.locator('input[name="offerDiscountValue"]').fill('15')
    await page.locator('input[name="offerPriority"]').fill('5')
    await page.getByRole('button', { name: 'Create offer' }).click()
    await expect(page.getByText(/Offer E2E-INST15 created\./)).toBeVisible()
    const rulesTable = page.getByRole('table', { name: 'Discount and offer rules' })
    const ruleRow = rulesTable.getByRole('row', { name: /E2E Institution 15%/ })
    await expect(ruleRow).toContainText('E2E-INST15')
    await expect(ruleRow).toContainText('customer category “institution”')
    await expect(ruleRow).toContainText('product category “Wellness”')
    await expect(ruleRow).toContainText('15% off eligible lines')
    await expect(ruleRow).toContainText('Active')
    // The rule is effective-dated with the current business date as start.
    await expect(page.locator('input[name="offerCode"]')).toHaveCount(0)
    expect(await noHorizontalOverflow(page)).toBe(true)

    // Read-only finance role can view the rule but gets no management controls.
    await signOut(page)
    await signIn(page, 'accountant', 'Accountant#2026')
    await page.goto('/offers')
    await expect(page.getByText(/Offers are owner-authorized pricing rules/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'New offer' })).toHaveCount(0)
    await expect(rulesTable.getByRole('row', { name: /E2E Institution 15%/ })).toBeVisible()

    // Cashier: the eligible Wellness row gets the offer, with the why, in counter billing.
    await signOut(page)
    await signIn(page, 'cashier', 'Cashier#2026')
    const clinic = await apiCall<{ items: Array<{ id: string; name: string }> }>(page, '/customers?q=Demo%20Clinic')
    const clinicId = clinic.items.find((c) => c.name === 'Demo Clinic (Synthetic)')?.id
    expect(clinicId).toBeTruthy()
    await page.goto('/billing')
    await page.getByLabel('Search products').fill('Vitamin C')
    await page.getByTestId('product-result').filter({ hasText: 'Demo Vitamin C' }).first().waitFor()
    await page.getByRole('button', { name: 'Add Demo Vitamin C' }).click()
    const cartLine = page.getByTestId('cart-line').filter({ hasText: 'Demo Vitamin C' })
    await expect(cartLine).toBeVisible()
    await expect(page.getByTestId('bill-total')).toHaveText('₹42.00')
    // Retail/demo individual customer is not eligible → no offer panel/discount.
    await page.getByLabel('Customer (optional)').selectOption({ index: 0 }).catch(() => undefined)
    await page.getByLabel('Customer (optional)').selectOption(clinicId!)

    const offersPanel = page.getByRole('region', { name: 'Eligible offers' })
    await expect(offersPanel).toBeVisible()
    await expect(offersPanel).toContainText('E2E Institution 15%')
    await expect(offersPanel).toContainText('E2E-INST15')
    await expect(offersPanel).toContainText('customer category “institution”')
    await expect(offersPanel).toContainText('product category “Wellness”')
    await expect(offersPanel).toContainText('−₹6.30')
    await expect(page.getByTestId('bill-total')).toHaveText('₹35.70') // 42.00 − 15% (6.30)
    // 15% exceeds the 10% cashier line threshold, but an owner-authorized offer needs no override.
    await expect(page.getByText('Discount exceeds your role limit')).toHaveCount(0)

    // Unticking the offer excludes it (explicit selection): price returns to the catalogue total.
    const offerCheckbox = offersPanel.locator('input[type="checkbox"]').first()
    await expect(offerCheckbox).toBeChecked()
    await offerCheckbox.click() // untick: explicit selection → quote recomputes at the catalogue total
    await expect(page.getByTestId('bill-total')).toHaveText('₹42.00')
    const offersAfter = page.getByRole('region', { name: 'Eligible offers' })
    await expect(offersAfter.locator('input[type="checkbox"]').first()).not.toBeChecked()
    await expect(offersAfter.getByRole('button', { name: 'Use best offers' })).toBeVisible()
    // "Use best offers" restores the auto-applied eligible offer.
    await offersAfter.getByRole('button', { name: 'Use best offers' }).click()
    await expect(page.getByTestId('bill-total')).toHaveText('₹35.70')
    await expect(page.getByRole('region', { name: 'Eligible offers' }).locator('input[type="checkbox"]').first()).toBeChecked()

    // Post the discounted bill: cash defaults to the discounted total.
    await expect(page.getByLabel('Cash amount')).toHaveValue('35.70')
    const confirmLots = page.getByRole('button', { name: 'Confirm lots for Demo Vitamin C' })
    if (await confirmLots.count()) await confirmLots.click()
    await page.getByRole('button', { name: /Post sale/ }).click()
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    await expect(success.getByRole('heading', { name: 'Sale posted' })).toBeVisible()
    await expect(success).toContainText('Demo Clinic (Synthetic)')
    await expect(success).toContainText('Demo Vitamin C')
    await expect(success).toContainText('₹35.70')
    // The posted sale carries the offer snapshot (auditable "why"), verified through the real API.
    const invoiceNo = /DEMO\d{4,}/.exec(await success.innerText())?.[0]
    expect(invoiceNo).toBeTruthy()
    const list = await apiCall<{ items: Array<{ id: string; invoice_no: string }> }>(page, `/sales?invoiceNo=${encodeURIComponent(invoiceNo!)}`)
    const saleId = list.items.find((s) => s.invoice_no === invoiceNo)?.id
    expect(saleId).toBeTruthy()
    const detail = await apiCall<{ sale: { total_paise: number; discount_paise: number }; offers: Array<{ code: string; discountPaise: number; why: string }>; lines: Array<{ offer_discount_paise: number }> }>(page, `/sales/${saleId}`)
    expect(detail.sale.total_paise).toBe(3570)
    expect(detail.sale.discount_paise).toBe(630)
    expect(detail.offers[0]).toMatchObject({ code: 'E2E-INST15', discountPaise: 630 })
    expect(detail.offers[0].why).toContain('customer category “institution”')
    expect(detail.lines[0].offer_discount_paise).toBe(630)
  })

  test('cashier creates an institutional quotation, records acceptance and converts it after the shared price/lot revalidation', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    const clinic = await apiCall<{ items: Array<{ id: string; name: string }> }>(page, '/customers?q=Demo%20Clinic')
    const clinicId = clinic.items.find((c) => c.name === 'Demo Clinic (Synthetic)')?.id
    expect(clinicId).toBeTruthy()

    await page.goto('/offers')
    await page.getByRole('tab', { name: /Institutional quotations/ }).click()
    await expect(page.getByText('No institutional quotations yet.')).toBeVisible()
    await page.getByRole('button', { name: 'New quotation' }).click()
    await expect(page.getByRole('heading', { name: 'Create an institutional quotation' })).toBeVisible()
    await page.locator('select[name="quoteCustomer"]').selectOption(clinicId!)
    const productSelect = page.locator('select[name^="quoteProduct-"]').first()
    await expect(productSelect.locator('option', { hasText: 'Demo Vitamin C' })).toHaveCount(1)
    await productSelect.selectOption({ label: 'Demo Vitamin C — DEMO-VITC-500' })
    await expect(page.locator('select[name^="quoteUnit-"]').first()).toHaveValue('pack')
    await page.locator('input[name^="quoteQty-"]').first().fill('2')
    await page.locator('input[name^="quotePrice-"]').first().fill('40.00') // negotiated ₹40/pack vs MRP ₹42
    await page.locator('textarea[name="quoteNotes"]').fill('E2E institutional negotiated quote')
    await page.locator('textarea[name="quoteTerms"]').fill('Valid 10 days; subject to stock availability at billing')
    await page.getByRole('button', { name: 'Create quotation' }).click()
    await expect(page.getByText(/Quotation QT-0001 created for Demo Clinic \(Synthetic\) — ₹80\.00/)).toBeVisible()
    await expect(page.getByRole('heading', { name: /QT-0001 · Demo Clinic \(Synthetic\)/ })).toContainText('Open')
    const detail = page.getByRole('region', { name: 'Quotation detail' })
    await expect(detail).toContainText('E2E institutional negotiated quote')
    await expect(detail).toContainText('₹80.00')
    await expect(detail.getByRole('row', { name: /Demo Vitamin C/ })).toContainText('₹40.00')
    await expect(detail.getByRole('row', { name: /Demo Vitamin C/ })).toContainText('₹80.00')
    // Open quote offers accept/cancel, not convert yet.
    await expect(detail.getByRole('button', { name: 'Mark accepted' })).toBeVisible()
    await expect(detail.getByRole('button', { name: 'Convert to invoice' })).toHaveCount(0)

    await detail.getByLabel('Acceptance note').fill('Synthetic clinic accepted by phone')
    await detail.getByRole('button', { name: 'Mark accepted' }).click()
    await expect(page.getByText('Quotation QT-0001 marked accepted by the customer.')).toBeVisible()
    await expect(page.getByRole('heading', { name: /QT-0001 · Demo Clinic \(Synthetic\)/ })).toContainText('Accepted')
    await expect(detail).toContainText('accepted')
    // Accepted quote is locked for edits and ready to convert; tenders default to the quoted total.
    await expect(detail.getByRole('button', { name: 'Convert to invoice' })).toBeVisible()
    await expect(detail.locator('input[name="quoteTenderAmount"]')).toHaveValue('80.00')

    // Wrong tender is refused client-side before any conversion.
    await detail.locator('input[name="quoteTenderAmount"]').fill('79.00')
    await detail.getByRole('button', { name: 'Convert to invoice' }).click()
    await expect(page.getByText(/Tenders must equal the quoted total of ₹80\.00/)).toBeVisible()
    await detail.locator('input[name="quoteTenderAmount"]').fill('80.00')
    await detail.getByRole('button', { name: 'Convert to invoice' }).click()
    const convertNotice = page.getByText(/Invoice DEMO\d{4,} posted for ₹80\.00 from quotation QT-0001\./)
    await expect(convertNotice).toBeVisible()
    // Invoice numbers share the store series with other specs (the first test posted an invoice too).
    const convertText = await convertNotice.innerText()
    const invoiceNo = /DEMO\d{4,}/.exec(convertText)?.[0]
    expect(invoiceNo).toBeTruthy()
    await expect(page.getByRole('heading', { name: /QT-0001 · Demo Clinic \(Synthetic\)/ })).toContainText('Converted')
    await expect(detail.getByRole('link', { name: new RegExp(`Open invoice ${invoiceNo}`) })).toBeVisible()
    await expect(detail.getByRole('link', { name: new RegExp(`Open invoice ${invoiceNo}`) })).toContainText('₹80.00')
    await expect(detail.getByRole('button', { name: 'Convert to invoice' })).toHaveCount(0)

    // The converted invoice appears in the real sales API, linked to the quotation and carrying no auto offers.
    const list = await apiCall<{ items: Array<{ id: string; invoice_no: string }> }>(page, `/sales?invoiceNo=${encodeURIComponent(invoiceNo!)}`)
    const saleId = list.items.find((s) => s.invoice_no === invoiceNo)?.id
    expect(saleId).toBeTruthy()
    const sale = await apiCall<{ sale: { total_paise: number; quotation_id: string }; quotation: { quoteNo: string } | null; lines: Array<{ unit_price_paise: number; qty_units: number }>; offers: unknown[] }>(page, `/sales/${saleId}`)
    expect(sale.sale.total_paise).toBe(8000)
    expect(sale.quotation).toMatchObject({ quoteNo: 'QT-0001' })
    expect(sale.lines[0]).toMatchObject({ unit_price_paise: 4000, qty_units: 2 })
    expect(sale.offers).toEqual([])

    // The quotation list shows the converted state and the invoice number.
    await page.getByRole('tab', { name: /Institutional quotations/ }).click()
    const row = page.getByRole('table', { name: 'Institutional quotations' }).getByRole('row', { name: /QT-0001/ })
    await expect(row).toContainText('Converted')
    await expect(row).toContainText(invoiceNo!)
    expect(await noHorizontalOverflow(page)).toBe(true)
  })
})
