#!/usr/bin/env node
// Real screenshot captures for task-71 / ON-02 Opening import (PR screens).
//
// Usage:
//   PHARMACY_PORT=4551 PHARMACY_DATA_DIR=.e2e-data/opening-import PHARMACY_SEED_DEMO=1 \
//     PHARMACY_RESET_DATA=1 NODE_ENV=test node dist/server.mjs
//   node scripts/capture-ui-opening-import.mjs --base-url http://127.0.0.1:4551 \
//     --out docs/agent-ops/screens/pr-<N>
//
// Drives the real /imports screen against a real locally-seeded server:
// downloads/templates view, UI file staging of the committed synthetic
// fixtures, blocked row preview, one-click SKU mapping + supplier/customer
// mapping selects, ready state at 1366 and 1024, owner approval and history.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4551').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
const fixtureDir = join(process.cwd(), 'tests', 'fixtures', 'opening-import')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-opening-import.mjs --base-url ${base} --out ${outDir}`
const syntheticNote = 'Synthetic demo seed data + committed synthetic opening-import CSV fixtures only; local SQLite; no remote assets. '
const screens = []
const errors = []

const log = (message) => console.log(message)

async function login(page) {
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
}

async function scrollTo(page, selector, offset = 84) {
  const found = await page.evaluate(
    ({ selector: target, offset: shift }) => {
      const element = document.querySelector(target)
      if (!element) return false
      window.scrollTo({ top: Math.max(0, element.getBoundingClientRect().top + window.scrollY - shift), behavior: 'auto' })
      return true
    },
    { selector, offset },
  )
  if (!found) throw new Error(`scroll target not found: ${selector}`)
  await page.waitForTimeout(350)
}

async function shot(page, { id, title, route, notes }) {
  await page.waitForTimeout(350)
  const size = page.viewportSize()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow) errors.push(`OVERFLOW ${id} at ${size?.width}x${size?.height}`)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport: `${size?.width}x${size?.height}`, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${id}.png`)
}

const status = await (await fetch(`${base}/api/setup/status`)).json()
if (status.needsSetup) throw new Error('Capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data directory.')

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`PAGEERROR ${error.message}`))
page.on('console', (message) => {
  if (message.type() === 'error') pageErrors.push(`CONSOLE ${message.text()}`)
})

