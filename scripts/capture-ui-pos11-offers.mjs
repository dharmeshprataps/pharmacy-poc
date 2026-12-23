#!/usr/bin/env node
// Capture real screenshots for POS-11 offers, non-drug promotions and institutional
// quotations (task-123, PR <N>).
//
// Usage:
//   node scripts/capture-ui-pos11-offers.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// Requires a freshly seeded demo server built from the capture head:
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.e2e-data/capture-pos11 \
//     PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//
// The script refuses to run against a store that already has offers, quotations or
// sales, so every state is produced by this run from the synthetic demo seed. It
// drives the real UI (owner creates an offer; cashier applies it in counter billing;
// cashier creates, accepts and converts an institutional quotation) and uses the
// public local APIs only for the two extra rule states (expired / promotion) and the
// expired-quotation state. No data is fabricated and no screenshot is approved here.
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
const evidence = `node scripts/capture-ui-pos11-offers.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server, built at the capture head)`
const screens = []
const unexpectedErrors = []

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => unexpectedErrors.push(`PAGEERROR ${error.message}`))
page.on('console', (message) => {
  if (message.type() === 'error') unexpectedErrors.push(`CONSOLE ${message.text()}`)
})

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(350)
  const image = `${id}.png`
  await page.screenshot({ path: join(outDir, image), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', image)
}

async function scrollToSelector(selector, offset = -80) {
  await page.evaluate(
    ([sel, off]) => {
      const el = document.querySelector(sel)
      if (el) window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY + off), behavior: 'instant' })
    },
    [selector, offset],
  )
  await page.waitForTimeout(250)
}

async function assertNoOverflow(label, selector) {
  const result = await page.evaluate((sel) => {
    const vw = window.innerWidth
    const els = sel ? [...document.querySelectorAll(sel)] : []
    return { vw, scrollWidth: document.documentElement.scrollWidth, right: els.map((el) => Math.round(el.getBoundingClientRect().right)) }
  }, selector ?? null)
  if (result.scrollWidth > result.vw + 1) throw new Error(`${label}: horizontal overflow ${result.scrollWidth} > ${result.vw}`)
  if (result.right.some((r) => r > result.vw + 1)) throw new Error(`${label}: element clipped at ${result.vw}px: ${JSON.stringify(result.right)}`)
  console.log(`layout ok: ${label} (${result.vw}px, no horizontal overflow)`)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
}

async function signOut() {
  await page.locator('.user-chip').click()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
}

