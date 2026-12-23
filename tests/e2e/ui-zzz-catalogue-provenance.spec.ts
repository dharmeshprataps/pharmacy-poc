import { test, expect, type Page } from '@playwright/test'

/**
 * MD-05 — Catalogue sources & versions (Settings-side product master screen).
 *
 * Real UI against the real local API and synthetic seeded store. Runs LAST
 * (`ui-zzz-…`) because it imports source batches, adds review items and changes
 * the classification of sold seeded medicine DEMO-PARA-500; the shared seeded
 * E2E store is otherwise reused by all specs.
 *
 * Covers: owner versioned source import (reliable + unverified + malformed rows),
 * review queue visibility, provenance table + version history + snapshot diff,
 * pharmacist reviewer approval with a verified source (corrects the classification
 * effective today), prior sale snapshot unchanged, new sale refused with RX_REQUIRED,
 * owner versioned rollback, 1024 layout, and cashier/stock-clerk read-only RBAC.
 */

const OWNER = ['owner', 'Owner#2026'] as const
const PHARMACIST = ['pharmacist', 'Pharmacist#2026'] as const
const CASHIER = ['cashier', 'Cashier#2026'] as const
const STOCK = ['stockclerk', 'Stock#2026'] as const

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

async function csrfHeaders(page: Page): Promise<Record<string, string>> {
  const session = (await (await page.request.get('/api/auth/session')).json()) as { csrfToken: string }
  return { 'X-CSRF-Token': session.csrfToken }
}

