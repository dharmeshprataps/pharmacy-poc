#!/usr/bin/env node
// Capture real screenshots of the connected POS screens (billing, invoices &
// returns, prescription workspace) for conductor approval.
//
// Usage:
//   node scripts/capture-ui-pos.mjs --base-url http://127.0.0.1:4310 --out docs/agent-ops/screens/pr-<N>
//
// Expected: a freshly seeded demo workspace (PHARMACY_SEED_DEMO=1,
// PHARMACY_RESET_DATA=1) with the cashier's synthetic open shift. The script
// creates its own synthetic records through the running app/API (a cash sale,
// a linked return + pharmacist disposition, a UPI sale + owner void, a
// pharmacist-captured and verified prescription, an H1 supply and register
// read). No real patient data, no secrets. The seeded demo passwords are
// documented in README.md and used only against this local synthetic fixture.
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4310').replace(/\/$/, '')
const outDir = arg('out', process.env.UI_SCREENSHOT_OUT ?? 'docs/agent-ops/screens/pr-tbd')
mkdirSync(outDir, { recursive: true })

const stamp = Date.now().toString(36).toUpperCase()
const browser = await chromium.launch()
const contexts = []
const shots = []

function attachErrors(page) {
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('CONSOLE', message.text())
  })
}

async function openSession(username, password, viewport = { width: 1366, height: 768 }) {
  const context = await browser.newContext({ viewport })
  contexts.push(context)
  const page = await context.newPage()
  attachErrors(page)
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ }).waitFor()
  return { context, page }
}