try {
  await login(page)
  await page.goto(`${base}/imports`)
  await page.getByRole('heading', { name: 'Opening import', exact: true }).waitFor()
  await page.locator('.onb-template-grid .onb-template-card').first().waitFor()
  await page.locator('.onb-file-card').first().waitFor()
  await page.waitForTimeout(600)
  await shot(page, {
    id: 'opening-import-templates-1366',
    title: 'Opening import — local templates for products, suppliers, customers, opening lots and balances, with stage-file controls',
    route: '/imports',
    notes:
      syntheticNote +
      'Fresh seeded demo store as owner. The five templates are generated locally by GET /api/imports/templates (CSV and XLSX links, column/unit notes in the expandable list); no external requests. Step 2 lets staff pick one or more downloaded CSV/XLSX files. No batch exists yet; the history panel shows the honest empty state. This is the real /imports screen after sign-in.',
  })

  // ---- Stage the committed BLOCKED fixture through the real file inputs ----
  await page.locator('#onb-file-products').setInputFiles(join(fixtureDir, 'blocked-products.csv'))
  await page.locator('#onb-file-opening_lots').setInputFiles(join(fixtureDir, 'blocked-lots.csv'))
  await page.locator('#onb-file-opening_balances').setInputFiles(join(fixtureDir, 'blocked-balances.csv'))
  const blockedResponse = page.waitForResponse((res) => res.url().endsWith('/api/imports') && res.request().method() === 'POST')
  await page.getByRole('button', { name: /Stage files for preview/ }).click()
  const blocked = await blockedResponse
  if (blocked.status() !== 200) throw new Error(`blocked stage failed: ${blocked.status()}`)
  await page.locator('.onb-preview h3').filter({ hasText: 'Blocking rows need attention' }).waitFor()
  await page.locator('.onb-preview .onb-dataset').first().waitFor()
  await page.waitForTimeout(700)

  await scrollTo(page, 'section[aria-label="Opening lots preview rows"]')
  await shot(page, {
    id: 'opening-import-preview-blocked-lots-1366',
    title: 'Opening import — blocked preview: ambiguous pack, malformed expiry, unknown supplier and unmatched product are row-level reasons; Approve is disabled',
    route: '/imports',
    notes:
      syntheticNote +
      'Staged through the screen with the committed tests/fixtures/opening-import/blocked-*.csv files. Preview is a rolled-back dry-run: 11 rows (3 valid, 1 duplicate, 5 error, 2 unmatched) and 8 blocking; nothing has posted. The Opening lots table shows AMBIGUOUS_PACK for a blank Unit on a product with tablet/pack choices, INVALID_EXPIRY for 32/13/2027, UNKNOWN_SUPPLIER for SUP-MISSING, UNMATCHED_PRODUCT for NO-SUCH-REF, and the one valid ERR-LOT-GOOD row. The owner Approve button is disabled while rows are blocking; the stock clerk/owner mapping selects are offered for unmatched references.',
  })

  await scrollTo(page, 'section[aria-label="Opening balances preview rows"]')
  await shot(page, {
    id: 'opening-import-preview-blocked-balances-1366',
    title: 'Opening import — blocked preview: opening balances show unmatched party and zero balance reasons before any ledger posting',
    route: '/imports',
    notes:
      syntheticNote +
      'Same blocked fixture batch (blocked-balances.csv). ERR-BAL-1 is a valid ₹150 supplier opening payable; ERR-BAL-2 is UNMATCHED_PARTY for SUP-NOT-THERE; ERR-BAL-3 is ZERO_BALANCE. Preview still shows zero ledger entries; nothing posts while blocked. Approve remains disabled and the reconciliation panel reports what would be posted only for valid rows.',
  })

  // ---- Stage the committed MAPPING fixture through the real file inputs ----
  await page.locator('#onb-file-products').setInputFiles(join(fixtureDir, 'mapping-products.csv'))
  await page.locator('#onb-file-opening_lots').setInputFiles(join(fixtureDir, 'mapping-lots.csv'))
  await page.locator('#onb-file-opening_balances').setInputFiles(join(fixtureDir, 'mapping-balances.csv'))
  const mappingResponse = page.waitForResponse((res) => res.url().endsWith('/api/imports') && res.request().method() === 'POST')
  await page.getByRole('button', { name: /Stage files for preview/ }).click()
  const mappingStage = await mappingResponse
  if (mappingStage.status() !== 200) throw new Error(`mapping stage failed: ${mappingStage.status()}`)
  await page.locator('.onb-map-btn').filter({ hasText: 'Map to Demo Para 500' }).waitFor()
  await page.waitForTimeout(700)

  await scrollTo(page, 'section[aria-label="Products preview rows"]')
  await shot(page, {
    id: 'opening-import-mapping-product-1366',
    title: 'Opening import — duplicate SKU is never silently merged: the row carries the SKU_EXISTS reason and a one-click “Map to Demo Para 500” action',
    route: '/imports',
    notes:
      syntheticNote +
      'Second batch staged through the screen with mapping-*.csv fixtures. A products row whose SKU already exists (DEMO-PARA-500) is shown as Duplicate / SKU_EXISTS with the existing target suggested, not merged or overwritten. Nothing has posted. The mapping action below will reuse the existing Demo Para 500 product (keeping its name, rack and stock) and then resolve the Opening lot against it.',
  })

  await scrollTo(page, 'section[aria-label="Opening lots preview rows"]')
  await shot(page, {
    id: 'opening-import-mapping-parties-1366',
    title: 'Opening import — source-ID mapping selects for an unmatched product/supplier reference before approval',
    route: '/imports',
    notes:
      syntheticNote +
      'Before mapping, the Opening lot with Product Source ID ERP-PARA-500 is UNMATCHED_PRODUCT and the supplier reference ERP-SUP-01 is not yet mapped. The row-level mapping control lists real existing store products/suppliers from the local API; preview is still blocked and nothing has posted.',
  })

  // ---- Perform the mapping through the real UI controls ----
  const mapProductResponse = page.waitForResponse((res) => /\/api\/imports\/[^/]+\/mapping$/.test(res.url()) && res.request().method() === 'PATCH')
  await page.locator('.onb-map-btn').filter({ hasText: 'Map to Demo Para 500' }).click()
  if ((await mapProductResponse).status() !== 200) throw new Error('product mapping failed')
  await page.locator('select[aria-label="Map supplier source ERP-SUP-01 to an existing supplier"]').waitFor()

  const mapSupplierResponse = page.waitForResponse((res) => /\/api\/imports\/[^/]+\/mapping$/.test(res.url()) && res.request().method() === 'PATCH')
  await page.locator('select[aria-label="Map supplier source ERP-SUP-01 to an existing supplier"]').selectOption({ label: 'Demo Distributors — SUP-01' })
  if ((await mapSupplierResponse).status() !== 200) throw new Error('supplier mapping failed')
  await page.locator('select[aria-label="Map customer party ERP-CUST-01 to an existing customer"]').waitFor()

  const mapCustomerResponse = page.waitForResponse((res) => /\/api\/imports\/[^/]+\/mapping$/.test(res.url()) && res.request().method() === 'PATCH')
  await page.locator('select[aria-label="Map customer party ERP-CUST-01 to an existing customer"]').selectOption({ label: 'Demo Customer — 9000000101' })
  if ((await mapCustomerResponse).status() !== 200) throw new Error('customer mapping failed')

  await page.locator('.onb-preview h3').filter({ hasText: 'Ready for owner approval' }).waitFor()
  await page.locator('.onb-approve-btn').waitFor({ state: 'visible' })
  const approveEnabled = await page.locator('.onb-approve-btn').isEnabled()
  if (!approveEnabled) throw new Error('Approve button should be enabled in ready state')
  await page.waitForTimeout(700)

  // The reconciliation sentence must be derived from this batch (3 packs × 10 = 30), not a hardcoded example.
  const readyReconText = await page.locator('.onb-recon-card').first().innerText()
  if (!readyReconText.includes('This batch: 3 packs × 10 = 30 base units.')) throw new Error(`ready reconciliation copy does not match batch: ${readyReconText}`)
  if (readyReconText.includes('12 strips') || readyReconText.includes('120 base units')) throw new Error(`ready reconciliation copy shows the stale 12-strip example: ${readyReconText}`)
  await scrollTo(page, '.onb-preview', 78)
  await shot(page, {
    id: 'opening-import-ready-1366',
    title: 'Opening import — after mapping: all rows valid/reused, approval gate Ready, reconciliation shows the exact opening stock and dues to post',
    route: '/imports',
    notes:
      syntheticNote +
      'After the real UI mapping actions (Map to Demo Para 500 → supplier select Demo Distributors — SUP-01 → customer select Demo Customer — 9000000101), preview recomputed: 1 mapped/reused row + 3 valid rows, 0 blocking, 0 duplicate approved batch, Approve enabled for the owner. Reconciliation shows 1 opening lot × 30 base units (3 packs × 10) valued ₹150.00 and 2 opening dues entries (₹500 supplier payable, ₹100 customer advance) — none posted yet (batch still Staged · preview only).',
  })

  // ---- 1024 readiness at the same ready state ----
  const narrow = await browser.newContext({ viewport: { width: 1024, height: 768 } })
  const narrowPage = await narrow.newPage()
  narrowPage.on('pageerror', (error) => pageErrors.push(`PAGEERROR(1024) ${error.message}`))
  narrowPage.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(`CONSOLE(1024) ${message.text()}`)
  })
  await login(narrowPage)
  await narrowPage.goto(`${base}/imports`)
  await narrowPage.getByRole('heading', { name: 'Opening import', exact: true }).waitFor()
  await narrowPage.locator('.onb-preview h3').filter({ hasText: 'Ready for owner approval' }).waitFor()
  await narrowPage.waitForTimeout(700)
  await scrollTo(narrowPage, '.onb-preview', 78)
  await shot(narrowPage, {
    id: 'opening-import-ready-1024',
    title: 'Opening import — 1024×768: ready preview, reconciliation and owner approval remain visible and usable without horizontal overflow',
    route: '/imports',
    notes:
      syntheticNote +
      'Same ready mapped batch opened at 1024×768 in a new session; the most recent batch auto-opens. Header, approval gate, reconciliation cards and the Approve button remain visible; layout reflows to one/two columns with no horizontal page overflow.',
  })
  await narrow.close()
  await page.bringToFront()

  // ---- Owner approval through the real UI button ----
  await scrollTo(page, '.onb-preview', 78)
  const approvalResponse = page.waitForResponse((res) => /\/api\/imports\/[^/]+\/approve$/.test(res.url()) && res.request().method() === 'POST')
  await page.locator('.onb-approve-btn').click()
  const approval = await approvalResponse
  if (approval.status() !== 200) throw new Error(`approval failed: ${approval.status()}`)
  await page.locator('.onb-preview h3').filter({ hasText: 'Approved opening import' }).waitFor()
  await page.waitForTimeout(800)
  const approvedReconText = await page.locator('.onb-recon-card').first().innerText()
  if (!approvedReconText.includes('This batch: 3 packs × 10 = 30 base units.')) throw new Error(`approved reconciliation copy does not match batch: ${approvedReconText}`)
  if (approvedReconText.includes('12 strips') || approvedReconText.includes('120 base units')) throw new Error(`approved reconciliation copy shows the stale 12-strip example: ${approvedReconText}`)
  await scrollTo(page, '.onb-preview', 78)
  await shot(page, {
    id: 'opening-import-approved-1366',
    title: 'Opening import — approved once: posting success, exact reconciliation and immutable batch (re-upload blocked, replay idempotent)',
    route: '/imports',
    notes:
      syntheticNote +
      'Owner clicked Approve opening import on the mapped batch; the real POST returned 200 once (idempotency key generated by the screen). Success banner confirms one transaction and immutability; the batch is Approved with approval audit reference. Reconciliation matches the ready preview: 1 opening lot / 30 base units / ₹150.00 valuation and 2 opening ledger entries (₹500 supplier payable, ₹100 customer advance). The opening movement is type opening with source_id = this batch; no cash/payment row is created. Approve/Cancel are gone; re-uploading the same files is blocked as a duplicate.',
  })

  // ---- History table at the bottom (blocked staged batch + approved batch) ----
  await page.locator('.onb-batches-table tbody tr').first().waitFor()
  await scrollTo(page, '.onb-batches-table', 160)
  await shot(page, {
    id: 'opening-import-history-1366',
    title: 'Opening import — history keeps the blocked staged batch as preview-only evidence alongside the approved batch result',
    route: '/imports',
    notes:
      syntheticNote +
      'Recent opening import batches after the captures: the earlier blocked fixture batch remains Staged · preview only (never posted), and the mapped batch is Approved with its stored opening result (30 base units · ₹500 supplier payable; ₹100 customer advance). Opening a staged batch recomputes its preview; an approved batch shows the immutable stored result. History is store-scoped and lists real API data only.',
  })

  if (pageErrors.length > 0) errors.push(...pageErrors)
} finally {
  await context.close()
  await browser.close()
}

writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
if (errors.length > 0) {
  console.error('\nCapture warnings/errors:')
  for (const error of errors) console.error(` - ${error}`)
  process.exitCode = 1
} else {
  log('No page errors, console errors or horizontal-overflow findings were recorded.')
}