async function apiGet<T = any>(page: Page, target: string): Promise<T> {
  const response = await page.request.get(target)
  expect(response.status(), `${target} -> ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function apiPost(page: Page, target: string, data: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await page.request.post(target, { headers: await csrfHeaders(page), data })
  const text = await response.text()
  return { status: response.status(), body: text ? JSON.parse(text) : null }
}

async function openProvenance(page: Page): Promise<void> {
  await page.goto('/catalogue-provenance')
  await expect(page.getByRole('heading', { name: 'Catalogue sources & versions', exact: true })).toBeVisible()
  await expect(page.getByTestId('md05-provenance-panel')).toBeVisible()
}

async function selectProduct(page: Page, productId: string): Promise<void> {
  await page.getByTestId('md05-product-select').selectOption(productId)
  await page.waitForTimeout(200)
}

const noHorizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

test.describe('MD-05 catalogue provenance & versioned updates UI', () => {
  test('owner imports reliable/unverified/malformed rows, sees held reviews + rejected rows + field provenance; pharmacist approves a verified classification correction; owner rolls back a version; prior sale snapshot survives; 1024 fits', async ({ page }) => {
    await signIn(page, ...OWNER)

    // A prior OTC sale of DEMO-PARA-500 (snapshot must survive the later correction).
    const para500 = (await apiGet<{ items: Array<{ id: string; skuCode: string }> }>(page, '/api/products?q=DEMO-PARA-500')).items.find((p) => p.skuCode === 'DEMO-PARA-500')!
    const quote = await apiPost(page, '/api/sales/quote', { items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }] })
    expect(quote.status, JSON.stringify(quote.body)).toBe(200)
    const total = Number(quote.body.totals.totalPaise)
    const priorSale = await apiPost(page, '/api/sales', {
      idempotencyKey: 'e2e-md05-prior-otc-sale',
      items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
    })
    expect(priorSale.status, JSON.stringify(priorSale.body)).toBe(200)
    const priorSaleId = priorSale.body.sale.id as string
    const priorSaleBefore = await apiGet<{ lines: Array<Record<string, any>> }>(page, `/api/sales/${priorSaleId}`)
    expect(priorSaleBefore.lines.find((line) => line.product_id === para500.id || line.productId === para500.id)?.schedule).toBe('otc')

    await openProvenance(page)
    await expect(page.getByText('Unverified classifications', { exact: true })).toBeVisible()
    await expect(page.getByTestId('md05-import-panel')).toBeVisible()
    await page.getByRole('button', { name: 'Show import forms' }).click()
    await expect(page.getByTestId('md05-import-feed')).toBeVisible()

    // ---- Import via the real UI: reliable new variant, unverified new variant, unverified restriction change and a malformed row. ----
    const rows = [
      {
        skuCode: 'E2E-PROV-1',
        product: { name: 'E2E Provenance Tablet', brand: 'Synthetic Labs', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null, splittable: true, defaultRack: 'Z-01' },
        rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'Synthetic regulator list 2026.12', storageClass: 'room' },
      },
      {
        skuCode: 'E2E-PROV-UNVERIFIED-1',
        product: { name: 'E2E Unverified Capsule', brand: 'Synthetic Labs', packSizeBase: 10, packLabel: 'Strip of 10 capsules', baseUnitLabel: 'capsule', barcode: null, splittable: true },
        rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: false, source: null },
      },
      { skuCode: 'DEMO-PARA-500', rule: { effectiveFrom: '2026-12-22', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: false, source: null } },
      { skuCode: 'E2E-PROV-BAD', product: { name: 'Bad' }, rule: { hsn: '12', gstRateBp: 0, schedule: 'otc' } },
    ]
    await page.getByLabel('Source label').fill('E2E synthetic feed')
    await page.getByLabel('Source reference').fill('E2E-FEED-1')
    await page.getByLabel('Source version (MAJOR.MINOR.PATCH)').fill('2026.12.1')
    await page.locator('#md05-feed-rows').fill(JSON.stringify(rows))
    await page.getByTestId('md05-import-feed').click()
    await expect(page.getByText(/Source batch CB-0001 received: 1 applied, 2 held for review, 1 rejected/)).toBeVisible()
    await expect(page.getByTestId('md05-review-queue')).toBeVisible()
    await expect(page.locator('article.md05-review')).toHaveCount(2)
    await expect(page.getByText('New variant', { exact: true })).toBeVisible()
    await expect(page.getByText('Changed restriction', { exact: true })).toBeVisible()

    // Rejected row retained on the batch (expand the batch).
    const batch = page.getByTestId('md05-batch-CB-0001')
    await batch.locator('summary').click()
    await expect(batch).toContainText('E2E-PROV-BAD')
    await expect(batch).toContainText('MALFORMED_SOURCE_RECORD')
    await expect(batch).toContainText('Partially applied')

    // ---- Reliable variant is live; selecting it shows per-field provenance, version v1 and its snapshot diff. ----
    const provProducts = await apiGet<{ items: Array<{ id: string; skuCode: string }> }>(page, '/api/products?status=all&limit=200')
    const e2eProduct = provProducts.items.find((p) => p.skuCode === 'E2E-PROV-1')!
    expect(e2eProduct).toBeTruthy()
    const unverifiedProduct = provProducts.items.find((p) => p.skuCode === 'E2E-PROV-UNVERIFIED-1')
    expect(unverifiedProduct).toBeUndefined() // held rows never silently reach the live catalogue
    await selectProduct(page, e2eProduct.id)
    await expect(page.getByTestId('md05-field-schedule')).toContainText('Synthetic regulator list 2026.12')
    await expect(page.getByTestId('md05-field-schedule')).toContainText('Verified')
    await expect(page.getByTestId('md05-field-name')).toContainText('E2E synthetic feed')
    await expect(page.getByTestId('md05-version-1')).toContainText('Created')
    await expect(page.getByTestId('md05-version-diff')).toContainText('product.name')
    await expect(page.locator('.md05-product-meta')).toContainText('last verified')

    // ---- Sign out → pharmacist reviews the held restriction change. ----
    await signOut(page)
    await signIn(page, ...PHARMACIST)
    await openProvenance(page)
    await expect(page.locator('article.md05-review')).toHaveCount(2)
    const paraReview = page.locator('article.md05-review').filter({ hasText: 'DEMO-PARA-500' })
    await expect(paraReview).toContainText('Changed restriction')
    await paraReview.getByRole('button', { name: 'Approve…' }).click()
    const form = paraReview.getByTestId('md05-review-form')
    await expect(form).toBeVisible()
    await form.getByLabel('Reviewer note').fill('Verified against the synthetic Gazette correction; schedule H, prescription only')
    await form.getByLabel(/Verified source/).fill('Synthetic Gazette correction 2026-12-22')
    await form.getByLabel(/Verified at/).fill('2026-12-22T10:00:00.000Z')
    await form.getByTestId('md05-review-submit').click()
    await expect(page.getByText(/classification correction applied as a new version/)).toBeVisible()
    await expect(page.locator('article.md05-review')).toHaveCount(1) // the unverified new variant still waits
    await expect(page.locator('article.md05-review')).toContainText('E2E-PROV-UNVERIFIED-1')

    // The corrected classification is effective today: OTC → H (verified), version 2 with a diff; prior sale snapshot is unchanged.
    await selectProduct(page, para500.id)
    await expect(page.getByTestId('md05-field-schedule')).toContainText('Verified')
    await expect(page.getByTestId('md05-field-schedule')).toContainText('Synthetic Gazette correction 2026-12-22')
    await expect(page.getByTestId('md05-field-schedule')).toContainText('h')
    await expect(page.getByTestId('md05-version-2')).toContainText('Classification corrected')
    await expect(page.getByTestId('md05-version-2')).toContainText('rules[') // changedFields summary includes the effective-dated rule paths
    const correctedSale = await apiPost(page, '/api/sales', {
      idempotencyKey: 'e2e-md05-post-correction-sale',
      items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
    })
    expect(correctedSale.status).toBe(409)
    expect(correctedSale.body.error.code).toBe('RX_REQUIRED')
    const priorSaleAfter = await apiGet<{ lines: Array<Record<string, any>> }>(page, `/api/sales/${priorSaleId}`)
    expect(priorSaleAfter.lines.find((line) => line.product_id === para500.id || line.productId === para500.id)?.schedule).toBe('otc')

    // ---- Owner rolls back version 1 via the UI: new version 3, prior versions kept, OTC restored. ----
    await signOut(page)
    await signIn(page, ...OWNER)
    await openProvenance(page)
    await selectProduct(page, para500.id)
    await expect(page.getByTestId('md05-version-3')).toHaveCount(0)
    await expect(page.getByTestId('md05-version-2')).toContainText('Classification corrected')
    await page.getByTestId('md05-rollback-start-1').click()
    const rollbackForm = page.getByTestId('md05-rollback-form')
    await expect(rollbackForm).toBeVisible()
    await rollbackForm.getByLabel(/Rollback reason/).fill('Synthetic gazette correction was withdrawn; restore the verified OTC state')
    await rollbackForm.getByTestId('md05-rollback-submit').click()
    await expect(page.getByText(/Version 1 restored as new version 3/)).toBeVisible()
    await expect(page.getByTestId('md05-version-3')).toContainText('Rollback')
    await expect(page.getByTestId('md05-version-2')).toContainText('Classification corrected')
    await expect(page.getByTestId('md05-version-1')).toContainText('Baseline')
    await expect(page.getByTestId('md05-field-schedule')).toContainText('otc')
    await expect(page.getByTestId('md05-field-schedule')).toContainText('Rollback to version 1')
    await expect(page.getByTestId('md05-version-diff')).toContainText('rules[2026-12-22]')
    const restoredSale = await apiPost(page, '/api/sales', {
      idempotencyKey: 'e2e-md05-post-rollback-sale',
      items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
    })
    expect(restoredSale.status, JSON.stringify(restoredSale.body)).toBe(200)
    // The earlier sale still carries its OTC snapshot.
    const priorSaleFinal = await apiGet<{ lines: Array<Record<string, any>> }>(page, `/api/sales/${priorSaleId}`)
    expect(priorSaleFinal.lines.find((line) => line.product_id === para500.id || line.productId === para500.id)?.schedule).toBe('otc')

    // ---- 1024×768: the page/table remain usable with no page-level horizontal overflow. ----
    await page.setViewportSize({ width: 1024, height: 768 })
    await openProvenance(page)
    await selectProduct(page, para500.id)
    await expect(page.getByTestId('md05-version-3')).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)
    await expect(page.getByTestId('md05-provenance-panel')).toBeVisible()
  })

  test('cashier and stock clerk see read-only provenance/history with no import, review or rollback actions; the authoritative API refuses them', async ({ page }) => {
    // Cashier (catalog.read only for the catalogue): page is readable, no import/review/rollback controls.
    await signIn(page, ...CASHIER)
    await openProvenance(page)
    await expect(page.getByText('Read-only catalogue provenance')).toBeVisible()
    await expect(page.getByTestId('md05-import-panel')).toHaveCount(0)
    await expect(page.getByTestId('md05-review-queue')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Show import forms' })).toHaveCount(0)
    await expect(page.locator('[data-testid^="md05-rollback-start-"]')).toHaveCount(0)
    await expect(page.getByTestId('md05-batches-panel')).toBeVisible()
    const products = await apiGet<{ items: Array<{ id: string; skuCode: string }> }>(page, '/api/products?q=DEMO-PARA-500')
    const para500 = products.items.find((p) => p.skuCode === 'DEMO-PARA-500')!
    await selectProduct(page, para500.id)
    await expect(page.getByTestId('md05-field-schedule')).toContainText('otc')
    await expect(page.getByTestId('md05-version-3')).toContainText('Rollback')

    // API boundary: a cashier cannot import, review or roll back.
    const importAttempt = await apiPost(page, '/api/catalogue/provenance/import', { source: { label: 'x', version: '9.9.9', verified: true }, rows: [{ skuCode: 'CASHIER-NOPE', product: { name: 'No' } }] })
    expect(importAttempt.status).toBe(403)
    const reviewAttempt = await apiPost(page, '/api/catalogue/provenance/reviews/anything/approve', {})
    expect(reviewAttempt.status).toBe(403)
    const rollbackAttempt = await apiPost(page, `/api/products/${para500.id}/versions/1/rollback`, { reason: 'cashier should not be able to roll back' })
    expect(rollbackAttempt.status).toBe(403)

    // Stock clerk: the Catalogue sources nav entry is visible (catalog.read) but the page is read-only too.
    await signOut(page)
    await signIn(page, ...STOCK)
    await expect(page.getByRole('link', { name: 'Catalogue sources' })).toBeVisible()
    await openProvenance(page)
    await expect(page.getByText('Read-only catalogue provenance')).toBeVisible()
    await expect(page.getByTestId('md05-import-panel')).toHaveCount(0)
    await expect(page.getByTestId('md05-review-queue')).toHaveCount(0)
    await expect(page.locator('[data-testid^="md05-rollback-start-"]')).toHaveCount(0)
    expect(await noHorizontalOverflow(page)).toBe(true)
  })
})
