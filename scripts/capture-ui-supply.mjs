#!/usr/bin/env node
// HISTORICAL: capture script used for PR #106 (the first receiving/scanner slice).
// It targets the pre-owner-UX screen layout (read-only parsed rows, stacked draft
// form). The owner-UX follow-up (task-51) replaced those parts with the editable
// purchase grid + OCR review workspace; use scripts/capture-ui-purchase-grid.mjs
// for the current screens. Kept for provenance of the pr-106 manifest.
// Capture real screenshots for the receiving + scanner screens (task-35).
//
// Usage:
//   node scripts/capture-ui-supply.mjs --base-url http://127.0.0.1:4310 --out docs/agent-ops/screens/pr-<N>
//
// Requires a freshly seeded demo server:
//   PHARMACY_PORT=4310 PHARMACY_DATA_DIR=.e2e-data/capture-supply \
//     PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//
// The script refuses to run against a store that already has purchases, scans
// or paired devices, so every state in the manifest is produced by this run
// from the synthetic demo seed. It creates real records through the real UI
// and real APIs: a manual purchase draft -> posted bill, a stock-clerk draft
// (no posting permit), a cash purchase blocked by NO_OPEN_SHIFT, a short-lived
// pairing code -> paired device -> revoke, a synthetic OCR scan package
// imported through /api/ocr/import, reviewed rows with evidence/confidence and
// a purchase draft created from that scan. No screenshot is approved here.
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4310').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-supply.mjs --base-url ${base} --out ${outDir}`
const screens = []
const errors = []
// The deliberate NO_OPEN_SHIFT post makes the browser log the expected 409.
let expectConflictConsole = false

function log(message) {
  console.log(message)
}

async function signIn(page, username, password) {
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.getByRole('heading', { name: /Good (morning|afternoon|evening), / }).waitFor()
}