async function apiCall(path, init = {}) {
  return page.evaluate(
    async ({ target, options }) => {
      const session = await fetch('/api/auth/session').then((response) => response.json())
      const headers = { Accept: 'application/json' }
      if (options.body !== undefined) headers['Content-Type'] = 'application/json'
      if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
      const response = await fetch(`/api${target}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) })
      const text = await response.text()
      if (!response.ok) throw new Error(`API ${options.method ?? 'GET'} ${target} failed (${response.status}): ${text}`)
      return text ? JSON.parse(text) : null
    },
    { target: path, options: init },
  )
}

try {
  await signIn('owner', 'Owner#2026')
  const offers0 = await apiCall('/offers?limit=1')
  const sales0 = await apiCall('/sales?limit=1')
  const quotes0 = await apiCall('/quotations?limit=1')
  if (offers0.total > 0 || sales0.total > 0 || quotes0.total > 0) {
    throw new Error(`Refusing to capture: the store already has ${offers0.total} offer(s), ${sales0.total} sale(s), ${quotes0.total} quotation(s). Start a fresh seeded server.`)
  }

  /* ── 1. Offers: empty state → owner-created rule → list with states ─────── */
  await page.goto(`${base}/offers`)
  await page.getByRole('heading', { name: 'Offers & quotations', exact: true }).waitFor()
  await page.getByText('No offers or promotions yet.').waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'offers-empty-1366',
    'Offers & quotations — honest empty state before any pricing rule exists',
    '/offers',
    '1366x768',
    'Owner on a fresh seeded store: the POS-11 Offers & quotations screen opens on the Discounts & offers tab with an honest empty state, the “New offer” action and an explanation that offers are owner-authorized effective-dated rules (no seeded offers). The Institutional quotations tab is alongside.',
  )

  await page.getByRole('button', { name: 'New offer' }).click()
  await page.getByRole('heading', { name: 'Create a discount or non-drug promotion' }).waitFor()
  await page.locator('input[name="offerCode"]').fill('E2E-INST15')
  await page.locator('input[name="offerName"]').fill('E2E Institution 15%')
  await page.locator('input[name="offerDescription"]').fill('Approved synthetic institutional discount on Wellness lines')
  await page.locator('input[name="offerCustomerCategory"]').fill('institution')
  await page.locator('input[name="offerProductCategory"]').fill('Wellness')
  await page.locator('input[name="offerDiscountValue"]').fill('15')
  await page.locator('input[name="offerPriority"]').fill('5')
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'offers-create-form-1366',
    'Offers — owner creating an effective-dated 15% institution/Wellness rule (priority 5, stackable, valid 22 Dec–21 Jan)',
    '/offers',
    '1366x768',
    'Owner-only offer form (offer.manage): code E2E-INST15, customer category “institution”, product category “Wellness”, 15% off the line gross, priority 5, stackable, valid from the store business date 2026-12-22 to 2027-01-21. The helper copy explains deterministic overlap handling (exclusive vs stackable, priority, per-line caps), that non-drug promotions only apply to OTC non-prescription lines, and that authorized offers need no cashier override. The form also supports flat per-unit discounts, caps, customer type/specific customer/product/unit/minimum quantity selectors.',
  )
  await page.getByRole('button', { name: 'Create offer' }).click()
  await page.getByText(/Offer E2E-INST15 created\./).waitFor({ timeout: 15000 })
  await page.getByRole('table', { name: 'Discount and offer rules' }).getByRole('row', { name: /E2E Institution 15%/ }).waitFor()

  // Two more rule states via the public local API: an expired customer discount and a
  // non-drug promotion for retail customers (so the institution billing capture shows one offer).
  const expired = await apiCall('/offers', {
    method: 'POST',
    body: { code: 'EXPIRED10', name: 'Expired Wellness 10%', kind: 'customer_discount', productCategory: 'Wellness', discountBp: 1000, priority: 1, validFrom: '2026-11-01', validTo: '2026-11-30' },
  })
  const promo = await apiCall('/offers', {
    method: 'POST',
    body: { code: 'WELLNESS5', name: 'Retail Wellness 5% (non-drug)', kind: 'non_drug_promotion', customerCategory: 'retail', productCategory: 'Wellness', discountBp: 500, priority: 2, stackable: true, validFrom: '2026-12-01', validTo: '2026-12-31' },
  })
  if (!expired?.id || !promo?.id) throw new Error('API offer creation failed')

  await page.goto(`${base}/offers`)
  await page.getByRole('table', { name: 'Discount and offer rules' }).getByRole('row', { name: /E2E Institution 15%/ }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'offers-list-1366',
    'Offers — list of active, expired and non-drug promotion rules with eligibility/discount “why”, validity, priority and state',
    '/offers',
    '1366x768',
    'Offers list: E2E-INST15 Active (customer category institution · product category Wellness · 15% off · priority 5 · stackable · valid 22 Dec 2026–21 Jan 2027), WELLNESS5 Active (non-drug promotion for retail customers on Wellness lines, 5%), EXPIRED10 Expired (valid Nov 2026 — state computed against business date 2026-12-22; never applied). Each row explains eligibility and discount; owner sees Edit/Archive only for active rules. Archived offers are never deleted and never apply.',
  )
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await assertNoOverflow('offers list 1024', 'table.data-table')
  await shot(
    'offers-list-1024',
    'Offers — list at 1024×768 (rules, states and actions fully visible; no horizontal overflow)',
    '/offers',
    '1024x768',
    'The offers list at 1024×768: the eligibility/“why” column wraps, states and Edit/Archive remain usable, and the page/table have no horizontal overflow (asserted by the capture script).',
  )
  await page.setViewportSize({ width: 1366, height: 768 })

  /* ── 2. Counter billing: eligible offer applied to the eligible row, with why ── */
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  const clinic = await apiCall('/customers?q=Demo%20Clinic')
  const clinicId = clinic.items.find((c) => c.name === 'Demo Clinic (Synthetic)')?.id
  if (!clinicId) throw new Error('Demo Clinic customer missing')
  await page.goto(`${base}/billing`)
  await page.getByLabel('Search products').fill('Vitamin C')
  await page.getByTestId('product-result').filter({ hasText: 'Demo Vitamin C' }).first().waitFor()
  await page.getByRole('button', { name: 'Add Demo Vitamin C' }).click()
  await page.getByTestId('cart-line').filter({ hasText: 'Demo Vitamin C' }).waitFor()
  await page.getByLabel('Customer (optional)').selectOption(clinicId)
  const offersPanel = page.getByRole('region', { name: 'Eligible offers' })
  await offersPanel.waitFor({ timeout: 15000 })
  await page.getByTestId('bill-total').filter({ hasText: '₹35.70' }).waitFor()
  await scrollToSelector('.pos-offers', -260)
  await shot(
    'billing-offer-applied-1366',
    'Counter billing — eligible Institution/Wellness 15% offer applied to the eligible row with “why”, amount and discounted total',
    '/billing',
    '1366x768',
    'Cashier billing for Demo Clinic (Synthetic), category institution, with 1 pack Demo Vitamin C (₹42.00 gross). The POS-11 “Offers & discounts” panel lists the eligible E2E-INST15 rule (ticked, −₹6.30) with why: “customer category ‘institution’ · product category ‘Wellness’ · 15% off eligible lines · stackable · priority 5 · valid 22 Dec–21 Jan”. Bill total is ₹35.70 = ₹42.00 − 15% (₹6.30); no override warning is shown because the rule is owner-authorized. The inactive EXPIRED10 and the retail-only WELLNESS5 promotion do not apply. The cashier can untick or use “Use best offers”; the server remains authoritative.',
  )
  await page.setViewportSize({ width: 1024, height: 768 })
  await scrollToSelector('.pos-offers', -220)
  await assertNoOverflow('billing offers panel 1024', '.pos-offers')
  await shot(
    'billing-offer-applied-1024',
    'Counter billing — eligible offer panel at 1024×768 (why, amount and total visible; no horizontal overflow)',
    '/billing',
    '1024x768',
    'The same applied-offer billing state at 1024×768: the offers panel, its why/amount and the ₹35.70 bill total remain fully inside the viewport (no horizontal overflow, asserted by the capture script).',
  )
  await page.setViewportSize({ width: 1366, height: 768 })

  /* ── 3. Institutional quotation: create → accept → convert ─────────────── */
  await page.goto(`${base}/offers`)
  await page.getByRole('tab', { name: /Institutional quotations/ }).click()
  await page.getByText('No institutional quotations yet.').waitFor()
  await page.getByRole('button', { name: 'New quotation' }).click()
  await page.getByRole('heading', { name: 'Create an institutional quotation' }).waitFor()
  await page.locator('select[name="quoteCustomer"]').selectOption(clinicId)
  await page.locator('input[name="quoteValidUntil"]').fill('2026-12-31')
  const productSelect = page.locator('select[name^="quoteProduct-"]').first()
  await productSelect.locator('option', { hasText: 'Demo Vitamin C' }).waitFor({ state: 'attached' })
  await productSelect.selectOption({ label: 'Demo Vitamin C — DEMO-VITC-500' })
  await page.waitForFunction(() => document.querySelector('select[name^="quoteUnit-"]')?.value === 'pack')
  await page.locator('input[name^="quoteQty-"]').first().fill('2')
  await page.locator('input[name^="quotePrice-"]').first().fill('40.00')
  await page.locator('textarea[name="quoteNotes"]').fill('Synthetic institutional negotiation for Demo Clinic — 2 packs at ₹40 each')
  await page.locator('textarea[name="quoteTerms"]').fill('Valid 10 days; subject to stock availability and price revalidation at billing')
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'quotation-create-form-1366',
    'Institutional quotation — cashier creating a negotiated quote (Demo Clinic, 2 packs Vitamin C at negotiated ₹40/pack, 22–31 Dec 2026)',
    '/offers',
    '1366x768',
    'Cashier (quotation.manage) creating an institutional quotation for Demo Clinic (Synthetic) — business, category institution. One line: Demo Vitamin C, 2 packs, negotiated unit price ₹40.00 (below MRP ₹42.00), no line discount, notes and terms, valid 22–31 Dec 2026 (from the store business date). The helper explains the shared price engine and that conversion revalidates current lot MRP/price, tax, stock and the Rx gate; offers are not auto-applied to a quotation.',
  )
  await page.getByRole('button', { name: 'Create quotation' }).click()
  await page.getByText(/Quotation QT-0001 created for Demo Clinic \(Synthetic\) — ₹80\.00/).waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: /QT-0001 · Demo Clinic \(Synthetic\)/ }).waitFor()
  await scrollToSelector('#quotation-detail', -70)
  await shot(
    'quotation-open-detail-1366',
    'Institutional quotation QT-0001 — open, frozen ₹80.00 total, negotiated unit price and validity; accept/cancel available (convert only after acceptance)',
    '/offers',
    '1366x768',
    'Open quotation QT-0001 for Demo Clinic: line table shows Demo Vitamin C 2 packs at negotiated ₹40.00 (MRP ₹42.00) → gross ₹80.00, GST 12% inclusive, line total ₹80.00; quoted total ₹80.00; validity 22–31 Dec 2026. Lifecycle: Open; the cashier can record customer acceptance (with a note) or cancel. “Convert to invoice” is not offered until the customer has accepted.',
  )
  await page.getByRole('region', { name: 'Quotation detail' }).getByLabel('Acceptance note').fill('Synthetic clinic accepted by phone — 22 Dec 2026')
  await page.getByRole('region', { name: 'Quotation detail' }).getByRole('button', { name: 'Mark accepted' }).click()
  await page.getByRole('heading', { name: /QT-0001 · Demo Clinic \(Synthetic\)/ }).filter({ hasText: 'Accepted' }).waitFor({ timeout: 15000 })
  await scrollToSelector('#quotation-detail', -70)
  await shot(
    'quotation-accepted-detail-1366',
    'Institutional quotation QT-0001 — accepted (note/timestamp), locked, ready to convert with tender and Rx fields; revalidation explained',
    '/offers',
    '1366x768',
    'Quotation QT-0001 after the cashier recorded acceptance (“Synthetic clinic accepted by phone — 22 Dec 2026”): state Accepted with timestamp; the conversion panel defaults the cash tender to the quoted ₹80.00, offers cash/UPI/card, an optional payment reference and an optional prescription ID, and explains that posting revalidates lot MRP/FEFO pricing, tax/rounding, stock and the Rx gate. A wrong tender would be refused by the client and the server (TENDER_MISMATCH); any revalidation failure leaves the quotation accepted.',
  )
  await page.getByRole('region', { name: 'Quotation detail' }).getByRole('button', { name: 'Convert to invoice' }).click()
  await page.getByText(/Invoice DEMO0001 posted for ₹80\.00 from quotation QT-0001\./).waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: /QT-0001 · Demo Clinic \(Synthetic\)/ }).filter({ hasText: 'Converted' }).waitFor()
  await scrollToSelector('#quotation-detail', -70)
  await shot(
    'quotation-converted-detail-1366',
    'Institutional quotation QT-0001 — converted to normal invoice DEMO0001 (₹80.00), linked both ways, lifecycle locked',
    '/offers',
    '1366x768',
    'Quotation QT-0001 after “Convert to invoice”: the quotation is Converted, linked to the normal posted invoice DEMO0001 for ₹80.00 (link opens the invoice), with no further accept/convert/cancel controls. The sale was posted through the normal pipeline with the negotiated unit price ₹40.00 × 2 packs, no auto-applied offers (its total equals the quote), and the quotation’s validity/tender/Rx were revalidated at posting.',
  )
  await page.evaluate(() => window.scrollTo(0, 0))

  // Expired quotation state via the public API (past validity window), then inspect in the UI.
  const clinicCustomer = await apiCall('/customers?q=Demo%20Clinic')
  const demoClinicId = clinicCustomer.items.find((c) => c.name === 'Demo Clinic (Synthetic)')?.id
  const para = await apiCall('/products?status=active&q=DEMO-PARA-500')
  const paraId = para.items[0]?.id
  if (!demoClinicId || !paraId) throw new Error('Seed fixture missing for expired quotation')
  const expiredQuote = await apiCall('/quotations', {
    method: 'POST',
    body: { customerId: demoClinicId, validFrom: '2026-12-20', validUntil: '2026-12-21', notes: 'Short-window quote that has now expired', items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }] },
  })
  if (!expiredQuote?.id) throw new Error('Expired quotation API creation failed')
  await page.reload()
  await page.getByRole('tab', { name: /Institutional quotations/ }).click()
  await page.getByRole('button', { name: `Open quotation ${expiredQuote.quoteNo}` }).waitFor()
  await page.getByRole('button', { name: `Open quotation ${expiredQuote.quoteNo}` }).click()
  await page.getByRole('heading', { name: new RegExp(`${expiredQuote.quoteNo} · Demo Clinic`) }).waitFor()
  await scrollToSelector('#quotation-detail', -70)
  await shot(
    'quotation-expired-detail-1366',
    'Institutional quotation QT-0002 — expired (validity ended 21 Dec 2026): accept/convert controls absent, cannot alter price or post',
    '/offers',
    '1366x768',
    'A quotation whose validity ended before the store business date (2026-12-22): QT-0002 shows state Expired and no accept/convert/cancel controls; the server refuses accept/convert with 409 QUOTATION_EXPIRED. This is the “expired quotation does not convert / does not alter price” state, computed from the business date rather than a background job.',
  )
  await page.getByRole('tab', { name: /Institutional quotations/ }).click()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'quotations-list-1366',
    'Institutional quotations — list with QT-0001 Converted (invoice DEMO0001) and QT-0002 Expired',
    '/offers',
    '1366x768',
    'Quotations list: QT-0001 Converted (₹80.00, invoice DEMO0001, Demo Clinic/institution) and QT-0002 Expired (₹30.00, short validity window); search by quote/customer, state pills, quoted totals and line/Rx markers. Counts: 2 quotations.',
  )

  /* ── 4. Read-only role: accountant can view rules but not manage them ───── */
  await signOut()
  await signIn('accountant', 'Accountant#2026')
  await page.goto(`${base}/offers`)
  await page.getByRole('table', { name: 'Discount and offer rules' }).getByRole('row', { name: /E2E Institution 15%/ }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'offers-readonly-accountant-1366',
    'Offers — accountant read-only view (catalog.read; no offer.manage, no New offer / Edit / Archive controls)',
    '/offers',
    '1366x768',
    'Accountant (catalog.read, no offer.manage): the offers list and full eligibility/why details are visible for reconciliation, with a read-only note explaining that offer rules are owner-authorized and need offer.manage; the New offer action and row Edit/Archive controls are absent. A direct POST/PATCH is refused 403 by the API.',
  )

  if (unexpectedErrors.length > 0) throw new Error(`Unexpected browser errors:\n${unexpectedErrors.join('\n')}`)
  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
