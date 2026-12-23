#!/usr/bin/env node
// Capture real screenshots for INV-07 (#16): local SKU/lot label building, preview,
// print/reprint history and scan resolution on the /labels screen.
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-labels-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-labels.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// As the seeded stock clerk: search Demo Para 500 (two lots, DP500-A/DP500-B),
// select both lots with copies, preview a 4-label A4 QR sheet, print it; switch
// to SKU shelf labels (Code 39) for Demo Para 500 and preview/print that; load
// the lot batch for a reasoned reprint; then resolve a lot QR payload (exact lot),
// a SKU Code 39 token (product-level, candidate lots only) and capture history.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4321').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-labels.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_DATA_DIR=.data-labels-screens server at capture head; synthetic demo data, UI print/reprint + scan flow)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(380)
  const image = `${id}.png`
  await page.screenshot({ path: join(outDir, image), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', image)
}

async function scrollToSelector(selector, offset = -110) {
  await page.waitForTimeout(420)
  await page.evaluate(
    ([sel, off]) => {
      const element = document.querySelector(sel)
      if (!element) return
      element.scrollIntoView({ block: 'start', inline: 'nearest' })
      window.scrollBy(0, off)
    },
    [selector, offset],
  )
  await page.waitForTimeout(280)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor({ timeout: 15000 })
}

async function openLabels() {
  await page.goto(`${base}/labels`)
  await page.getByRole('heading', { name: 'Labels & barcodes', level: 1 }).waitFor({ timeout: 15000 })
  await page.locator('[data-testid="label-lot-table"]').waitFor({ timeout: 15000 })
}

async function searchLots(text) {
  await page.getByRole('searchbox', { name: 'Search lots by product, batch or SKU' }).fill(text)
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.locator('[data-testid="label-lot-row"]').first().waitFor()
}

function frame() {
  return page.frameLocator('[data-testid="label-preview-frame"]')
}

async function payloadOf(kind) {
  const label = frame().locator(`.label[data-label-kind="${kind}"]`).first()
  await label.waitFor()
  const payload = await label.getAttribute('data-label-payload')
  if (!payload) throw new Error(`No ${kind} label payload found`)
  return payload
}

try {
  await signIn('stockclerk', 'Stock#2026')
  await openLabels()

  // ---- Lot labels: Demo Para 500 has two lots (DP500-A, DP500-B) for the same SKU.
  await searchLots('Demo Para 500')
  await page.getByTestId('select-lot-DP500-A').check()
  await page.getByTestId('copies-lot-DP500-A').fill('2')
  await page.getByTestId('select-lot-DP500-B').check()
  await page.getByTestId('copies-lot-DP500-B').fill('2')
  await page.getByTestId('preview-labels').click()
  await frame().locator('.label').first().waitFor()
  const lotLabels = await frame().locator('.label').count()
  if (lotLabels !== 4) throw new Error(`Expected 4 lot labels in preview, got ${lotLabels}`)
  const lotPayload = await payloadOf('lot')
  await scrollToSelector('[data-testid="labels-builder-panel"]', -100)
  await shot(
    'labels-lot-builder-1366',
    'Labels & barcodes — lot label builder with two lots of one SKU, copies and template/sheet selection',
    '/labels',
    '1366x768',
    'Stock clerk view: Lot / batch labels tab; search Demo Para 500 shows both lots (DP500-A exp 2027-02-28 MRP ₹30.00 rack A-01; DP500-B exp 2027-06-30 MRP ₹32.00 rack A-02); each has 2 copies; template lot-qr-50x35 (50×35 mm QR) and A4 sheet grid; selection bar shows 2 items → 4 labels with Preview labels / Print labels. Internal label identity is separate from manufacturer barcodes.',
  )

  await scrollToSelector('[data-testid="labels-preview-panel"]', -100)
  await shot(
    'labels-lot-preview-1366',
    'Labels & barcodes — A4 preview of four QR lot labels for two batches of the same SKU',
    '/labels',
    '1366x768',
    'Real preview rendered by the same local service as the print job: 4 labels (2× DP500-A, 2× DP500-B) on an A4 grid (3×7 labels/page). Each label shows product Demo Para 500, strength 500 mg · Tablet, internal LOT-… ref, BATCH, EXP, MRP, SKU DEMO-PARA-500, RACK, "Verify BATCH + EXP on physical pack", and a locally generated QR whose payload is the canonical lot URI pharmapoc://label/v1/lot/…; no external image/label service is used.',
  )

  // Print the lot batch; audited job appears in history.
  await page.getByTestId('print-labels').click()
  await page.getByText(/Print job .* prepared for 4 label\(s\)/).waitFor({ timeout: 15000 })
  await page.locator('[data-testid="label-history-row"]').first().waitFor()

  // ---- SKU shelf labels (Code 39) for the same product.
  await page.getByRole('tab', { name: /SKU shelf labels/ }).click()
  await page.locator('[data-testid="label-product-table"]').waitFor()
  await page.getByRole('searchbox', { name: 'Search products by name or SKU' }).fill('Demo Para 500')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByTestId('select-product-DEMO-PARA-500').check()
  await page.locator('select[name="labelTemplate"]').selectOption('sku-code39-70x30')
  await page.getByTestId('copies-product-DEMO-PARA-500').fill('2')
  await page.getByTestId('preview-labels').click()
  await frame().locator('.label[data-label-kind="sku"]').first().waitFor()
  const skuPayload = await payloadOf('sku')
  await scrollToSelector('[data-testid="labels-preview-panel"]', -100)
  await shot(
    'labels-sku-code39-preview-1366',
    'Labels & barcodes — A4 preview of Code 39 SKU shelf labels (product-level, never selects a lot)',
    '/labels',
    '1366x768',
    'SKU shelf label template sku-code39-70x30: two labels for Demo Para 500 (SKU DEMO-PARA-500, pack Strip of 10 tablets, rack A-01, internal SKU-… ref) with locally generated Code 39 bars encoding PSKU-<12 hex> — NOT the manufacturer barcode. Footer says "Product-level · confirm pack + lot". Preview also shows the print-ready A4 sheet stage; no external assets.',
  )
  await page.getByTestId('print-labels').click()
  await page.getByText(/Print job .* prepared for 2 label\(s\)/).waitFor({ timeout: 15000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="label-history-row"]').length >= 2)

  // ---- Load the first lot batch for a reasoned reprint.
  await page.getByTestId('label-history-row').filter({ hasText: 'DP500-A' }).first().getByTestId('load-for-reprint').click()
  await page.locator('[data-testid="reprint-panel"]').waitFor()
  await page.locator('input[name="labelReprintReason"]').fill('Printer jam — reprint batch')
  await scrollToSelector('[data-testid="reprint-panel"]', -150)
  await shot(
    'labels-reprint-1366',
    'Labels & barcodes — reprint mode: original batch loaded, same selection, reason required and audited',
    '/labels',
    '1366x768',
    'Load for reprint loaded the original DP500-A/DP500-B batch (same template, sheet, items and copies) and switched the builder into audited reprint mode. A reprint reason is required; the reprint is recorded as inventory.label.reprinted with reprintOf the original job, separately from the first print. Changing template/sheet/items or omitting the reason is rejected; no stock is moved.',
  )
  await page.getByTestId('print-labels').click()
  await page.getByText(/Reprint job .* prepared for 4 label\(s\)/).waitFor({ timeout: 15000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="label-history-row"]').length >= 3)

  // ---- Scan resolver: a lot QR payload resolves the exact lot.
  await page.getByTestId('labels-scan-panel').scrollIntoViewIfNeeded()
  await page.locator('input[name="labelScanCode"]').fill(lotPayload)
  await page.getByTestId('resolve-label').click()
  await page.locator('[data-testid="label-scan-result"]').waitFor()
  await scrollToSelector('[data-testid="labels-scan-panel"]', -100)
  await shot(
    'labels-scan-lot-1366',
    'Labels & barcodes — scan resolver: a lot label resolves the exact batch, expiry, MRP, rack and saleable quantity',
    '/labels',
    '1366x768',
    'Pasting the QR payload from a DP500-A lot label resolves the exact canonical lot DP500-A (expiry 2027-02-28, MRP ₹30.00, rack A-01, saleable 120/120) on Demo Para 500 — not merely the SKU. The result still requires physical pack verification (batch/expiry/MRP against the pack); warnings are shown for recalled/expired/zero-saleable lots.',
  )

  // ---- Scan resolver: a SKU Code 39 payload is product-level only, with candidate lots.
  await page.locator('input[name="labelScanCode"]').fill(skuPayload)
  await page.getByTestId('resolve-label').click()
  await page.locator('[data-testid="label-scan-result"][data-scan-level="sku"]').waitFor()
  await scrollToSelector('[data-testid="labels-scan-panel"]', -100)
  await shot(
    'labels-scan-sku-1366',
    'Labels & barcodes — scan resolver: a SKU label resolves product-level only and lists candidate lots for physical confirmation',
    '/labels',
    '1366x768',
    'The Code 39 token PSKU-… on a SKU shelf label resolves the product Demo Para 500 only: "Product-level SKU label resolved. No lot was selected — confirm the physical pack and batch/lot before use." Both lots (DP500-A, DP500-B) are listed as candidates in FEFO order with batch/expiry/MRP/rack/status; nothing is auto-selected, and badge says Confirm physical pack / lot. Manufacturer barcode identity is untouched and is not an internal label code.',
  )

  // ---- Audited print/reprint history.
  await page.getByTestId('labels-history-panel').scrollIntoViewIfNeeded()
  await scrollToSelector('[data-testid="labels-history-panel"]', -100)
  await shot(
    'labels-history-1366',
    'Labels & barcodes — audited print/reprint history with template, labels, shelf/lot selection, actor and reprint reason',
    '/labels',
    '1366x768',
    'Three audit-backed jobs: reprint of the 4-label DP500-A/DP500-B lot batch (reason "Printer jam — reprint batch", reprint of job …), the 2-label Code 39 SKU shelf batch, and the original 4-label lot batch. Each row shows job id, timestamp/actor (Demo Stock Clerk), template/sheet, label count, item selection and print/reprint reason; Load for reprint can re-run any batch. History comes from append-only audit_events; no migration and no stock/catalog write.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
