import { test, expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * MD-06 (#9) — composition reference lookup with prescriber-authorized Rx substitution.
 *
 * Real browser journey against a locally-seeded synthetic store:
 *   owner imports synthetic products/lots + captures an Rx
 *   pharmacist verifies the Rx; reference lookup shows exact vs near mismatch reasons
 *   cashier attempts the replacement without approval → blocked (RX_SUBSTITUTION_NOT_APPROVED)
 *   pharmacist requests substitution → records documented prescriber approval → separately verifies
 *   cashier dispenses the chosen replacement → invoice keeps the substitution reference
 *   pharmacist opens the prescription → original request + chosen product + approvals + invoice dispatch references retained
 * Synthetic fixtures only; no real-drug legal claims.
 */

const P = {
  source: { sourceId: 'MD06-SRC', skuCode: 'E2E-MD06-PARA-500', name: 'E2E MD06 Para 500', brand: 'E2E MD06 Source Labs' },
  exact: { sourceId: 'MD06-ALT', skuCode: 'E2E-MD06-PARA-500-ALT', name: 'E2E MD06 Para 500 Alt', brand: 'E2E MD06 Alt Labs' },
  stronger: { sourceId: 'MD06-650', skuCode: 'E2E-MD06-PARA-650', name: 'E2E MD06 Para 650', brand: 'E2E MD06 Strong Labs' },
  extended: { sourceId: 'MD06-XR', skuCode: 'E2E-MD06-PARA-500-XR', name: 'E2E MD06 Para 500 XR', brand: 'E2E MD06 XR Labs' },
  unverified: { sourceId: 'MD06-UNV', skuCode: 'E2E-MD06-PARA-500-UNV', name: 'E2E MD06 Para 500 Unverified', brand: 'E2E MD06 Unverified Labs' },
} as const

const FIXTURE_DIR = resolve(process.cwd(), 'tests', 'fixtures', 'md06-composition')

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

async function logout(page: Page): Promise<void> {
  await apiCall(page, '/auth/logout', { method: 'POST', body: {} })
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}

async function selectOptionContaining(page: Page, testId: string, needle: string): Promise<void> {
  const select = page.getByTestId(testId)
  await expect(select).toBeVisible()
  const value = await select.evaluate((element, search) => {
    const option = [...(element as HTMLSelectElement).options].find((candidate) => (candidate.textContent ?? '').includes(search))
    return option?.value ?? ''
  }, needle)
  expect(value, `option containing ${needle} for ${testId}`).not.toBe('')
  await select.selectOption(value)
}

test('MD-06 composition reference lookup, prescriber-approved + pharmacist-verified Rx substitution, blocked dispense, and retained invoice/prescription references', async ({ page }) => {
  // ── Owner: import synthetic fixture catalogue + lots and capture one prescription ──────────────
  await signIn(page, 'owner', 'Owner#2026')
  // Owner baseline has no clinical rx.verify → composition reference workspace is not in the owner nav.
  await expect(page.getByRole('link', { name: 'Composition lookup' })).toHaveCount(0)

  const productsCsv = readFileSync(join(FIXTURE_DIR, 'products.csv'), 'utf8')
  const lotsCsv = readFileSync(join(FIXTURE_DIR, 'lots.csv'), 'utf8')
  const staged = await apiCall(page, '/imports', {
    method: 'POST',
    body: {
      files: [
        { dataset: 'products', filename: 'md06-products.csv', contentBase64: Buffer.from(productsCsv, 'utf8').toString('base64') },
        { dataset: 'opening_lots', filename: 'md06-lots.csv', contentBase64: Buffer.from(lotsCsv, 'utf8').toString('base64') },
      ],
      sourceLabel: 'MD-06 synthetic e2e fixture',
      notes: 'Synthetic composition reference / Rx substitution acceptance fixture',
    },
  })
  expect(staged.status, JSON.stringify(staged.body)).toBe(200)
  const approvedImport = await apiCall(page, `/imports/${staged.body.batch.id}/approve`, { method: 'POST', body: { idempotencyKey: 'md06-e2e-import-1' } })
  expect(approvedImport.status, JSON.stringify(approvedImport.body)).toBe(200)

  const productList = await apiCall<{ items: Array<{ id: string; skuCode: string; name: string }> }>(page, '/products?q=E2E%20MD06&limit=100')
  expect(productList.status).toBe(200)
  const bySku = new Map(productList.body.items.map((item) => [item.skuCode, item]))
  const source = bySku.get(P.source.skuCode)
  const exact = bySku.get(P.exact.skuCode)
  const stronger = bySku.get(P.stronger.skuCode)
  const extended = bySku.get(P.extended.skuCode)
  const unverified = bySku.get(P.unverified.skuCode)
  expect(source, JSON.stringify([...bySku.keys()])).toBeTruthy()
  expect(exact).toBeTruthy()
  expect(stronger).toBeTruthy()
  expect(extended).toBeTruthy()
  expect(unverified).toBeTruthy()

  const captured = await apiCall(page, '/prescriptions', {
    method: 'POST',
    body: {
      patient: { name: 'E2E MD06 Synthetic Patient', age: 39, gender: 'F', phone: '9000000911', address: '11 Synthetic Street' },
      prescriber: { name: 'Dr E2E MD06 Synthetic', regNo: 'REG-E2E-MD06', address: '12 Synthetic Clinic Road' },
      rxDate: '2026-12-20',
      reference: 'RX-E2E-MD06-001',
      notes: 'Synthetic MD-06 browser journey',
      lines: [{ productId: source!.id, authorizedQtyBase: 10, prescribedText: 'Synthetic prescribed item' }],
    },
  })
  expect(captured.status, JSON.stringify(captured.body)).toBe(200)
  const rxId = captured.body.id as string
  const lineId = captured.body.lines[0].id as string
  await logout(page)

  // ── Pharmacist: verify the prescription, then leave before the substitution workflow ───────────
  await signIn(page, 'pharmacist', 'Pharmacist#2026')
  await expect(page.getByRole('link', { name: 'Composition lookup' })).toBeVisible()
  const verifiedRx = await apiCall(page, `/prescriptions/${rxId}/verify`, { method: 'POST', body: {} })
  expect(verifiedRx.status, JSON.stringify(verifiedRx.body)).toBe(200)
  await logout(page)

  // ── Cashier: replacement without prescriber approval is blocked before any sale/stock change ───
  await signIn(page, 'cashier', 'Cashier#2026')
  // Other e2e journeys may already have posted invoices in this shared seeded store; compare before/after rather than assuming zero.
  const salesBeforeBlocked = await apiCall<{ total: number }>(page, '/sales?limit=5')
  expect(salesBeforeBlocked.status).toBe(200)
  const totalSalesBeforeBlocked = salesBeforeBlocked.body.total
  const blocked = await apiCall(page, '/sales', {
    method: 'POST',
    body: { idempotencyKey: 'e2e-md06-blocked-no-approval', prescriptionId: rxId, items: [{ productId: exact!.id, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 50000 }] },
  })
  expect(blocked.status, JSON.stringify(blocked.body)).toBe(409)
  expect(blocked.body.error.code).toBe('RX_SUBSTITUTION_NOT_APPROVED')
  expect(blocked.body.error.details).toMatchObject({ reason: 'NO_SUBSTITUTION_REQUEST', replacementProductId: exact!.id, originalProductId: source!.id })
  const salesAfterBlocked = await apiCall<{ total: number }>(page, '/sales?limit=5')
  expect(salesAfterBlocked.body.total).toBe(totalSalesBeforeBlocked)
  // Cashier has no rx.verify: nav entry hidden and direct URL is refused.
  await expect(page.getByRole('link', { name: 'Composition lookup' })).toHaveCount(0)
  await page.goto('/composition-reference')
  await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()
  await logout(page)

  // ── Pharmacist: reference lookup + near-miss mismatches, then the documented substitution workflow ──
  await signIn(page, 'pharmacist', 'Pharmacist#2026')
  await page.goto('/composition-reference')
  await expect(page.getByTestId('composition-page')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Composition reference & Rx substitution', exact: true })).toBeVisible()

  // Different release formulation → no exact reference match; near miss explains RELEASE_TYPE_MISMATCH.
  await page.getByTestId('composition-search-input').fill('E2E MD06 Para 500 XR')
  await page.getByTestId('composition-search-submit').click()
  await expect(page.getByTestId(`composition-group-${extended!.id}`)).toBeVisible()
  await page.getByTestId(`composition-group-${extended!.id}`).click()
  await expect(page.getByTestId('composition-result')).toContainText(P.extended.name)
  await expect(page.getByTestId('composition-no-exact')).toBeVisible()
  await expect(page.getByTestId('composition-no-exact')).toContainText('No exact composition reference match')
  await expect(page.getByTestId('composition-exact-list')).not.toContainText(P.exact.name)
  await expect(page.getByTestId(`near-match-${exact!.id}`)).toBeVisible()
  await expect(page.getByTestId(`near-match-${exact!.id}`)).toContainText('RELEASE_TYPE_MISMATCH')
  await expect(page.getByTestId(`near-match-${exact!.id}`)).toContainText('Release characteristics')
  await expect(page.getByTestId('exact-count')).toHaveText('0 exact')

  // Different strength → no exact reference match; near miss explains strength mismatch.
  await page.getByTestId('composition-search-input').fill('E2E MD06 Para 650')
  await page.getByTestId('composition-search-submit').click()
  await expect(page.getByTestId(`composition-group-${stronger!.id}`)).toBeVisible()
  await page.getByTestId(`composition-group-${stronger!.id}`).click()
  await expect(page.getByTestId('composition-no-exact')).toBeVisible()
  await expect(page.getByTestId('composition-exact-list')).not.toContainText(P.source.name)
  await expect(page.getByTestId(`near-match-${source!.id}`)).toContainText('STRENGTH_MISMATCH')
  await expect(page.getByTestId('exact-count')).toHaveText('0 exact')

  // Deep link from the prescription line: source product + exact matches + near misses with stock/price comparison.
  await page.goto(`/composition-reference?productId=${source!.id}&prescriptionId=${rxId}&lineId=${lineId}`)
  await expect(page.getByTestId('composition-context-summary')).toContainText('RX-E2E-MD06-001')
  await expect(page.getByTestId('composition-context-summary')).toContainText(P.source.name)
  await expect(page.getByTestId('composition-exact-list')).toContainText(P.exact.name)
  await expect(page.getByTestId('composition-exact-list')).not.toContainText(P.stronger.name)
  await expect(page.getByTestId('composition-exact-list')).not.toContainText(P.extended.name)
  const exactCard = page.getByTestId(`composition-match-${exact!.id}`)
  await expect(exactCard).toBeVisible()
  await expect(exactCard).toContainText('Substitution permitted')
  await expect(exactCard).toContainText('Why it matched:')
  await expect(exactCard).toContainText('Active ingredients and per-ingredient strengths match exactly')
  await expect(exactCard).toContainText('Release characteristics match (Immediate)')
  await expect(page.getByTestId('composition-result')).toContainText('100 base units') // source stock shown for comparison
  await expect(exactCard).toContainText('50 base units')
  await expect(exactCard).toContainText('₹85.00')
  await expect(exactCard).toContainText('₹80.00')
  const unverifiedCard = page.getByTestId(`composition-match-${unverified!.id}`)
  await expect(unverifiedCard).toContainText('Reference only')
  await expect(unverifiedCard).toContainText('CLASSIFICATION_UNVERIFIED')
  await expect(unverifiedCard.getByTestId(`request-substitution-${unverified!.id}`)).toBeDisabled()
  await expect(page.getByTestId(`near-match-${stronger!.id}`)).toContainText('STRENGTH_MISMATCH')
  await expect(page.getByTestId(`near-match-${extended!.id}`)).toContainText('RELEASE_TYPE_MISMATCH')
  // Lookup is read-only: nothing is auto-swapped and no substitution exists yet.
  await expect(page.getByTestId('composition-subs-section')).toContainText('No substitution requests for this prescription yet')

  // Request substitution for the eligible exact alt (the replacement is chosen explicitly — no auto swap).
  await page.getByTestId('composition-request-reason').fill('Synthetic source brand unavailable; same-composition alternative proposed (E2E)')
  await page.getByTestId(`request-substitution-${exact!.id}`).click()
  const card = page.locator('[data-testid^="substitution-card-"]').first()
  await expect(card).toBeVisible()
  await expect(card.getByTestId('substitution-status')).toHaveText('Requested')
  await expect(card).toContainText(P.source.name)
  await expect(card).toContainText(P.exact.name)
  await expect(card).toContainText('Why it matched:')

  // Capture documented prescriber approval (method, reference, time, notes).
  await expect(card.getByTestId('approval-submit')).toBeDisabled()
  await card.getByLabel('Approval method').selectOption('phone')
  await card.getByLabel('Approval reference (required)').fill('CALL-E2E-MD06-001')
  await card.getByLabel('Approved at (local date & time)').fill('2026-12-22T08:30')
  await card.getByLabel('Notes (optional)').fill('Prescriber confirmed the same-composition alternative by phone (synthetic).')
  await card.getByTestId('approval-submit').click()
  await expect(card.getByTestId('substitution-status')).toHaveText('Prescriber approved')
  await expect(card).toContainText('CALL-E2E-MD06-001')
  await expect(card).toContainText('Phone call')
  await expect(card).toContainText('Not yet verified')

  // Separate pharmacist verification makes the replacement dispenseable.
  await card.getByLabel('Verification note (optional)').fill('Composition reference and replacement product matched; verified against the prescription (synthetic).')
  await card.getByTestId('verify-submit').click()
  await expect(card.getByTestId('substitution-status')).toHaveText('Verified')
  await expect(card).toContainText('Verified by')
  await expect(card).toContainText('Composition reference and replacement product matched')
  await expect(card).toContainText('No dispense yet')
  const subId = (await card.getAttribute('data-testid'))!.replace('substitution-card-', '')
  await logout(page)

  // ── Cashier: now the exact replacement dispenses against the original Rx line; invoice retains the references ──
  await signIn(page, 'cashier', 'Cashier#2026')
  const quote = await apiCall(page, '/sales/quote', { method: 'POST', body: { prescriptionId: rxId, items: [{ productId: exact!.id, unitCode: 'tablet', qtyUnits: 1 }] } })
  expect(quote.status, JSON.stringify(quote.body)).toBe(200)
  const totalPaise = quote.body.totals.totalPaise as number
  const sold = await apiCall(page, '/sales', {
    method: 'POST',
    body: { idempotencyKey: 'e2e-md06-approved-sale', prescriptionId: rxId, items: [{ productId: exact!.id, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: totalPaise }] },
  })
  expect(sold.status, JSON.stringify(sold.body)).toBe(200)
  const saleId = sold.body.sale.id as string
  const invoiceNo = sold.body.sale.invoice_no as string
  const saleLineId = sold.body.lines[0].id as string
  expect(sold.body.lines[0]).toMatchObject({ product_id: exact!.id, substitution_id: subId, substituted_for_product_id: source!.id, prescription_line_id: lineId })
  expect(sold.body.lines[0].substitution.originalProductName).toBe(P.source.name)
  expect(sold.body.sale.prescriptionReference).toBe('RX-E2E-MD06-001')

  await page.goto(`/invoices?invoice=${encodeURIComponent(invoiceNo)}`)
  await expect(page.getByTestId('invoice-detail')).toBeVisible()
  await expect(page.getByTestId('invoice-detail')).toContainText(invoiceNo)
  await expect(page.getByTestId('invoice-detail')).toContainText('RX-E2E-MD06-001')
  const invoiceRef = page.getByTestId(`invoice-substitution-${saleLineId}`)
  await expect(invoiceRef).toBeVisible()
  await expect(invoiceRef).toContainText('Rx substitution')
  await expect(invoiceRef).toContainText(P.source.name)
  await expect(invoiceRef).toContainText('CALL-E2E-MD06-001')
  await expect(invoiceRef).toContainText('phone call')
  await expect(invoiceRef).toContainText('Pharmacist verified')
  await expect(invoiceRef).not.toContainText('Dr E2E MD06 Synthetic')
  await expect(invoiceRef).not.toContainText('E2E MD06 Synthetic Patient')
  await logout(page)

  // ── Pharmacist: prescription keeps the original request + chosen product + approvals + invoice reference ──
  await signIn(page, 'pharmacist', 'Pharmacist#2026')
  await page.goto('/prescriptions')
  await page.locator('input[name="rxQ"]').fill('RX-E2E-MD06-001')
  await page.getByRole('button', { name: /^Search$/ }).click()
  await expect(page.getByRole('button', { name: 'Open prescription RX-E2E-MD06-001' })).toBeVisible()
  await page.getByRole('button', { name: 'Open prescription RX-E2E-MD06-001' }).click()
  await expect(page.getByTestId('rx-detail')).toBeVisible()
  await expect(page.getByTestId('rx-status')).toHaveText('Partially fulfilled')
  const rxSubs = page.getByTestId('rx-substitutions')
  await expect(rxSubs).toBeVisible()
  await expect(rxSubs).toContainText('MD-06 composition substitutions')
  await expect(rxSubs).toContainText(P.source.name)
  await expect(rxSubs).toContainText(P.exact.name)
  await expect(rxSubs).toContainText('CALL-E2E-MD06-001')
  await expect(rxSubs).toContainText('phone call')
  await expect(rxSubs).toContainText('Prescriber confirmed the same-composition alternative by phone (synthetic).')
  await expect(rxSubs).toContainText('Composition reference and replacement product matched')
  await expect(rxSubs).toContainText(invoiceNo)
  await expect(rxSubs).toContainText('Verified')
  await expect(page.getByTestId(`rx-substitution-${subId}`)).toBeVisible()
  // Prescription line retains the original prescribed product and its remaining quantity (9 of 10).
  const lineRow = page.locator('.pos-rx-lines tbody tr').first()
  await expect(lineRow).toContainText(P.source.name)
  await expect(lineRow).toContainText('9 base')
  // The matched line links to the composition reference lookup with Rx context.
  await page.getByTestId(`rx-composition-link-${lineId}`).click()
  await expect(page).toHaveURL(/\/composition-reference\?/)
  await expect(page.getByTestId('composition-context-summary')).toContainText('RX-E2E-MD06-001')
  await logout(page)
})