async function api(page, path, init = {}) {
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

async function shot(page, name, scrollTo) {
  // Let any deep-link scroll timer settle before positioning the viewport.
  await page.waitForTimeout(180)
  if (scrollTo) {
    const target = page.locator(scrollTo).first()
    await target.scrollIntoViewIfNeeded()
  }
  await page.waitForTimeout(320)
  await page.screenshot({ path: join(outDir, name.endsWith('.png') ? name : `${name}.png`), fullPage: false, animations: 'disabled' })
  shots.push(name)
  console.log('captured', name)
}

function invoiceFromText(text) {
  const match = /DEMO\d{4,}/.exec(text)
  if (!match) throw new Error(`No invoice number in: ${text.slice(0, 200)}`)
  return match[0]
}

async function productId(page, query) {
  const res = await api(page, `/products?status=active&q=${encodeURIComponent(query)}`)
  const item = res.items.find((candidate) => candidate.name.toLowerCase().includes(query.toLowerCase()))
  if (!item) throw new Error(`Product not found: ${query}`)
  return item.id
}

let cashierSession
let pharmacistSession
let ownerSession
let shiftClosedId = ''

try {
  // ── A. Cashier: billing, receipts, invoice detail, return, UPI sale ───────
  cashierSession = await openSession('cashier', 'Cashier#2026')
  let page = cashierSession.page

  await page.goto(`${base}/billing`)
  await page.getByRole('heading', { name: 'Counter billing', exact: true }).waitFor()

  // Rx gate guidance before any prescription is selected.
  await page.getByLabel('Search products').fill('ColdCare')
  await page.getByRole('button', { name: 'Add Demo ColdCare' }).click()
  await page.getByText('Prescription required', { exact: true }).waitFor()
  await shot(page, 'billing-rx-guidance-1366', '.pos-billing-side .alert-warning')
  await page.getByRole('button', { name: 'Remove Demo ColdCare' }).click()

  // Product search + cart + live GST quote with a saved customer.
  await page.getByLabel('Search products').fill('Para 500')
  await page.getByRole('button', { name: 'Add Demo Para 500' }).click()
  await page.getByLabel('Quantity for Demo Para 500').fill('2')
  const customers = await api(page, '/customers?q=Demo%20Customer')
  const customer = customers.items.find((candidate) => candidate.name === 'Demo Customer')
  await page.getByLabel('Customer (optional)').selectOption(customer.id)
  await page.getByTestId('bill-total').waitFor()
  await page.getByTestId('bill-total').filter({ hasText: '₹60.00' }).waitFor()
  // Confirm the FEFO lot allocation, then re-open the lookup so the capture shows search + cart + quote together.
  await page.getByRole('button', { name: 'Confirm lots for Demo Para 500' }).click()
  await page.getByTestId('lots-confirmed').waitFor()
  await page.getByLabel('Search products').fill('Para 500')
  await page.getByTestId('product-result').filter({ hasText: 'Demo Para 500' }).waitFor()
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }))
  await shot(page, 'billing-cart-1366')

  // Post the cash sale, then print the thermal receipt from the success panel.
  await page.getByRole('button', { name: /Post sale/ }).click()
  const success = page.getByTestId('sale-success')
  await success.waitFor()
  const invoiceOne = invoiceFromText(await success.innerText())
  await shot(page, 'billing-sale-posted-1366')
  await success.getByRole('button', { name: 'Print thermal receipt' }).click()
  await page.frameLocator('iframe[title="Printable receipt"]').locator('body').waitFor()
  await shot(page, 'billing-receipt-1366', '.pos-receipt-preview')

  // Invoice detail from the billing deep link, then a linked cash return.
  await page.goto(`${base}/invoices?invoice=${invoiceOne}`)
  const invoiceDetail = page.getByTestId('invoice-detail')
  await invoiceDetail.waitFor()
  await shot(page, 'invoice-detail-1366', '.pos-detail-head')
  await invoiceDetail.getByLabel('Return quantity for Demo Para 500').fill('10')
  await invoiceDetail.getByLabel('Refund mode').selectOption('cash')
  await invoiceDetail.getByLabel('Return reason').fill('Synthetic demo: damaged strip returned')
  await invoiceDetail.getByRole('button', { name: 'Create return' }).click()
  await invoiceDetail.getByTestId('returns-section').getByText('Quarantined — awaiting disposition').waitFor()
  await shot(page, 'invoice-return-pending-1366', '.pos-return-card')

  // UPI-only sale from billing (used later for the owner void).
  await page.goto(`${base}/billing`)
  await page.getByLabel('Search products').fill('Para 650')
  await page.getByRole('button', { name: 'Add Demo Para 650' }).click()
  await page.getByTestId('bill-total').filter({ hasText: '₹36.00' }).waitFor()
  await page.getByLabel('Cash amount').fill('0')
  await page.getByLabel('UPI amount').fill('36.00')
  await page.getByLabel('UPI reference').fill(`UPI-DEMO-${stamp}`)
  await page.getByRole('button', { name: 'Confirm lots for Demo Para 650' }).click()
  await page.getByRole('button', { name: /Post sale/ }).click()
  await page.getByTestId('sale-success').waitFor()
  const invoiceTwo = invoiceFromText(await page.getByTestId('sale-success').innerText())
  await page.getByTestId('sale-success').getByRole('button', { name: 'Dismiss', exact: true }).click()

  // ── B. Pharmacist: H1 Rx via API, capture + verify via UI, H1 register ────
  pharmacistSession = await openSession('pharmacist', 'Pharmacist#2026')
  page = pharmacistSession.page
  const coldcareId = await productId(page, 'Demo ColdCare')
  const h1Ref = `RX-H1-DEMO-${stamp}`
  const h1Rx = await api(page, '/prescriptions', {
    method: 'POST',
    body: {
      patient: { name: 'Synthetic H1 Patient', age: 45, gender: 'male', address: '9 Synthetic Street' },
      prescriber: { name: 'Dr Synthetic H1', regNo: 'MH-DEMO-9001', address: 'Clinic Road' },
      rxDate: '2026-12-22',
      reference: h1Ref,
      notes: 'Synthetic demo fixture for the H1 register screenshot',
      lines: [{ productId: coldcareId, authorizedQtyBase: 10, prescribedText: 'ColdCare', refillsAllowed: 0, matchStatus: 'matched' }],
    },
  })
  await api(page, `/prescriptions/${h1Rx.id}/verify`, { method: 'POST', body: {} })

  // Cashier dispenses the H1 item against the verified prescription.
  const cashierPage = cashierSession.page
  await cashierPage.goto(`${base}/billing`)
  await cashierPage.getByLabel('Search products').fill('ColdCare')
  await cashierPage.getByRole('button', { name: 'Add Demo ColdCare' }).click()
  await cashierPage.getByLabel('Prescription (required for Rx items)').selectOption(h1Rx.id)
  await cashierPage.getByTestId('bill-total').filter({ hasText: '₹65.00' }).waitFor()
  await cashierPage.getByRole('button', { name: 'Confirm lots for Demo ColdCare' }).click()
  await cashierPage.getByRole('button', { name: /Post sale/ }).click()
  await cashierPage.getByTestId('sale-success').waitFor()
  const invoiceThree = invoiceFromText(await cashierPage.getByTestId('sale-success').innerText())
  await cashierPage.getByTestId('sale-success').getByRole('button', { name: 'Dismiss', exact: true }).click()

  // Pharmacist captures a new prescription through the real form.
  await page.goto(`${base}/prescriptions`)
  await page.getByRole('heading', { name: 'Prescription workspace', exact: true }).waitFor()
  await page.getByRole('button', { name: 'New prescription' }).click()
  await page.getByRole('heading', { name: 'Capture a prescription' }).waitFor()
  await page.getByLabel('Patient name').fill('Synthetic Capture Patient')
  await page.getByLabel('Patient age').fill('36')
  await page.getByLabel('Patient gender').selectOption('female')
  await page.getByLabel('Prescriber name').fill('Dr Synthetic Rao')
  await page.getByLabel('Prescriber registration no.').fill('MH-DEMO-1001')
  await page.getByLabel('Prescription date').fill('2026-12-22')
  await page.getByLabel('Prescription reference').fill(`RX-UI-DEMO-${stamp}`)
  const azithId = await productId(page, 'Demo Azith 250')
  await page.getByLabel('Product for line 1').selectOption(azithId)
  await page.getByLabel('Authorised qty (base) for line 1').fill('10')
  await page.getByLabel('Refills allowed for line 1').fill('1')
  await page.getByLabel('Prescribed text for line 1').fill('Azith 250 TDS')
  await shot(page, 'prescription-capture-1366', '.pos-capture-panel')
  await page.getByRole('button', { name: 'Capture prescription' }).click()
  const rxDetail = page.getByTestId('rx-detail')
  await rxDetail.waitFor()
  await rxDetail.getByTestId('rx-status').filter({ hasText: 'Captured' }).waitFor()
  await shot(page, 'prescription-captured-1366', '.pos-detail-head')
  await rxDetail.getByRole('button', { name: 'Verify selected lines' }).click()
  await rxDetail.getByTestId('rx-status').filter({ hasText: 'Verified' }).waitFor()
  await shot(page, 'prescription-verified-1366', '.pos-detail-head')

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }))
  await page.getByRole('button', { name: 'Refresh' }).click()
  await page.waitForTimeout(400)
  await shot(page, 'prescriptions-list-1366')

  // H1 register read for the business date with the synthetic H1 supply.
  await page.getByLabel('H1 from date').fill('2026-12-22')
  await page.getByLabel('H1 to date').fill('2026-12-22')
  await page.getByRole('button', { name: 'Load H1 register' }).click()
  await page.locator('.pos-h1-panel').getByText(h1Ref).waitFor()
  await shot(page, 'prescriptions-h1-1366', '.pos-h1-panel')

  // Counter status-only list, captured AFTER prescriptions exist in the DB: the H1 Rx
  // (fulfilled) and the Azith Rx (captured + verified above) populate the rows, so the
  // status-only projection (no patient/prescriber/reference/attachment) is demonstrable.
  await cashierPage.goto(`${base}/prescriptions`)
  await cashierPage.getByRole('heading', { name: 'Prescription workspace', exact: true }).waitFor()
  await cashierPage.getByText('Status-only view for counter staff').waitFor()
  await cashierPage.locator('.pos-rx-table tbody tr').nth(1).waitFor()
  const statusOnlyRows = await cashierPage.locator('.pos-rx-table tbody tr').count()
  const statusOnlyPiiLeaks = await cashierPage.getByText(/Synthetic Capture Patient|Dr Synthetic Rao|RX-UI-DEMO|RX-H1-DEMO/).count()
  console.log(`cashier status-only rows: ${statusOnlyRows}; patient/prescriber/reference PII strings on page (expect 0): ${statusOnlyPiiLeaks}`)
  await shot(cashierPage, 'prescriptions-status-only-1366')

  // Pharmacist disposition of the quarantined return lot on invoice one.
  await page.goto(`${base}/invoices?invoice=${invoiceOne}`)
  const phDetail = page.getByTestId('invoice-detail')
  await phDetail.waitFor()
  await phDetail.getByLabel('Disposition for batch DP500-A', { exact: true }).selectOption('disposed')
  await phDetail.getByLabel('Disposition reason for batch DP500-A', { exact: true }).fill('Synthetic demo: damaged strip destroyed')
  await shot(page, 'invoice-disposition-form-1366', '.pos-return-card')
  await phDetail.getByRole('button', { name: 'Record decision for batch DP500-A' }).click()
  await phDetail.getByTestId('returns-section').getByText('Disposed / destroyed').waitFor()
  await shot(page, 'invoice-disposition-recorded-1366', '.pos-return-card')

  // ── C. Owner: void the UPI invoice ────────────────────────────────────────
  ownerSession = await openSession('owner', 'Owner#2026')
  const ownerPage = ownerSession.page
  await ownerPage.goto(`${base}/invoices?invoice=${invoiceTwo}`)
  const ownerDetail = ownerPage.getByTestId('invoice-detail')
  await ownerDetail.waitFor()
  await ownerDetail.getByRole('button', { name: 'Void invoice' }).click()
  await ownerDetail.getByLabel('Void reason').fill('Synthetic demo: duplicate billing')
  await ownerDetail.getByRole('button', { name: 'Confirm void' }).click()
  await ownerPage.getByText(`Invoice ${invoiceTwo} voided`).waitFor()
  await shot(ownerPage, 'invoice-voided-1366', '.pos-detail-head')

  // ── D. Cashier: invoice list + empty state ────────────────────────────────
  await cashierPage.goto(`${base}/invoices`)
  await cashierPage.locator('.pos-invoice-table tbody tr').first().waitFor()
  await shot(cashierPage, 'invoices-list-1366')
  await cashierPage.getByLabel('Invoice number').fill('NO-SUCH-INVOICE')
  await cashierPage.getByRole('button', { name: 'Search invoices' }).click()
  await cashierPage.locator('.pos-list-panel').getByText('No invoices match these filters.').waitFor()
  await shot(cashierPage, 'invoices-empty-1366')
  await cashierPage.getByRole('button', { name: 'Clear' }).click()

  // ── E. 1024×768 checks ────────────────────────────────────────────────────
  const cashierSmall = await openSession('cashier', 'Cashier#2026', { width: 1024, height: 768 })
  await cashierSmall.page.goto(`${base}/billing`)
  await cashierSmall.page.getByLabel('Search products').fill('Para 500')
  await cashierSmall.page.getByRole('button', { name: 'Add Demo Para 500' }).click()
  await cashierSmall.page.getByTestId('bill-total').waitFor()
  await cashierSmall.page.getByRole('button', { name: 'Confirm lots for Demo Para 500' }).click()
  await page.waitForTimeout(300)
  const billingOverflow = await cashierSmall.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  console.log('billing 1024 no horizontal overflow:', billingOverflow)
  await shot(cashierSmall.page, 'billing-1024')

  const pharmacistSmall = await openSession('pharmacist', 'Pharmacist#2026', { width: 1024, height: 768 })
  await pharmacistSmall.page.goto(`${base}/invoices?invoice=${invoiceOne}`)
  await pharmacistSmall.page.getByTestId('invoice-detail').waitFor()
  const invoiceOverflow = await pharmacistSmall.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  console.log('invoice detail 1024 no horizontal overflow:', invoiceOverflow)
  await shot(pharmacistSmall.page, 'invoice-detail-1024', '.pos-detail-head')
  await pharmacistSmall.page.goto(`${base}/prescriptions`)
  await pharmacistSmall.page.getByRole('heading', { name: 'Prescription workspace', exact: true }).waitFor()
  await pharmacistSmall.page.locator('.pos-rx-table tbody tr').first().waitFor()
  const rxOverflow = await pharmacistSmall.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  console.log('prescriptions 1024 no horizontal overflow:', rxOverflow)
  await shot(pharmacistSmall.page, 'prescriptions-1024')

  // ── F. Permission state: stock clerk cannot open the prescription workspace ─
  const stockSession = await openSession('stockclerk', 'Stock#2026')
  await stockSession.page.goto(`${base}/prescriptions`)
  await stockSession.page.getByRole('heading', { name: 'This area is not available for your role' }).waitFor()
  await shot(stockSession.page, 'permission-prescriptions-stockclerk-1366')

  // ── G. NO_OPEN_SHIFT guidance in billing (close shift, capture, restore) ───
  try {
    const current = await api(ownerPage, '/shifts/current')
    if (current.shift) {
      shiftClosedId = current.shift.id
      await api(ownerPage, `/shifts/${shiftClosedId}/close`, {
        method: 'POST',
        body: { countedCashPaise: current.expectedCashPaise ?? 0, idempotencyKey: `screens-close-${stamp}`, notes: 'Synthetic demo: close shift for NO_OPEN_SHIFT screenshot' },
      })
      await ownerPage.goto(`${base}/billing`)
      await ownerPage.getByLabel('Search products').fill('Para 650')
      await ownerPage.getByRole('button', { name: 'Add Demo Para 650' }).click()
      await ownerPage.getByTestId('bill-total').filter({ hasText: '₹36.00' }).waitFor()
      await ownerPage.getByRole('button', { name: 'Confirm lots for Demo Para 650' }).click()
      await ownerPage.getByRole('button', { name: /Post sale/ }).click()
      await ownerPage.getByText('Cash shift required', { exact: true }).waitFor()
      await shot(ownerPage, 'billing-no-shift-1366', '.pos-billing-side .alert-warning')
    } else {
      console.log('No open shift found before the NO_OPEN_SHIFT capture; skipping that screenshot.')
    }
  } finally {
    if (shiftClosedId) {
      const after = await api(ownerPage, '/shifts/current')
      if (!after.shift) {
        await api(ownerPage, '/shifts/open', {
          method: 'POST',
          body: { openingCashPaise: 200000, notes: 'Synthetic demo: restore open shift after screenshots', idempotencyKey: `screens-open-${stamp}` },
        })
      }
    }
  }

  console.log(`\nCaptured ${shots.length} screens into ${outDir}`)
  console.log('Invoices used:', invoiceOne, invoiceTwo, invoiceThree)
} finally {
  for (const context of contexts) {
    try {
      await context.close()
    } catch {
      /* best effort */
    }
  }
  await browser.close()
}
