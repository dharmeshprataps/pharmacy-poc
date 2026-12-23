#!/usr/bin/env node
// Real screenshot captures for MD-06 (#9) composition reference lookup + prescriber-authorized Rx substitution.
//
// Usage:
//   PHARMACY_PORT=4555 PHARMACY_DATA_DIR=.e2e-data/md06-capture PHARMACY_SEED_DEMO=1 \
//     PHARMACY_RESET_DATA=1 NODE_ENV=test node dist/server.mjs
//   node scripts/capture-ui-md06-composition.mjs --base-url http://127.0.0.1:4555 \
//     --out docs/agent-ops/screens/pr-<N>
//
// Synthetic fixtures only: tests/fixtures/md06-composition/{products,lots}.csv imported through
// the real ON-02 opening-import flow; synthetic patient/prescriber; local SQLite; no network.
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4555').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
const fixtureDir = resolve(process.cwd(), 'tests', 'fixtures', 'md06-composition')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-md06-composition.mjs --base-url ${base} --out ${outDir}`
const syntheticNote = 'Synthetic MD-06 fixtures + synthetic patient/prescriber only (E2E MD06 Para … invented products; no real medicine data), local SQLite, no remote assets/network. '
const screens = []
const errors = []
const log = (message) => console.log(message)

async function signIn(page, username, password) {
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
  await page.waitForTimeout(250)
}

async function logout(page) {
  await apiCall(page, '/auth/logout', 'POST', {})
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
}

async function apiCall(page, path, method = 'GET', body) {
  return page.evaluate(
    async ({ path: target, method: verb, body: payload }) => {
      const session = await fetch('/api/auth/session').then((response) => response.json())
      const headers = { Accept: 'application/json' }
      if (payload !== undefined) headers['Content-Type'] = 'application/json'
      if (verb !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
      const response = await fetch(`/api${target}`, { method: verb, headers, body: payload === undefined ? undefined : JSON.stringify(payload) })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null }
    },
    { path, method, body },
  )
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

async function setViewport(page, width, height) {
  await page.setViewportSize({ width, height })
  await page.waitForTimeout(300)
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

async function fill(page, label, value) {
  await page.getByLabel(label).fill(value)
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
  // ── Owner: import the synthetic fixture catalogue and capture the prescription ─────────────────
  await signIn(page, 'owner', 'Owner#2026')
  const staged = await apiCall(page, '/imports', 'POST', {
    files: [
      { dataset: 'products', filename: 'md06-products.csv', contentBase64: Buffer.from(readFileSync(join(fixtureDir, 'products.csv'))).toString('base64') },
      { dataset: 'opening_lots', filename: 'md06-lots.csv', contentBase64: Buffer.from(readFileSync(join(fixtureDir, 'lots.csv'))).toString('base64') },
    ],
    sourceLabel: 'MD-06 synthetic capture fixture',
    notes: 'Synthetic composition reference / Rx substitution capture fixture',
  })
  if (staged.status !== 200) throw new Error(`import staging failed ${staged.status}: ${JSON.stringify(staged.body)}`)
  const approved = await apiCall(page, `/imports/${staged.body.batch.id}/approve`, 'POST', { idempotencyKey: 'md06-capture-import-1' })
  if (approved.status !== 200) throw new Error(`import approval failed ${approved.status}: ${JSON.stringify(approved.body)}`)
  const productList = await apiCall(page, '/products?q=E2E%20MD06&limit=100')
  if (productList.status !== 200) throw new Error(`product lookup failed ${productList.status}`)
  const bySku = new Map(productList.body.items.map((item) => [item.skuCode, item]))
  const source = bySku.get('E2E-MD06-PARA-500')
  const exact = bySku.get('E2E-MD06-PARA-500-ALT')
  const stronger = bySku.get('E2E-MD06-PARA-650')
  const extended = bySku.get('E2E-MD06-PARA-500-XR')
  const unverified = bySku.get('E2E-MD06-PARA-500-UNV')
  for (const [name, value] of Object.entries({ source, exact, stronger, extended, unverified })) if (!value) throw new Error(`fixture product missing: ${name}`)
  const captured = await apiCall(page, '/prescriptions', 'POST', {
    patient: { name: 'MD06 Capture Synthetic Patient', age: 39, gender: 'F', phone: '9000000911', address: '11 Synthetic Street' },
    prescriber: { name: 'Dr MD06 Capture Synthetic', regNo: 'REG-MD06-CAP', address: '12 Synthetic Clinic Road' },
    rxDate: '2026-12-20',
    reference: 'RX-MD06-CAP-001',
    notes: 'Synthetic MD-06 screenshot journey',
    lines: [{ productId: source.id, authorizedQtyBase: 10, prescribedText: 'Synthetic prescribed item' }],
  })
  if (captured.status !== 200) throw new Error(`prescription capture failed ${captured.status}: ${JSON.stringify(captured.body)}`)
  const rxId = captured.body.id
  const lineId = captured.body.lines[0].id
  await logout(page)

  // ── Pharmacist: verify Rx, compare references, run substitution workflow and capture states ──
  await signIn(page, 'pharmacist', 'Pharmacist#2026')
  const rxVerify = await apiCall(page, `/prescriptions/${rxId}/verify`, 'POST', {})
  if (rxVerify.status !== 200) throw new Error(`Rx verify failed ${rxVerify.status}: ${JSON.stringify(rxVerify.body)}`)

  await page.goto(`${base}/composition-reference?productId=${source.id}&prescriptionId=${rxId}&lineId=${lineId}`)
  await page.getByTestId('composition-result').waitFor()
  await page.getByTestId(`composition-match-${exact.id}`).waitFor()
  await scrollTo(page, '[data-testid="composition-result"]', 76)
  await shot(page, {
    id: 'md06-reference-exact-1366',
    title: 'MD-06 composition reference — exact same-composition match with match reasons, alternative stock/price comparison and explicit substitution request (Rx context selected)',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'Deep-linked from prescription RX-MD06-CAP-001 (line for E2E MD06 Para 500): source product composition 500 mg Tablet/Oral/Immediate, exact alternative E2E MD06 Para 500 Alt with all six match reasons (active ingredients + per-ingredient strengths, overall strength, route, dosage form, release, base unit), availability 50 base units vs source 100, MRP ₹85.00 vs ₹80.00, and “Substitution permitted”. Nothing is auto-swapped — the pharmacist must choose “Request substitution”.',
  })

  await page.getByTestId(`composition-match-${unverified.id}`).scrollIntoViewIfNeeded()
  await page.waitForTimeout(200)
  await scrollTo(page, '[data-testid="composition-near-list"]', 76)
  await shot(page, {
    id: 'md06-reference-near-1366',
    title: 'MD-06 composition reference — near misses are reference-only: different strength, release formulation or form with explicit mismatch reasons; unverified exact match stays non-substitutable',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'The same lookup lists near misses separately from exact matches: E2E MD06 Para 650 (STRENGTH_MISMATCH), E2E MD06 Para 500 XR (RELEASE_TYPE_MISMATCH), and E2E MD06 Para 500 Capsule (DOSAGE_FORM_MISMATCH), each with source → candidate values, stock and price. Near matches are never eligible for substitution. The exact-but-unverified alternative above is shown as “Reference only” with CLASSIFICATION_UNVERIFIED.',
  })

  await setViewport(page, 1024, 768)
  await scrollTo(page, '[data-testid="composition-exact-list"]', 76)
  await shot(page, {
    id: 'md06-reference-exact-1024',
    title: 'MD-06 composition reference — 1024 px responsive layout of exact match (+ Rx context), availability/price comparison and near-miss section',
    route: '/composition-reference',
    notes: syntheticNote + 'Same real page at 1024×768: no horizontal overflow; match cards stack and availability/price remains visible.',
  })
  await setViewport(page, 1366, 768)

  // Different release formulation → no exact match (acceptance 1).
  await page.getByTestId('composition-search-input').fill('E2E MD06 Para 500 XR')
  await page.getByTestId('composition-search-submit').click()
  await page.getByTestId(`composition-group-${extended.id}`).waitFor()
  await page.getByTestId(`composition-group-${extended.id}`).click()
  await page.getByTestId('composition-no-exact').waitFor()
  await page.getByTestId(`near-match-${exact.id}`).waitFor()
  await scrollTo(page, '[data-testid="composition-exact-list"]', 76)
  await shot(page, {
    id: 'md06-reference-no-exact-release-1366',
    title: 'MD-06 reference search — different release formulation (Extended Release source) returns NO exact match; 500 mg Immediate products appear only as near misses with RELEASE_TYPE_MISMATCH',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'Acceptance 1 (release): searching the Extended Release product shows “No exact composition reference match” and 0 exact; E2E MD06 Para 500 Alt (same ingredient/strength/route/form but Immediate release) appears only in the near-miss table with RELEASE_TYPE_MISMATCH and source → candidate values. No “Request substitution” action is offered.',
  })

  // Different strength → no exact match (acceptance 1).
  await page.getByTestId('composition-search-input').fill('E2E MD06 Para 650')
  await page.getByTestId('composition-search-submit').click()
  await page.getByTestId(`composition-group-${stronger.id}`).waitFor()
  await page.getByTestId(`composition-group-${stronger.id}`).click()
  await page.getByTestId('composition-no-exact').waitFor()
  await page.getByTestId(`near-match-${source.id}`).waitFor()
  await scrollTo(page, '[data-testid="composition-exact-list"]', 76)
  await shot(page, {
    id: 'md06-reference-no-exact-strength-1366',
    title: 'MD-06 reference search — different strength (650 mg source) returns NO exact match; 500 mg products appear only as near misses with STRENGTH_MISMATCH',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'Acceptance 1 (strength): searching the 650 mg product shows “No exact composition reference match” and 0 exact; E2E MD06 Para 500 and its exact alt appear only in the near-miss table with STRENGTH_MISMATCH (500 mg → 650 mg). A near match is never eligible for substitution.',
  })

  // Back to the Rx context; request substitution → capture requested + approval form.
  await page.goto(`${base}/composition-reference?productId=${source.id}&prescriptionId=${rxId}&lineId=${lineId}`)
  await page.getByTestId(`composition-match-${exact.id}`).waitFor()
  await page.getByTestId('composition-request-reason').fill('Synthetic source brand unavailable; same-composition alternative proposed (capture)')
  await page.getByTestId(`request-substitution-${exact.id}`).click()
  const card = page.locator('[data-testid^="substitution-card-"]').first()
  await card.waitFor()
  await card.getByTestId('substitution-status').waitFor()
  await scrollTo(page, '[data-testid^="substitution-card-"]', 76)
  await shot(page, {
    id: 'md06-substitution-requested-1366',
    title: 'MD-06 Rx substitution — explicit pharmacist request created: original prescribed product + chosen replacement snapshots, match reasons, pending prescriber approval (not dispenseable)',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'The pharmacist explicitly requested a substitution for the selected matched prescription line: original product (kept on the Rx) and chosen replacement, the six composition match reasons (including normalised base unit), requester/time/reason, and the three-step workflow. No prescriber approval or pharmacist verification exists yet, so the sale gate blocks this replacement.',
  })

  await page.getByLabel('Approval method').selectOption('phone')
  await fill(page, 'Approval reference (required)', 'CALL-MD06-CAP-001')
  await fill(page, 'Approved at (local date & time)', '2026-12-22T08:30')
  await fill(page, 'Notes (optional)', 'Prescriber confirmed the same-composition alternative by phone (synthetic).')
  await scrollTo(page, '[data-testid="approval-submit"]', 330)
  await shot(page, {
    id: 'md06-substitution-approval-form-1366',
    title: 'MD-06 Rx substitution — documented prescriber approval capture: method, reference, approved time and notes required before pharmacist verification',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'Approval form filled with synthetic documented evidence (phone, call reference CALL-MD06-CAP-001, approved 2026-12-22 08:30, notes). The action is explicitly “Record prescriber approval”; it does not verify the substitution — the next step is a separate pharmacist verification.',
  })

  await page.getByTestId('approval-submit').click()
  await page.getByTestId('substitution-status').filter({ hasText: 'Prescriber approved' }).waitFor()
  await page.getByTestId('verify-submit').waitFor()
  await scrollTo(page, '[data-testid="verify-submit"]', 300)
  await shot(page, {
    id: 'md06-substitution-prescriber-approved-1366',
    title: 'MD-06 Rx substitution — prescriber approval documented; separate pharmacist verification still required before any replacement can be dispensed',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'After recording prescriber approval, the card shows the documented evidence (phone call, reference, approved time, notes, recorded by Demo Pharmacist) and status “Prescriber approved”. The sale gate still blocks the replacement; a separate pharmacist must use “Verify & authorize substitution” with an optional verification note.',
  })

  await fill(page, 'Verification note (optional)', 'Composition reference and replacement product matched; verified against the prescription (capture synthetic).')
  await page.getByTestId('verify-submit').click()
  await page.getByTestId('substitution-status').filter({ hasText: 'Verified' }).waitFor()
  await page.locator('[data-testid="substitution-status"]').filter({ hasText: 'Verified' }).waitFor()
  await scrollTo(page, '[data-testid^="substitution-card-"]', 76)
  await shot(page, {
    id: 'md06-substitution-verified-1366',
    title: 'MD-06 Rx substitution — pharmacist-verified (prescriber approval + separate verification): replacement now dispenseable with original + chosen references retained on Rx and invoice',
    route: '/composition-reference',
    notes:
      syntheticNote +
      'After separate pharmacist verification (rx.verify): status Verified, the approval evidence and verification note/name/time are visible, and the dispense step explains that counter billing may now bill the chosen replacement against this prescription while the original Rx line stays and invoice/Rx references are retained. No dispense has happened yet; the original request and chosen product are immutable snapshots.',
  })
  const subId = (await card.getAttribute('data-testid')).replace('substitution-card-', '')
  await logout(page)

  // ── Cashier: posted sale now succeeds; invoice retains the substitution reference ─────────────
  await signIn(page, 'cashier', 'Cashier#2026')
  const quote = await apiCall(page, '/sales/quote', 'POST', { prescriptionId: rxId, items: [{ productId: exact.id, unitCode: 'tablet', qtyUnits: 1 }] })
  if (quote.status !== 200) throw new Error(`quote failed ${quote.status}: ${JSON.stringify(quote.body)}`)
  const sold = await apiCall(page, '/sales', 'POST', {
    idempotencyKey: 'md06-capture-sale-1',
    prescriptionId: rxId,
    items: [{ productId: exact.id, unitCode: 'tablet', qtyUnits: 1 }],
    tenders: [{ mode: 'cash', amountPaise: quote.body.totals.totalPaise }],
  })
  if (sold.status !== 200) throw new Error(`sale failed ${sold.status}: ${JSON.stringify(sold.body)}`)
  const invoiceNo = sold.body.sale.invoice_no
  const saleLineId = sold.body.lines[0].id
  await page.goto(`${base}/invoices?invoice=${encodeURIComponent(invoiceNo)}`)
  await page.getByTestId('invoice-detail').waitFor()
  await page.getByTestId(`invoice-substitution-${saleLineId}`).waitFor()
  await scrollTo(page, `[data-testid="invoice-substitution-${saleLineId}"]`, 260)
  await shot(page, {
    id: 'md06-invoice-substitution-reference-1366',
    title: 'MD-06 invoice — dispensed replacement retains the Rx substitution reference (original product, prescriber approval document, pharmacist verification) alongside the prescription reference',
    route: `/invoices?invoice=${invoiceNo}`,
    notes:
      syntheticNote +
      `Invoice ${invoiceNo} (cashier-readable) for 1 base unit of the chosen replacement. The line keeps its substitution_id and shows “Rx substitution”: originally E2E MD06 Para 500, prescriber approval phone call / CALL-MD06-CAP-001, pharmacist verification timestamp/name, substitution reference, plus the invoice’s original prescription reference RX-MD06-CAP-001. No patient/prescriber PII is added to the invoice substitution block.`,
  })
  await logout(page)

  // ── Pharmacist: prescription detail retains the full substitution evidence + invoice reference ─
  await signIn(page, 'pharmacist', 'Pharmacist#2026')
  await page.goto(`${base}/prescriptions`)
  await page.locator('input[name="rxQ"]').fill('RX-MD06-CAP-001')
  await page.getByRole('button', { name: /^Search$/ }).click()
  await page.getByRole('button', { name: 'Open prescription RX-MD06-CAP-001' }).waitFor()
  await page.getByRole('button', { name: 'Open prescription RX-MD06-CAP-001' }).click()
  await page.getByTestId('rx-detail').waitFor()
  await page.locator('[data-testid^="rx-substitution-"]').first().waitFor()
  await scrollTo(page, '[data-testid="rx-substitutions"]', 76)
  await shot(page, {
    id: 'md06-prescription-substitution-evidence-1366',
    title: 'MD-06 prescription detail — original prescribed product retained (line + remaining qty) with substitution evidence: original request, chosen product, prescriber approval, pharmacist verification, dispense invoice reference and link back to composition reference',
    route: '/prescriptions',
    notes:
      syntheticNote +
      `Prescription RX-MD06-CAP-001 after dispensing 1 of 10 base units: status Partially fulfilled, original line for E2E MD06 Para 500 with 9 remaining, and the MD-06 composition substitutions section showing the requested original → chosen replacement, reason, documented prescriber approval (phone / CALL-MD06-CAP-001 / approved time / notes), pharmacist verification, retained invoice ${invoiceNo}, and an action to reopen the substitution. The line also keeps a “Composition reference & substitution” link.`,
  })
  await scrollTo(page, '[data-testid="rx-substitutions"] .comp-sub-card', 76)
  await shot(page, {
    id: 'md06-prescription-substitution-card-1366',
    title: 'MD-06 prescription detail — substitution evidence card: original prescribed product, chosen replacement, documented prescriber approval, pharmacist verification, retained invoice reference and reopen action',
    route: '/prescriptions',
    notes:
      syntheticNote +
      `The full substitution evidence card on RX-MD06-CAP-001: original request (E2E MD06 Para 500 retained on the Rx line), chosen replacement (E2E MD06 Para 500 Alt), documented prescriber approval (phone call / CALL-MD06-CAP-001 / 22 Dec 2026 08:30 / notes / recorded-by), pharmacist verification (name/time/note), retained dispense invoice ${invoiceNo} (1 base), and the action to reopen the substitution in the composition reference workspace.`,
  })
  await setViewport(page, 1024, 768)
  await scrollTo(page, '[data-testid="rx-substitutions"]', 76)
  await shot(page, {
    id: 'md06-prescription-substitution-evidence-1024',
    title: 'MD-06 prescription detail — 1024 px responsive view of retained substitution evidence and invoice reference',
    route: '/prescriptions',
    notes: syntheticNote + 'Same real prescription detail at 1024×768: no horizontal overflow; evidence cards stack and remain readable.',
  })
  await setViewport(page, 1366, 768)
  await logout(page)

  // ── Cashier: restricted composition workspace (pharmacist-only) ─────────────────────────────
  await signIn(page, 'cashier', 'Cashier#2026')
  await page.goto(`${base}/composition-reference`)
  await page.getByRole('heading', { name: 'This area is not available for your role' }).waitFor()
  await shot(page, {
    id: 'md06-cashier-restricted-1366',
    title: 'MD-06 RBAC — cashier has no rx.verify: Composition lookup nav entry hidden and direct /composition-reference URL is refused',
    route: '/composition-reference',
    notes: syntheticNote + 'Cashier session (sale.create only) opening the composition reference route sees the permission-required state; the composition lookup nav link is absent. The API independently returns 403 for rx.verify-only lookup/substitution routes.',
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
