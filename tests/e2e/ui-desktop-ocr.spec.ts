import { test, expect, type Page } from '@playwright/test'
import { join } from 'node:path'

/**
 * PUR-08 desktop fallback extraction — focused UI journey (task-95).
 *
 * Runs against the seeded demo server from playwright.config.ts.
 * Synthetic fixtures only: synthetic-a-text.pdf (text layer), synthetic-a-low-ink.png
 * (faded ink → LOW_CONFIDENCE review warnings) and an invalid PDF (diagnostics).
 * The exhaustive state-machine cases (cancel, retry/fallback, restart recovery,
 * RBAC/CSRF, no-stock invariants) live in tests/integration/desktop-ocr.test.ts;
 * this spec covers the real browser path: upload → local job → shared review
 * workspace (PDF source card/evidence) and failure → Retry → manual fallback.
 */

const FIX = join(process.cwd(), 'tests/fixtures/desktop-ocr')

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

/** JSON API as the signed-in browser session (CSRF included for mutations). */
async function api(page: Page, path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  return page.evaluate(
    async ({ target, verb, payload }) => {
      const session = await (await fetch('/api/auth/session')).json()
      const response = await fetch(`/api${target}`, {
        method: verb,
        headers: { 'Content-Type': 'application/json', ...(verb === 'GET' ? {} : { 'X-CSRF-Token': session.csrfToken }) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      })
      return { status: response.status, body: await response.json() }
    },
    { target: path, verb: method, payload: body },
  )
}

/** Make the demo DEMO DISTRIBUTORS bill rows map to the demo catalogue (idempotent). */
async function ensureDemoMappings(page: Page): Promise<void> {
  const suppliers = await api(page, '/suppliers?active=all&limit=200')
  const supplier = suppliers.body.items.find((item: { code: string }) => item.code === 'SUP-01')
  expect(supplier, 'demo supplier SUP-01').toBeTruthy()
  const products = await api(page, '/products?status=active&limit=200')
  const bySku = new Map<string, { id: string }>(products.body.items.map((item: { skuCode: string; id: string }) => [item.skuCode, item]))
  for (const mapping of [
    { supplierCode: 'DP500', supplierName: 'Demo Para 500', sku: 'DEMO-PARA-500' },
    { supplierCode: 'DPVC', supplierName: 'Demo Vitamin C', sku: 'DEMO-VITC-500' },
  ]) {
    const product = bySku.get(mapping.sku)
    expect(product, `demo product ${mapping.sku}`).toBeTruthy()
    const result = await api(page, `/suppliers/${supplier.id}/products`, 'POST', {
      supplierCode: mapping.supplierCode,
      supplierName: mapping.supplierName,
      productId: product!.id,
      unitCode: 'pack',
    })
    expect([200, 201, 409]).toContain(result.status)
  }
}

async function counts(page: Page): Promise<{ purchases: number; scans: number }> {
  const purchases = await api(page, '/purchases?limit=1')
  const scans = await api(page, '/ocr/scans?limit=1')
  return { purchases: purchases.body.total, scans: scans.body.total }
}

test.describe.configure({ mode: 'serial' })

test('PUR-08 desktop fallback: text PDF upload → local extraction → shared review workspace (PDF source + evidence, no auto-draft)', async ({ page }) => {
  await signIn(page, 'owner', 'Owner#2026')
  await ensureDemoMappings(page)
  const before = await counts(page)

  await page.goto('/scanner')
  await expect(page.getByRole('heading', { name: 'Android invoice scanner', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'No phone? Extract from a PDF or image' })).toBeVisible()
  await page.locator('input[name="desktopExtractFile"]').setInputFiles(join(FIX, 'synthetic-a-text.pdf'))

  // Extraction completes locally and auto-opens the existing review workspace.
  await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible({ timeout: 20000 })
  await expect(page.locator('.ocrw-source-pdf')).toBeVisible()
  await expect(page.getByRole('link', { name: /Open source PDF/ })).toBeVisible()
  await expect(page.locator('.ocrw')).toContainText(/Desktop extraction · PDF text layer · evidence v1/)
  await expect(page.locator('.ocrw-source-meta')).toContainText('desktop-pdftext1-')
  await expect(page.locator('.ocrw-source-meta')).toContainText('PDF text layer · evidence v1')

  // Parsed rows come from the PDF text layer and map to the demo catalogue.
  await expect(page.locator('input[name="ocrLine-1-product"]')).toHaveValue('DEMO PARA 500')
  await expect(page.locator('input[name="ocrLine-2-product"]')).toHaveValue('DEMO VITAMIN C')
  await expect(page.getByTestId('row-outcome-1')).toContainText('Matched')
  await expect(page.getByTestId('row-outcome-2')).toContainText('Matched')
  // Evidence keeps the observed text and PDF coordinates (confidence 100% for a text layer).
  await page.locator('.ocrw-evidence summary').first().click()
  await expect(page.locator('.ocrw-evidence').first()).toContainText('Observed OCR evidence')
  await expect(page.locator('.ocrw-evidence').first()).toContainText('100%')

  // Extraction created a scan only: no purchase, no draft, no stock (explicit review/post still required).
  const after = await counts(page)
  expect(after.scans).toBe(before.scans + 1)
  expect(after.purchases).toBe(before.purchases)
  await expect(page.getByText(/items to resolve before the draft is created/)).toBeVisible()

  // The uploaded PDF source is served by the audited scan-image read (not embedded in JSON).
  const source = await page.evaluate(async () => {
    const scans = await (await fetch('/api/ocr/scans?limit=20')).json()
    const listed = scans.items.find((item: { scanId: string; id: string }) => item.scanId.startsWith('desktop-pdftext1-'))
    if (!listed) return null
    // The list summary omits payloadMeta; detail carries the trusted desktop provenance.
    const detail = await (await fetch(`/api/ocr/scans/${listed.id}`)).json()
    const response = await fetch(`/api/ocr/scans/${listed.id}/image`)
    return {
      contentType: response.headers.get('content-type'),
      bytes: (await response.arrayBuffer()).byteLength,
      scanId: listed.scanId,
      provenance: detail.scan?.payloadMeta?.desktopExtraction ?? null,
    }
  })
  expect(source?.contentType).toContain('application/pdf')
  expect(source?.bytes).toBeGreaterThan(1000)
  expect(source?.scanId).toMatch(/^desktop-pdftext1-/)
  expect(source?.provenance).toMatchObject({ engine: 'pdf-text-v1', evidenceVersion: 1, textLayer: true })
})

test('PUR-08 desktop fallback: low-confidence (faded) page becomes review warnings, never an auto-draft', async ({ page }) => {
  await signIn(page, 'owner', 'Owner#2026')
  await ensureDemoMappings(page)
  const before = await counts(page)

  await page.goto('/scanner')
  await page.locator('input[name="desktopExtractFile"]').setInputFiles(join(FIX, 'synthetic-a-low-ink.png'))
  await expect(page.getByRole('heading', { name: 'Review invoice against the source' })).toBeVisible({ timeout: 20000 })

  // LOW_CONFIDENCE issues are surfaced as non-blocking warnings beside the source.
  const warnings = page.locator('.pgrid-warning-summary')
  await expect(warnings).toBeVisible()
  await expect(warnings).toContainText('Warnings — review but not blocking')
  await expect(warnings).toContainText('LOW_CONFIDENCE')
  await expect(warnings).toContainText('35% confidence')
  // The reviewer's explicit verification gate is still active → no draft exists yet.
  await expect(page.getByText(/items to resolve before the draft is created/)).toBeVisible()
  await expect(page.locator('.ocrw-source-meta')).toContainText('Image · local OCR · evidence v1')
  const after = await counts(page)
  expect(after.scans).toBe(before.scans + 1)
  expect(after.purchases).toBe(before.purchases)
})

test('PUR-08 desktop fallback: corrupt PDF fails with diagnostics, Retry creates a new job, manual fallback opens receiving', async ({ page }) => {
  await signIn(page, 'owner', 'Owner#2026')
  const before = await counts(page)

  await page.goto('/scanner')
  await page.locator('input[name="desktopExtractFile"]').setInputFiles({
    name: 'corrupt.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\nthis body is not a valid PDF object structure\n'),
  })

  // Failure alert + job row with actionable diagnostics; nothing stored/drafted.
  await expect(page.locator('.supply-desktop-job-failed').first()).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.supply-desktop')).toContainText('PDF_PARSE_FAILED')
  await expect(page.locator('.supply-desktop-job-failed').first()).toContainText(/Re-export the PDF or enter the bill manually/)
  await expect(page.getByRole('button', { name: /Enter bill manually/ })).toBeVisible()
  await expect(page.locator('.supply-desktop')).toContainText('No scan, draft or stock was created')
  expect(await counts(page)).toEqual(before)

  // Retry is a NEW job (retry_of) that fails the same way; the original row stays visible.
  const failedBefore = await page.locator('.supply-desktop-job-failed').count()
  await page.locator('.supply-desktop-job-failed').first().getByRole('button', { name: /^Retry$/ }).click()
  await expect(page.locator('.supply-desktop-job-failed')).toHaveCount(failedBefore + 1, { timeout: 15000 })
  // The retry is linked to the original job and fails the same way (fast local failure).
  await expect(page.locator('.supply-desktop')).toContainText('retry of')
  await expect(page.locator('.supply-desktop')).toContainText('Desktop extraction failed')
  expect(await counts(page)).toEqual(before)

  // Manual fallback always remains available (enters the existing receiving screen).
  await page.getByRole('button', { name: /Enter bill manually/ }).click()
  await expect(page).toHaveURL(/\/receiving/)
  await expect(page.getByRole('heading', { name: /Receive stock|Purchases|Purchase/i }).first()).toBeVisible()
})
