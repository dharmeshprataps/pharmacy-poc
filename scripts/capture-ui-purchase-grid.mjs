#!/usr/bin/env node
// Capture real screenshots for the owner-UX follow-up (task-51):
// compact keyboard purchase grid + OCR review workspace.
//
// Usage:
//   node scripts/capture-ui-purchase-grid.mjs --base-url http://127.0.0.1:4310 --out docs/agent-ops/screens/pr-<N>
//
// Requires a freshly seeded demo server (PHARMACY_SEED_DEMO=1, fresh data dir).
// The script refuses a dirty store so every state below comes from this run.
// It creates real records through the real UI/APIs: a 2-line manual purchase
// grid draft, a synthetic invoice photo imported via /api/ocr/import, a review
// workspace with wrong/unmatched/past-expiry rows corrected and verified, the
// reviewed draft edited in the grid (declared-total mismatch corrected), and a
// single owner post. Screens at 1366×768, 1024×768 and the 125%-equivalent
// 1093×614. No screenshot is approved here.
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
const evidence = `node scripts/capture-ui-purchase-grid.mjs --base-url ${base} --out ${outDir}`
const screens = []
const errors = []
const syntheticNote = 'Synthetic demo seed data only; local SQLite; no remote assets. '

const log = (message) => console.log(message)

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
    if (message.type() === 'error') errors.push(`CONSOLE ${message.text()}`)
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
  await page.waitForTimeout(320)
  const size = page.viewportSize()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow) errors.push(`OVERFLOW ${id} at ${size?.width}x${size?.height}`)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport: `${size?.width}x${size?.height}`, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${id}.png`)
}

const status = await (await fetch(`${base}/api/setup/status`)).json()
if (status.needsSetup) throw new Error('The capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data dir.')

const browser = await chromium.launch()
try {
  const owner = await newSession(browser, 'owner', 'Owner#2026')
  const page = owner.page
  const beforePurchases = await apiGet(page, '/purchases?limit=1')
  const beforeScans = await apiGet(page, '/ocr/scans?limit=1')
  if (beforePurchases.body.total !== 0 || beforeScans.body.total !== 0) {
    throw new Error('The capture server is not fresh. Restart with PHARMACY_RESET_DATA=1 so screenshots come from this run only.')
  }

  /* ---------------------------------------------------------------- */
  /* Manual 2-line purchase grid -> inline error -> saved draft        */
  /* ---------------------------------------------------------------- */
  await page.goto(`${base}/receiving`)
  await page.getByRole('heading', { name: 'Receive stock', exact: true }).waitFor()
  await page.getByRole('button', { name: /New purchase draft/ }).first().click()
  await page.getByRole('heading', { name: 'New purchase draft' }).waitFor()
  await page.locator('#purchase-supplier').selectOption({ label: 'Demo Distributors (SUP-01)' })
  await page.locator('input[name="purchaseInvoiceNo"]').fill('CAP-GRID-001')

  async function fillLine(index, { search, batch, expiry, qty, ptr, mrp }) {
    await page.locator(`input[name="line-${index}-search"]`).fill(search)
    await page.locator('.supply-product-result').filter({ hasText: search }).first().waitFor()
    await page.locator('.supply-product-result').filter({ hasText: search }).first().click()
    await page.locator(`input[name="line-${index}-batch"]`).waitFor()
    await page.waitForFunction((idx) => {
      const mrpInput = document.querySelector(`input[name="line-${idx}-mrp"]`)
      const unit = document.querySelector(`select[name="line-${idx}-unit"]`)
      return Boolean(mrpInput && mrpInput.value !== '' && unit && unit.value !== '')
    }, index)
    await page.locator(`input[name="line-${index}-batch"]`).fill(batch)
    await page.locator(`input[name="line-${index}-expiry"]`).fill(expiry)
    await page.locator(`input[name="line-${index}-qty"]`).fill(qty)
    await page.locator(`input[name="line-${index}-ptr"]`).fill(ptr)
    await page.locator(`input[name="line-${index}-mrp"]`).fill(mrp)
  }

  await fillLine(0, { search: 'Demo Para 500', batch: 'CAP-G1', expiry: '2027-12-31', qty: '2', ptr: '24.00', mrp: '30.00' })
  await page.getByRole('button', { name: /Add row/ }).click()
  await fillLine(1, { search: 'Demo Para 650', batch: 'CAP-G2', expiry: '2027-11-30', qty: '1', ptr: '26.00', mrp: '36.00' })
  await page.locator('input[name="purchaseDeclaredTotal"]').fill('82.88')
  await page.waitForTimeout(500)
  await scrollTo(page, '.pgrid-scroll', 110)
  await shot(page, {
    id: 'receiving-grid-create-1366',
    title: 'Receive stock — compact 2-line purchase grid with live source-vs-computed totals',
    route: '/receiving',
    notes:
      syntheticNote +
      'Manual draft CAP-GRID-001: two lines entered in the compact grid (Demo Para 500 2 packs @ PTR ₹24.00; Demo Para 650 1 pack @ PTR ₹26.00). The sticky summary shows source/declared ₹82.88 vs computed ₹82.88 (difference ₹0.00, “Source total matches computed total”), GST and accepted stock; persistent column headers show PTR/MRP, GST/HSN, line total/discount and per-row qty (billed/free/accepted/rejected/short).',
  })

  // Inline blocking error: clear row 1 batch and try to save.
  await page.locator('input[name="line-0-batch"]').fill('')
  await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()
  await page.getByRole('alert', { name: 'Validation issues' }).waitFor()
  await scrollTo(page, '.pgrid-issue-summary', 80)
  await shot(page, {
    id: 'receiving-grid-error-1366',
    title: 'Receive stock — inline blocking error with jump-to-cell, entries preserved',
    route: '/receiving',
    notes:
      syntheticNote +
      'Clearing the Batch cell and pressing “Save purchase draft” keeps the form (no draft created): the issue summary names BATCH_REQUIRED / line 1, the cell is marked invalid and focused for correction, and all other entered values (qty 2, PTR/MRP, second line) remain. Clicking an issue or “Jump to next issue” focuses the blocking cell.',
  })
  // Fix and save the manual grid draft (kept as a draft for the 1024/125% edit captures).
  await page.locator('input[name="line-0-batch"]').fill('CAP-G1')
  await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()
  await page.getByRole('heading', { name: /Invoice CAP-GRID-001/ }).waitFor()

  /* ---------------------------------------------------------------- */
  /* CSV/XLSX import preview loads into the same grid, no draft yet    */
  /* ---------------------------------------------------------------- */
  await page.getByRole('button', { name: /New purchase draft/ }).first().click()
  await page.getByRole('heading', { name: 'New purchase draft' }).waitFor()
  await page.locator('#purchase-supplier').selectOption({ label: 'Demo Distributors (SUP-01)' })
  await page.locator('input[name="purchaseInvoiceNo"]').fill('CAP-CSV-001')
  const csvText = [
    'Product,Batch,Expiry,Qty,Free,PTR,MRP,Tax%,HSN,Discount,Total',
    'Demo Para 500,CSV-B1,12/2027,2,0,24.00,30.00,12,30049099,0,53.76',
    'Mystery Tonic 100ml,CSV-B2,12/2027,1,0,35.00,42.00,12,,0,39.20',
  ].join('\r\n')
  await page.locator('input[name="purchaseImportFile"]').setInputFiles({ name: 'csv-grid.csv', mimeType: 'text/csv', buffer: Buffer.from(csvText) })
  await page.getByText('CSV / XLSX preview loaded into the grid').waitFor()
  await page.locator('.pgrid tbody tr[data-line]').nth(1).waitFor()
  await page.waitForFunction(() => {
    const unit = document.querySelector('select[name="line-0-unit"]')
    const unit1 = document.querySelector('select[name="line-1-unit"]')
    return Boolean(unit && unit.value !== '')
  })
  await page.locator('input[name="purchaseDeclaredTotal"]').fill('92.96')
  await page.waitForTimeout(500)
  await scrollTo(page, '.pgrid-toolbar', 84)
  await shot(page, {
    id: 'receiving-grid-csv-import-1366',
    title: 'Receive stock — CSV/XLSX import preview loaded into the same editable purchase grid',
    route: '/receiving',
    notes:
      syntheticNote +
      'A synthetic supplier CSV (2 rows: one catalogue match “Demo Para 500”, one unknown “Mystery Tonic 100ml”) was uploaded through the real POST /api/purchases/import-preview. Preview itself created no draft or stock: its rows are now editable grid rows with the imported batch/expiry/qty/PTR/MRP/GST, matched/unmatched status, source fingerprint notice and live totals. Saving flags the unmatched row until it is mapped (or removed); the same grid validates and posts.',
  })
  // Resolve the unmatched CSV row via the indexed lookup and save the third draft (draft only).
  await page.locator('input[name="line-1-search"]').fill('Demo Vitamin C')
  await page.locator('.supply-product-result').filter({ hasText: 'Demo Vitamin C' }).first().waitFor()
  await page.locator('.supply-product-result').filter({ hasText: 'Demo Vitamin C' }).first().click()
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: 'Save purchase draft', exact: true }).click()
  await page.getByRole('heading', { name: /Invoice CAP-CSV-001/ }).waitFor()

  /* ---------------------------------------------------------------- */
  /* OCR review workspace: source photo + editable rows + verification */
  /* ---------------------------------------------------------------- */
  const scan = JSON.parse(readFileSync(new URL('../tests/fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
  scan.scanId = 'ocr-cap-grid-0001'
  const imported = await apiPost(page, '/ocr/import', scan)
  if (imported.status !== 200) throw new Error(`scan import failed: ${JSON.stringify(imported.body)}`)
  await page.goto(`${base}/scanner`)
  await page.getByRole('button', { name: /Refresh scans/ }).click()
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-grid-0001' }).getByRole('button', { name: /Review/ }).click()
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor()
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await page.getByTestId('row-outcome-2').filter({ hasText: 'Matched' }).waitFor()
  await page.waitForTimeout(900)
  await scrollTo(page, '.ocrw-layout', 80)
  await shot(page, {
    id: 'scanner-review-source-1366',
    title: 'Invoice scanner — review workspace with source photo beside editable OCR rows',
    route: '/scanner',
    notes:
      syntheticNote +
      'Synthetic invoice photo for ocr-cap-grid-0001 (Demo Distributors, DD/2026/0042, ₹868.00) loaded from the authenticated, permissioned, audited image endpoint. The review workspace shows the source photo with scan metadata; the editable rows, mapping status and totals sit alongside it. Raw base64 is never in the scan JSON.',
  })

  // Mixed mapping/unreadable state: row 1 becomes unmatched + missing batch, row 2 gets a past expiry.
  await page.locator('input[name="ocrLine-1-batch"]').fill('')
  await page.locator('input[name="ocrLine-1-product"]').fill('Totally Unknown Medicine')
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Unmatched' }).waitFor()
  await page.locator('input[name="ocrLine-2-expiry"]').fill('2026-12-01')
  await page.waitForTimeout(900)
  await page.getByRole('button', { name: /Needs attention/ }).click()
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: 'Jump to next issue', exact: true }).click()
  await scrollTo(page, '.ocrw-toolbar', 80)
  await shot(page, {
    id: 'scanner-review-errors-1366',
    title: 'Invoice scanner — mixed unmatched/unreadable rows with textual status, filter and blocking summary',
    route: '/scanner',
    notes:
      syntheticNote +
      'Row 1 product text was changed to an unknown medicine (textual status “Unmatched · …”; PRODUCT_UNMATCHED) and its batch cleared (BATCH_REQUIRED); row 2 expiry was set to a past date (EXPIRY_NOT_FUTURE). The “Needs attention” filter shows the problem rows; the blocking summary lists codes and “Jump to next issue” focused the first flagged cell. Entries are preserved; the Create draft button is disabled.',
  })

  // Correct row 1 through the indexed medicine lookup (matches reviewer choice), restore batch/expiry.
  await page.getByRole('button', { name: /All rows/ }).click()
  const productInput = page.locator('input[name="ocrLine-1-product"]')
  await productInput.fill('Demo Para 500')
  await page.locator('.ocrw-lookup .supply-product-result').filter({ hasText: 'Demo Para 500' }).first().waitFor()
  await productInput.press('Enter')
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await page.locator('input[name="ocrLine-1-batch"]').fill('DP500-A')
  await page.locator('input[name="ocrLine-2-expiry"]').fill('2027-10-31')
  await page.waitForTimeout(900)

  // Total mismatch state.
  await page.locator('input[name="draftDeclaredTotal"]').fill('860.00')
  await page.locator('.ocrw-totals').filter({ hasText: 'Differs from the declared total' }).waitFor()
  await page.waitForTimeout(500)
  await scrollTo(page, '.ocrw-totals', 90)
  await shot(page, {
    id: 'scanner-review-total-mismatch-1366',
    title: 'Invoice scanner — source/declared vs computed total discrepancy blocks draft creation',
    route: '/scanner',
    notes:
      syntheticNote +
      'Declared bill total edited to ₹860.00 while the reviewed rows compute ₹868.00: the totals strip shows “Differs from the declared total by −₹8.00” and the blocker list adds TOTAL_MISMATCH. The Create draft button stays disabled until the discrepancy is resolved; corrected back to ₹868.00 before verification.',
  })

  await page.locator('input[name="draftDeclaredTotal"]').fill('868.00')
  await page.locator('.ocrw-totals').filter({ hasText: 'Source total matches computed total' }).waitFor()
  await page.getByRole('button', { name: /Confirm all reviewed rows/ }).click()
  await page.locator('input[name="ocrConfirmReview"]').check()
  await page.waitForTimeout(600)
  await scrollTo(page, '.ocrw-confirm', 300)
  await shot(page, {
    id: 'scanner-review-verified-1366',
    title: 'Invoice scanner — every row explicitly verified and final review confirmation ticked',
    route: '/scanner',
    notes:
      syntheticNote +
      'Both rows show “Row verified” after the reviewer compared batch/expiry/qty/unit/PTR/MRP/GST against the source photo; the final confirmation checkbox is ticked. The blocker list is empty, “All reviewed rows verified and reconciled” is shown, and “Create purchase draft” is enabled. Changing any field or the header resets verification.',
  })

  await page.getByRole('button', { name: 'Create purchase draft', exact: true }).click()
  await page.getByText('Purchase draft created', { exact: true }).waitFor()
  await scrollTo(page, '.ocrw-success', 80)
  await shot(page, {
    id: 'scanner-review-created-1366',
    title: 'Invoice scanner — reviewed draft created with row mapping result and link to purchase',
    route: '/scanner',
    notes:
      syntheticNote +
      'After explicit verification, POST /api/ocr/scans/:id/create-draft created a valid purchase draft from the reviewed rows (2 of 2 matched, batch/row edits preserved, review snapshot stored). Stock is not posted; the success panel links to the purchase draft, which opens in the same editable grid.',
  })

  await page.getByRole('button', { name: /Open purchase draft/ }).first().click()
  await page.getByRole('heading', { name: /Invoice DD\/2026\/0042/ }).waitFor()
  await page.getByRole('button', { name: /Edit draft/ }).click()
  await page.getByRole('heading', { name: /Edit purchase draft/ }).waitFor()
  await page.waitForTimeout(1100)
  await scrollTo(page, '.pgrid-scroll', 110)
  await shot(page, {
    id: 'receiving-grid-edit-ocr-1366',
    title: 'Receive stock — OCR-reviewed draft opened in the same editable purchase grid',
    route: '/receiving',
    notes:
      syntheticNote +
      'The draft created from ocr-cap-grid-0001 opens in the shared grid: two hydrated lines with pack units (10 base each), OCR source line totals (₹672.00 / ₹196.00), the source-rows sum ₹868.00, accepted stock 150 base units (free 20) and the declared-total reconciliation. OCR rows are ordinary editable cells; nothing is read-only or silently inferred.',
  })

  // Live mismatch while editing: change row 1 billed qty 10 -> 12.
  await page.locator('input[name="line-0-qty"]').fill('12')
  await page.locator('.pgrid-summary').filter({ hasText: 'Difference −₹134.40 vs source' }).waitFor()
  await page.getByRole('button', { name: 'Save & validate draft', exact: true }).click()
  await page.getByRole('alert', { name: 'Validation issues' }).waitFor()
  await scrollTo(page, '.pgrid-issue-summary', 80)
  await shot(page, {
    id: 'receiving-grid-edit-mismatch-1366',
    title: 'Receive stock — edit-grid qty change caught by live reconciliation and blocking validation',
    route: '/receiving',
    notes:
      syntheticNote +
      'Changing row 1 billed qty from 10 to 12 packs raises the computed total to ₹1,002.40 while the declared bill total is ₹868.00: the sticky summary shows “Difference −₹134.40 vs source”. “Save & validate draft” stays in the editor with TOTAL_MISMATCH in the blocker list, focuses the declared-total cell and keeps the edited qty (no server write, no stock).',
  })

  await page.locator('input[name="purchaseDeclaredTotal"]').fill('1002.40')
  await page.locator('.pgrid-summary').filter({ hasText: 'Source total matches computed total' }).waitFor()
  await page.getByRole('button', { name: 'Save & validate draft', exact: true }).click()
  await page.getByRole('heading', { name: /Invoice DD\/2026\/0042/ }).waitFor()
  await page.getByText(/updated and validated/).waitFor()
  await page.getByRole('button', { name: 'Post purchase', exact: true }).click()
  await page.getByRole('button', { name: /Yes, post purchase/ }).click()
  await page.getByText(/Purchase DD\/2026\/0042 posted\./).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(500)
  await shot(page, {
    id: 'receiving-ocr-posted-1366',
    title: 'Receive stock — reviewed-and-corrected OCR purchase posted once',
    route: '/receiving',
    notes:
      syntheticNote +
      'After correcting the declared total to ₹1,002.40 the draft validated and the owner posted it once: the receipt total reconciles to the edited 12-pack line plus the 5-pack line (140 + 50 base units including 2 free packs), and the supplier payable/ledger entry is created in the same transaction. Scanning/drafting never posted stock on its own.',
  })

  /* ---------------------------------------------------------------- */
  /* 1024×768: populated grid + review workspace with source toggle    */
  /* ---------------------------------------------------------------- */
  const medium = await newSession(browser, 'owner', 'Owner#2026', 1024, 768)
  await medium.page.goto(`${base}/receiving`)
  await medium.page.getByRole('heading', { name: 'Purchase bills' }).waitFor()
  await medium.page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'CAP-GRID-001' }).getByRole('button', { name: /Open/ }).click()
  await medium.page.getByRole('heading', { name: /Invoice CAP-GRID-001/ }).waitFor()
  await medium.page.getByRole('button', { name: /Edit draft/ }).click()
  await medium.page.getByRole('heading', { name: /Edit purchase draft/ }).waitFor()
  await medium.page.waitForTimeout(1100)
  await scrollTo(medium.page, '.pgrid-scroll', 110)
  await shot(medium.page, {
    id: 'receiving-grid-1024',
    title: 'Receive stock — populated editable purchase grid at 1024×768',
    route: '/receiving',
    notes:
      syntheticNote +
      '1024×768 check of the populated 2-line grid (manual draft CAP-GRID-001): the page itself has no horizontal scroll; the wide grid scrolls inside its own region with sticky column headers, and the sticky summary keeps source-vs-computed totals/actions visible. This is the required “populated grid at 1024×768” capture.',
  })

  const scan1024 = JSON.parse(readFileSync(new URL('../tests/fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
  scan1024.scanId = 'ocr-cap-grid-1024-0001'
  const imported1024 = await apiPost(medium.page, '/ocr/import', scan1024)
  if (imported1024.status !== 200) throw new Error(`1024 scan import failed: ${JSON.stringify(imported1024.body)}`)
  await medium.page.goto(`${base}/scanner`)
  await medium.page.getByRole('button', { name: /Refresh scans/ }).click()
  await medium.page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-grid-1024-0001' }).getByRole('button', { name: /Review/ }).click()
  await medium.page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor()
  await medium.page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await medium.page.waitForTimeout(900)
  await scrollTo(medium.page, '.ocrw-layout', 80)
  await shot(medium.page, {
    id: 'scanner-review-1024',
    title: 'Invoice scanner — review workspace at 1024×768 (source preview collapsed to keep rows in view)',
    route: '/scanner',
    notes:
      syntheticNote +
      'At 1024×768 the source photo starts collapsed so the editable rows and totals keep the width; “Show source photo” toggles a preview above the rows without unmounting them. No page-level horizontal scroll.',
  })

  // Edit a field, then open the source preview: the edit must survive the toggle.
  await medium.page.locator('input[name="ocrLine-1-batch"]').fill('CAP-1024')
  await medium.page.getByRole('button', { name: /Show source photo/ }).click()
  await medium.page.locator('.ocrw-source-img').waitFor()
  await scrollTo(medium.page, '.ocrw-layout', 80)
  await shot(medium.page, {
    id: 'scanner-review-source-toggle-1024',
    title: 'Invoice scanner — 1024×768 source preview opened without losing the current row/edits',
    route: '/scanner',
    notes:
      syntheticNote +
      'With the source preview toggled open at 1024×768 the original invoice photo is visible above the review; the edited batch value CAP-1024 typed before the toggle is still present (the row state is preserved) and the page still has no horizontal scroll.',
  })

  /* ---------------------------------------------------------------- */
  /* 125% scaling-equivalent viewport (1366/1.25 ≈ 1093 × 614)         */
  /* ---------------------------------------------------------------- */
  const scaled = await newSession(browser, 'owner', 'Owner#2026', 1093, 614)
  await scaled.page.goto(`${base}/receiving`)
  await scaled.page.getByRole('heading', { name: 'Purchase bills' }).waitFor()
  await scaled.page.locator('.supply-purchase-table tbody tr').filter({ hasText: 'CAP-GRID-001' }).getByRole('button', { name: /Open/ }).click()
  await scaled.page.getByRole('heading', { name: /Invoice CAP-GRID-001/ }).waitFor()
  await scaled.page.getByRole('button', { name: /Edit draft/ }).click()
  await scaled.page.getByRole('heading', { name: /Edit purchase draft/ }).waitFor()
  await scaled.page.waitForTimeout(1000)
  await scrollTo(scaled.page, '.pgrid-scroll', 100)
  await shot(scaled.page, {
    id: 'receiving-grid-125',
    title: 'Receive stock — editable purchase grid at 125%-equivalent scaling (1093×614)',
    route: '/receiving',
    notes:
      syntheticNote +
      '125% scaling-equivalent check (1366/1.25 ≈ 1093 wide, 768/1.25 ≈ 614 high) of the populated grid: the page has no horizontal scroll, the grid scrolls in its own region with sticky headers and the summary/actions remain visible. This is browser zoom-equivalent evidence, not a Windows 125% OS-scale measurement.',
  })

  await scaled.page.goto(`${base}/scanner`)
  await scaled.page.getByRole('button', { name: /Refresh scans/ }).click()
  await scaled.page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-cap-grid-1024-0001' }).getByRole('button', { name: /Review/ }).click()
  await scaled.page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor()
  await scaled.page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await scaled.page.waitForTimeout(900)
  await scrollTo(scaled.page, '.ocrw-layout', 80)
  await shot(scaled.page, {
    id: 'scanner-review-125',
    title: 'Invoice scanner — review workspace at 125%-equivalent scaling (1093×614)',
    route: '/scanner',
    notes:
      syntheticNote +
      '125% scaling-equivalent check of the OCR review workspace: rows, mapping status, totals and the verification block stay inside the viewport with no page-level horizontal scroll; the source photo remains available via “Show source photo”.',
  })

  await medium.context.close()
  await scaled.context.close()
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