async function newSession(browser, username, password, width = 1366, height = 768) {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  page.on('pageerror', (error) => errors.push(`PAGEERROR ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') {
      if (expectConflictConsole && /status of 409/.test(message.text())) return
      errors.push(`CONSOLE ${message.text()}`)
    }
  })
  await signIn(page, username, password)
  return { context, page }
}

async function apiGet(page, path) {
  return page.evaluate(async (target) => {
    const response = await fetch(`/api${target}`)
    return { status: response.status, body: await response.json() }
  }, path)
}

async function apiPost(page, path, body) {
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

async function scrollTo(page, selector, offset = 90) {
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
  await page.waitForTimeout(300)
  const size = page.viewportSize()
  const image = `${id}.png`
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow) errors.push(`OVERFLOW ${id} at ${size?.width}x${size?.height}`)
  await page.screenshot({ path: join(outDir, image), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport: `${size?.width}x${size?.height}`, image, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${image}`)
}

const brandText = 'Synthetic demo seed data only; local SQLite; no remote assets. '

/** Fill the one-line manual purchase form in the receiving screen (does not save). */
async function fillManualDraft(page, options) {
  await page.getByRole('button', { name: /New purchase draft/ }).first().click()
  await page.getByRole('heading', { name: 'New purchase draft' }).waitFor()
  await page.locator('#purchase-supplier').selectOption({ label: options.supplierLabel })
  await page.locator('input[name="purchaseInvoiceNo"]').fill(options.invoiceNo)
  await page.locator('input[name="line-0-search"]').fill(options.productName)
  await page.locator('.supply-product-result').filter({ hasText: options.productName }).first().click()
  await page.locator('input[name="line-0-batch"]').waitFor()
  // Wait for the product pack units + tax rule to arrive before filling, so an
  // in-flight product-detail response cannot overwrite a just-typed field.
  await page.waitForFunction(() => {
    const mrp = document.querySelector('input[name="line-0-mrp"]')
    const unit = document.querySelector('select[name="line-0-unit"]')
    return Boolean(mrp && mrp.value !== '' && unit && unit.value !== '')
  })
  await page.locator('input[name="line-0-batch"]').fill(options.batchNo)
  await page.locator('input[name="line-0-expiry"]').fill(options.expiryDate)
  await page.locator('input[name="line-0-qty"]').fill(options.qty)
  await page.locator('input[name="line-0-ptr"]').fill(options.ptr)
  await page.locator('input[name="line-0-mrp"]').fill(options.mrp)
  await page.locator('input[name="purchaseDeclaredTotal"]').fill(options.declaredTotal)
  await page.waitForTimeout(150)
}

/** Save the filled manual draft and wait for the draft detail to render. */
async function saveManualDraft(page, invoiceNo) {
  const escaped = invoiceNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  await page.getByRole('button', { name: /Save purchase draft/ }).click()
  const saved = page.getByText(new RegExp(`Purchase draft ${escaped} saved\\.`))
  const errorBox = page.locator('.supply-create-panel .alert-error')
  await Promise.race([saved.waitFor(), errorBox.waitFor()])
  if ((await errorBox.count()) > 0) {
    throw new Error(`saving draft ${invoiceNo} failed: ${(await errorBox.innerText()).trim()}`)
  }
  await page.getByRole('heading', { name: new RegExp(`Invoice ${escaped}`) }).waitFor()
  await page.waitForTimeout(250)
}

const status = await (await fetch(`${base}/api/setup/status`)).json()
if (status.needsSetup) {
  throw new Error('The capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data dir.')
}

const browser = await chromium.launch()
try {
  const owner = await newSession(browser, 'owner', 'Owner#2026')
  const page = owner.page

  // Preconditions: every state must come from this run.
  const beforePurchases = await apiGet(page, '/purchases?limit=1')
  const beforeScans = await apiGet(page, '/ocr/scans?limit=1')
  const beforeDevices = await apiGet(page, '/devices')
  if (beforePurchases.body.total !== 0 || beforeScans.body.total !== 0 || beforeDevices.body.items.length !== 0) {
    throw new Error('The capture server is not fresh. Restart it with PHARMACY_RESET_DATA=1 so screenshots come from this run only.')
  }

  /* ---------------------------------------------------------------- */
  /* Receiving: empty -> create -> validate -> confirm -> posted      */
  /* ---------------------------------------------------------------- */
  await page.goto(`${base}/receiving`)
  await page.getByRole('heading', { name: 'Receive stock', exact: true }).waitFor()
  await page.getByText('No purchase bills yet.').waitFor()
  await shot(page, {
    id: 'receiving-empty-1366',
    title: 'Receive stock — honest empty state',
    route: '/receiving',
    notes: brandText + 'Fresh seeded store: no purchase bills exist. The empty state offers a manual draft or the Android scanner; nothing is fabricated.',
  })

  await fillManualDraft(page, {
    supplierLabel: 'Demo Distributors (SUP-01)',
    invoiceNo: 'MAN-CAP-001',
    productName: 'Demo Para 500',
    batchNo: 'CAP-B1',
    expiryDate: '2027-12-31',
    qty: '2',
    ptr: '24.00',
    mrp: '30.00',
    declaredTotal: '53.76',
  })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(300)
  await shot(page, {
    id: 'receiving-create-draft-1366',
    title: 'Receive stock — new purchase draft form',
    route: '/receiving',
    notes:
      brandText +
      'Owner opens a manual draft: Demo Distributors, invoice MAN-CAP-001, declared bill total ₹53.76 and one catalogue line (Demo Para 500) with batch/expiry/quantity/PTR/MRP. Product pack units and GST are prefilled from the effective catalogue rule.',
  })
  await scrollTo(page, '.supply-line-grid', 100)
  await shot(page, {
    id: 'receiving-create-draft-lines-1366',
    title: 'Receive stock — draft line fields before saving',
    route: '/receiving',
    notes: brandText + 'Same form scrolled to the line: batch CAP-B1, expiry 31 Dec 2027, 2 packs, PTR ₹24.00, MRP ₹30.00, GST 12% / HSN 30049099 derived from the catalogue rule.',
  })

  await saveManualDraft(page, 'MAN-CAP-001')
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(page, {
    id: 'receiving-draft-validation-1366',
    title: 'Receive stock — saved draft, validation passed and ready to post',
    route: '/receiving',
    notes:
      brandText +
      'Draft detail for MAN-CAP-001 after the server validation pass: header facts, validation result, and the explicit two-step Post purchase action (posting is re-validated inside the transaction).',
  })
  await scrollTo(page, 'section[aria-label="Purchase totals"]', 90)
  await shot(page, {
    id: 'receiving-draft-totals-1366',
    title: 'Receive stock — bill totals, declared-total reconciliation and lines',
    route: '/receiving',
    notes:
      brandText +
      'Computed totals (subtotal ₹48.00, GST ₹5.76, total ₹53.76) reconcile exactly with the declared bill total; line table below shows pack quantities, PTR/MRP and landed cost per base unit.',
  })

  await scrollTo(page, '.supply-post-panel', 95)
  await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
  await page.getByText('Confirm posting MAN-CAP-001?').waitFor()
  await shot(page, {
    id: 'receiving-confirm-post-1366',
    title: 'Receive stock — post confirmation step',
    route: '/receiving',
    notes:
      brandText +
      'Post purchase opens an inline confirmation naming the invoice, payable mode, number of stock-creating lines and the irreversibility of posting. Nothing is posted until the second confirmation.',
  })
  await page.getByRole('button', { name: /Yes, post purchase/ }).click()
  await page.getByText(/Purchase MAN-CAP-001 posted\./).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(400)
  await shot(page, {
    id: 'receiving-posted-1366',
    title: 'Receive stock — posted bill snapshot',
    route: '/receiving',
    notes:
      brandText +
      'MAN-CAP-001 is now a posted, immutable snapshot (Posted pill, posted timestamp). The server atomically recorded stock lots, saleable movements, the supplier payable and an audit entry.',
  })
  await scrollTo(page, 'section[aria-label="Stock and ledger posting"]', 95)
  await shot(page, {
    id: 'receiving-posted-stock-ledger-1366',
    title: 'Receive stock — lots and supplier ledger evidence after posting',
    route: '/receiving',
    notes:
      brandText +
      'Posting evidence: lot CAP-B1 for the accepted stock (20 base units) with landed cost, and the supplier ledger entry for the ₹53.76 payable. This is what the posted bill recorded, not a placeholder.',
  })

  /* ---------------------------------------------------------------- */
  /* Stock clerk: may draft + validate, may not post                  */
  /* ---------------------------------------------------------------- */
  const clerk = await newSession(browser, 'stockclerk', 'Stock#2026')
  await clerk.page.goto(`${base}/receiving`)
  await clerk.page.getByRole('heading', { name: 'Receive stock', exact: true }).waitFor()
  await clerk.page.getByText('Draft preparation without posting').waitFor()
  await fillManualDraft(clerk.page, {
    supplierLabel: 'Sample Pharma Agencies (SUP-02)',
    invoiceNo: 'CLK-CAP-001',
    productName: 'Demo Para 650',
    batchNo: 'CAP-C2',
    expiryDate: '2027-11-30',
    qty: '1',
    ptr: '26.00',
    mrp: '36.00',
    declaredTotal: '',
  })
  await saveManualDraft(clerk.page, 'CLK-CAP-001')
  await scrollTo(clerk.page, '.supply-post-panel', 95)
  await shot(clerk.page, {
    id: 'receiving-clerk-readonly-1366',
    title: 'Receive stock — stock clerk can draft but not post',
    route: '/receiving',
    notes:
      brandText +
      'Signed in as the demo stock clerk (purchase.manage, no purchase.post): the draft CLK-CAP-001 is valid and the clerk can re-validate, but the posting area is read-only and no Post purchase button is rendered. The same draft is posted by the owner in the API/E2E journey.',
  })
  await clerk.context.close()

  await page.goto(`${base}/receiving`)
  await page.getByRole('heading', { name: 'Purchase bills' }).waitFor()
  await page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'MAN-CAP-001' }).waitFor()
  await page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'CLK-CAP-001' }).waitFor()
  await shot(page, {
    id: 'receiving-list-1366',
    title: 'Receive stock — purchase bill list with posted bill and draft',
    route: '/receiving',
    notes:
      brandText +
      'Purchase list from GET /api/purchases with status pills, supplier, invoice date, line count, total and updated time; filters and search are backed by the API (not client-side fixtures).',
  })

  /* ---------------------------------------------------------------- */
  /* NO_OPEN_SHIFT: cash draft, shift closed, honest error            */
  /* ---------------------------------------------------------------- */
  const currentShift = await apiGet(page, '/shifts/current')
  if (!currentShift.body.shift) throw new Error('expected the seeded open shift')
  const closed = await apiPost(page, `/shifts/${currentShift.body.shift.id}/close`, {
    countedCashPaise: currentShift.body.expectedCashPaise,
    idempotencyKey: 'capture-close-shift',
  })
  if (closed.status !== 200) throw new Error(`could not close shift for the NO_OPEN_SHIFT capture: ${JSON.stringify(closed.body)}`)

  const supplierLookup = await apiGet(page, '/suppliers?q=SUP-01')
  const productLookup = await apiGet(page, '/products?q=Demo%20Para%20500')
  const paraProduct = productLookup.body.items.find((item) => item.skuCode === 'DEMO-PARA-500')
  expectConflictConsole = true
  const cashDraft = await apiPost(page, '/purchases', {
    supplierId: supplierLookup.body.items[0].id,
    invoiceNo: 'CASH-CAP-001',
    invoiceDate: '2026-12-22',
    paymentMode: 'cash',
    lines: [
      {
        productId: paraProduct.id,
        productNameText: 'Demo Para 500',
        batchNo: 'CAP-CASH-B1',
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
  if (cashDraft.status !== 200) throw new Error(`could not create the cash draft for capture: ${JSON.stringify(cashDraft.body)}`)

  await page.goto(`${base}/receiving`)
  await page.getByRole('heading', { name: 'Purchase bills' }).waitFor()
  await page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'CASH-CAP-001' }).getByRole('button', { name: /Open/ }).click()
  await page.getByRole('heading', { name: /Invoice CASH-CAP-001/ }).waitFor()
  expectConflictConsole = true
  await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
  await page.getByRole('button', { name: /Yes, post purchase/ }).click()
  await page.getByText('Open a cash shift before posting this cash purchase').waitFor()
  expectConflictConsole = false
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(400)
  await shot(page, {
    id: 'receiving-no-shift-1366',
    title: 'Receive stock — cash purchase blocked by NO_OPEN_SHIFT with next-step guidance',
    route: '/receiving',
    notes:
      brandText +
      'The seeded shift was closed through the finance API and a cash draft CASH-CAP-001 was prepared via POST /api/purchases before attempting to post from the UI. The server returned 409 NO_OPEN_SHIFT; the UI names the cause, states that nothing was posted and links to Daily close. The shift is reopened afterwards.',
  })
  const reopenedShift = await apiPost(page, '/shifts/open', { openingCashPaise: 200000, idempotencyKey: 'capture-reopen-shift' })
  if (reopenedShift.status !== 200) throw new Error(`could not reopen the shift after the NO_OPEN_SHIFT capture: ${JSON.stringify(reopenedShift.body)}`)

  /* ---------------------------------------------------------------- */
  /* Scanner: empty -> pairing code -> paired device -> revoke        */
  /* ---------------------------------------------------------------- */
  await page.goto(`${base}/scanner`)
  await page.getByRole('heading', { name: 'Android invoice scanner', exact: true }).waitFor()
  await page.getByText('No scan packages have arrived yet.').waitFor()
  await shot(page, {
    id: 'scanner-empty-1366',
    title: 'Invoice scanner — honest empty state and separate-Android-app notice',
    route: '/scanner',
    notes:
      brandText +
      'No scan packages yet. The page states that capture happens only in the separate Android app and that this PC screen does not simulate a capture; there are no fake scans or camera controls.',
  })

  await page.getByRole('tab', { name: /Devices & pairing/ }).click()
  await page.getByRole('heading', { name: 'Pair a shop Android phone' }).waitFor()
  await page.getByRole('button', { name: /Generate pairing code/ }).click()
  await page.getByTestId('pairing-code').waitFor()
  const pairingCode = (await page.getByTestId('pairing-code').innerText()).trim()
  await shot(page, {
    id: 'scanner-pairing-code-1366',
    title: 'Invoice scanner — short-lived one-time pairing code with instructions',
    route: '/scanner',
    notes:
      brandText +
      'Owner generated a single-use 8-character pairing code through POST /api/devices/pairing (5-minute TTL). The screen shows the code, live countdown/expiry and steps for entering it manually in the Android app. No QR image is rendered; the plaintext code is shown once.',
  })
  const pairResponse = await fetch(`${base}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairingCode, name: 'Counter Android 01' }),
  })
  if (!pairResponse.ok) throw new Error(`pairing via the public device endpoint failed: ${pairResponse.status}`)
  await page.getByRole('button', { name: 'Refresh devices', exact: true }).click()
  await page.locator('.supply-device').filter({ hasText: 'Counter Android 01' }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(page, {
    id: 'scanner-paired-device-1366',
    title: 'Invoice scanner — paired Android device listed with last-seen state',
    route: '/scanner',
    notes:
      brandText +
      'The pairing code was exchanged once through POST /api/devices/pair (the real phone-side contract); the new device appears from GET /api/devices as Active with its pairing time and “no uploads yet”. Per-device Revoke is available.',
  })
  const deviceRow = page.locator('.supply-device').filter({ hasText: 'Counter Android 01' })
  await deviceRow.getByRole('button', { name: 'Revoke', exact: true }).click()
  await page.getByText(/Revoke Counter Android 01\?/).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(page, {
    id: 'scanner-revoke-confirm-1366',
    title: 'Invoice scanner — per-device revoke confirmation',
    route: '/scanner',
    notes: brandText + 'Revoking a device asks for explicit confirmation and explains that the phone must pair again; scans already on the PC are kept.',
  })
  await page.getByRole('button', { name: 'Confirm revoke' }).click()
  await page.getByText(/Device revoked\./).waitFor()
  await page.locator('.supply-device').filter({ hasText: 'Counter Android 01' }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(page, {
    id: 'scanner-device-revoked-1366',
    title: 'Invoice scanner — revoked device kept for audit, uploads blocked',
    route: '/scanner',
    notes:
      brandText +
      'After POST /api/devices/:id/revoke the device row stays visible with a Revoked pill and revoked timestamp; the pairing code box is still shown until it expires and no token is exposed in the UI.',
  })

  /* ---------------------------------------------------------------- */
  /* Scanner: scan list -> review -> evidence -> create draft         */
  /* ---------------------------------------------------------------- */
  const scanA = JSON.parse(readFileSync(new URL('../tests/fixtures/ocr/synthetic-a.json', import.meta.url), 'utf8'))
  scanA.scanId = 'ocr-cap-a-0001'
  const importedA = await apiPost(page, '/ocr/import', scanA)
  if (importedA.status !== 200) throw new Error(`scan import failed: ${JSON.stringify(importedA.body)}`)
  await page.getByRole('tab', { name: /Scan packages/ }).click()
  await page.getByRole('button', { name: /Refresh scans/ }).click()
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-a-0001' }).waitFor()
  await shot(page, {
    id: 'scanner-list-1366',
    title: 'Invoice scanner — scan package list from GET /api/ocr/scans',
    route: '/scanner',
    notes:
      brandText +
      'Synthetic scan package ocr-cap-a-0001 (Demo Distributors, DD/2026/0042) was imported through the real POST /api/ocr/import endpoint. The list shows scan id, received time, channel, supplier guess, detected layout, parsed row count and status “Parsed · needs review”.',
  })
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-a-0001' }).getByRole('button', { name: /Review/ }).click()
  await page.locator('.supply-mono-title').waitFor()
  await page.waitForTimeout(400)
  await shot(page, {
    id: 'scanner-scan-review-1366',
    title: 'Invoice scanner — parsed scan header with source, reconciliation and rows',
    route: '/scanner',
    notes:
      brandText +
      'Review of ocr-cap-a-0001: supplier Demo Distributors, invoice DD/2026/0042 dated 22 Dec 2026, declared total ₹868.00 matching the sum of parsed rows, 1 page / 35 positioned OCR blocks, and two parsed rows. The original image is not rendered; only metadata and OCR evidence are shown.',
  })
  await page.locator('.supply-evidence').first().locator('summary').click()
  await scrollTo(page, '.supply-scan-rows', 95)
  await shot(page, {
    id: 'scanner-scan-evidence-1366',
    title: 'Invoice scanner — per-row OCR evidence with observed text, confidence and position',
    route: '/scanner',
    notes:
      brandText +
      'Expanded evidence for row 1: each field (product, batch, expiry, quantities, PTR, MRP, GST, line total) shows the observed OCR text, confidence (96%) and page-pixel bbox. Row-level confidence is aggregated from the evidence only; no raw image/base64 is exposed.',
  })
  await scrollTo(page, 'section[aria-label="Create purchase draft from scan"]', 95)
  await shot(page, {
    id: 'scanner-create-draft-1366',
    title: 'Invoice scanner — human-review draft form prefilled from the parsed scan',
    route: '/scanner',
    notes:
      brandText +
      'Draft creation form prefilled from the parsed header: supplier from the scan (Demo Distributors), invoice number DD/2026/0042, invoice date 22 Dec 2026, credit payment mode and declared total ₹868.00, with an explicit supplier override for missing/ambiguous matches.',
  })
  await page.getByRole('button', { name: 'Create purchase draft', exact: true }).click()
  await page.getByText('Purchase draft created', { exact: true }).waitFor()
  await page.waitForTimeout(500)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(300)
  await shot(page, {
    id: 'scanner-draft-created-1366',
    title: 'Invoice scanner — draft created from the scan, linked to the purchase',
    route: '/scanner',
    notes:
      brandText +
      'POST /api/ocr/scans/:id/create-draft mapped both parsed rows (2 of 2 matched a catalogue product) and created a purchase draft without posting stock. The scan is marked draft_created and the success panel links straight to the purchase detail.',
  })
  await scrollTo(page, 'section[aria-label="Create purchase draft from scan"]', 90)
  await shot(page, {
    id: 'scanner-draft-mapping-1366',
    title: 'Invoice scanner — row mapping outcomes carried onto the draft',
    route: '/scanner',
    notes:
      brandText + 'Mapping table for the created draft: row 1 and row 2 both “matched” with their matched catalogue product and unit; any unmatched or ambiguous rows would be listed here and would block posting on the draft.',
  })
  await page.getByRole('button', { name: /Open purchase draft/ }).first().click()
  await page.getByRole('heading', { name: /Invoice DD\/2026\/0042/ }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(400)
  await shot(page, {
    id: 'receiving-from-scan-1366',
    title: 'Receive stock — purchase draft created from the OCR scan (linked back to the scan)',
    route: '/receiving',
    notes:
      brandText +
      'Following “Open purchase draft” from the scanner lands on the draft detail created from ocr-cap-a-0001: source tag “Created from OCR scan”, a View source scan link, OCR row origin on each line, validation passed and the normal owner-only post action. Stock is not posted by scanning alone.',
  })

  // A second, still-parsed scan for the cashier read-only capture.
  const scanB = JSON.parse(readFileSync(new URL('../tests/fixtures/ocr/synthetic-b.json', import.meta.url), 'utf8'))
  scanB.scanId = 'ocr-cap-b-0001'
  const importedB = await apiPost(page, '/ocr/import', scanB)
  if (importedB.status !== 200) throw new Error(`second scan import failed: ${JSON.stringify(importedB.body)}`)
  await page.goto(`${base}/scanner`)
  await page.getByRole('button', { name: /Refresh scans/ }).click()
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-a-0001' }).waitFor()
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-b-0001' }).waitFor()
  await shot(page, {
    id: 'scanner-list-mixed-1366',
    title: 'Invoice scanner — scan list with drafted and still-parsed packages',
    route: '/scanner',
    notes:
      brandText +
      'After drafting, ocr-cap-a-0001 shows “Draft created” with an Open draft shortcut; ocr-cap-b-0001 (Sample Pharma Agencies, 3 rows) remains “Parsed · needs review”. Status and channel filters are applied by the API.',
  })

  /* ---------------------------------------------------------------- */
  /* Cashier read-only states                                          */
  /* ---------------------------------------------------------------- */
  const cashier = await newSession(browser, 'cashier', 'Cashier#2026')
  await cashier.page.goto(`${base}/scanner`)
  const cashierRow = cashier.page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-b-0001' })
  await cashierRow.waitFor()
  await cashierRow.getByRole('button', { name: /Review/ }).click()
  await cashier.page.locator('.supply-mono-title').waitFor()
  await scrollTo(cashier.page, 'section[aria-label="Create purchase draft from scan"]', 95)
  await shot(cashier.page, {
    id: 'scanner-cashier-readonly-1366',
    title: 'Invoice scanner — cashier sees OCR review but no draft-creation control',
    route: '/scanner',
    notes:
      brandText +
      'Signed in as the demo cashier (ocr.review, no purchase.manage): parsed rows and evidence are readable, with an explicit note that creating a purchase draft requires purchase.manage. No create-draft form or button is rendered, and the drafted scan exposes no Open draft link.',
  })
  await cashier.page.getByRole('tab', { name: /Devices & pairing/ }).click()
  await cashier.page.getByText('Device pairing requires device.manage').waitFor()
  await cashier.page.evaluate(() => window.scrollTo(0, 0))
  await cashier.page.waitForTimeout(350)
  await shot(cashier.page, {
    id: 'scanner-cashier-devices-1366',
    title: 'Invoice scanner — cashier sees honest device/pairing restriction',
    route: '/scanner',
    notes:
      brandText +
      'The cashier has no device.manage permission: the devices tab states the required permission and renders no pairing code, device list or revoke controls (the API also returns 403 for these endpoints).',
  })
  await cashier.context.close()

  /* ---------------------------------------------------------------- */
  /* 1024×768 layout checks                                            */
  /* ---------------------------------------------------------------- */
  const small = await newSession(browser, 'owner', 'Owner#2026', 1024, 768)
  await small.page.goto(`${base}/receiving`)
  await small.page.getByRole('heading', { name: 'Purchase bills' }).waitFor()
  await small.page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'MAN-CAP-001' }).waitFor()
  await shot(small.page, {
    id: 'receiving-list-1024',
    title: 'Receive stock — purchase list at 1024×768',
    route: '/receiving',
    notes: brandText + 'Low-resolution layout check at 1024×768: purchase list with no page-level horizontal overflow (wide data tables scroll inside their own wrapper).',
  })
  await small.page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'MAN-CAP-001' }).getByRole('button', { name: /Open/ }).click()
  await small.page.getByRole('heading', { name: /Invoice MAN-CAP-001/ }).waitFor()
  await small.page.evaluate(() => window.scrollTo(0, 0))
  await small.page.waitForTimeout(400)
  await shot(small.page, {
    id: 'receiving-detail-1024',
    title: 'Receive stock — posted purchase detail at 1024×768',
    route: '/receiving',
    notes: brandText + 'Low-resolution check of the posted bill detail at 1024×768; no page-level horizontal overflow.',
  })
  await small.page.goto(`${base}/scanner`)
  await small.page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-a-0001' }).waitFor()
  await shot(small.page, {
    id: 'scanner-list-1024',
    title: 'Invoice scanner — scan package list at 1024×768',
    route: '/scanner',
    notes: brandText + 'Low-resolution check of the scan list at 1024×768; no page-level horizontal overflow.',
  })
  await small.page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-a-0001' }).getByRole('button', { name: /Review/ }).click()
  await small.page.locator('.supply-mono-title').waitFor()
  await small.page.waitForTimeout(400)
  await shot(small.page, {
    id: 'scanner-detail-1024',
    title: 'Invoice scanner — parsed scan detail at 1024×768',
    route: '/scanner',
    notes: brandText + 'Low-resolution check of the parsed scan detail (header, reconciliation and rows) at 1024×768; no page-level horizontal overflow.',
  })
  await small.context.close()

  await owner.context.close()
} finally {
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
