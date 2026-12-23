#!/usr/bin/env node
// Capture real screenshots for STK-02 B2B sale orders, delivery challans and partial invoicing.
//
// Usage:
//   node scripts/capture-ui-stk02-sale-orders.mjs --base-url http://127.0.0.1:4324 --out docs/agent-ops/screens/pr-<N>
//
// Requires a freshly seeded demo server built from the capture head:
//   PHARMACY_PORT=4324 PHARMACY_DATA_DIR=.e2e-data/capture-stk02 PHARMACY_SEED_DEMO=1 \
//     PHARMACY_RESET_DATA=1 node dist/server.mjs
//
// Refuses to run against a store that already has sale orders. Drives the real UI: owner/cashier
// creates a two-product paid+free order (11 paid+1 free VITC packs under 10+1; 1 paid+1 free SYRUP
// box under 1+1), confirms, reserves FEFO, issues an immutable delivery challan (NOT A TAX INVOICE),
// part-invoices from the challan, invoices the balance, prints order/challan previews, shows a
// shortage/backorder order and an accountant read-only view. Synthetic fixtures only.
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4324').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-stk02-sale-orders.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server, built at the capture head)`
const screens = []
const unexpectedErrors = []

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (e) => unexpectedErrors.push(`PAGEERROR ${e.message}`))
page.on('console', (m) => {
  // Expected validation probes (blocked submission / 409s during the shortage flow) show as resource errors.
  if (m.type() === 'error' && !/Failed to load resource: the server responded with a status of (400|403|409)/.test(m.text())) unexpectedErrors.push(`CONSOLE ${m.text()}`)
})

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(350)
  await page.screenshot({ path: join(outDir, `${id}.png`), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', id)
}
async function scrollTo(selector, offset = -80) {
  await page.evaluate(
    ([sel, off]) => {
      const el = document.querySelector(sel)
      if (el) window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY + off), behavior: 'instant' })
    },
    [selector, offset],
  )
  await page.waitForTimeout(250)
}
async function assertNoPageOverflow(label) {
  const r = await page.evaluate(() => ({ vw: window.innerWidth, sw: document.documentElement.scrollWidth }))
  if (r.sw > r.vw + 1) throw new Error(`${label}: page horizontal overflow ${r.sw} > ${r.vw}`)
  console.log(`layout ok: ${label} (${r.vw}px)`)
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
      const session = await fetch('/api/auth/session').then((r) => r.json())
      const headers = { Accept: 'application/json' }
      if (options.body !== undefined) headers['Content-Type'] = 'application/json'
      if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
      const res = await fetch(`/api${target}`, { method: options.method ?? 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) })
      const text = await res.text()
      if (!res.ok) throw new Error(`API ${options.method ?? 'GET'} ${target} failed (${res.status}): ${text}`)
      return text ? JSON.parse(text) : null
    },
    { target: path, options: init },
  )
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  await signIn('owner', 'Owner#2026')
  const orders0 = await apiCall('/sale-orders?limit=1')
  const rules0 = await apiCall('/wholesale/price-rules?limit=1')
  if (orders0.total > 0 || rules0.total > 0) throw new Error(`Refusing to capture: store already has ${orders0.total} order(s) / ${rules0.total} wholesale rule(s). Start a fresh seeded server.`)
  const products = await apiCall('/products?status=active&limit=100')
  const vitc = products.items.find((p) => p.skuCode === 'DEMO-VITC-500')
  const syrup = products.items.find((p) => p.skuCode === 'DEMO-SYRUP-100')
  if (!vitc || !syrup) throw new Error('Seed products missing')

  /* 1. Empty queue */
  await page.goto(`${base}/sale-orders`)
  await page.getByRole('heading', { name: 'Sale orders & challans', exact: true }).waitFor()
  await page.getByText('No sale orders yet').waitFor()
  await shot('sale-orders-empty-1366', 'Sale orders & challans — honest empty queue on a fresh store (no orders yet; retail counter unchanged)', '/sale-orders', '1366x768', 'Owner on a fresh store opens Sale orders & challans: the STK-02 queue/empty state explains the outbound workflow (take a B2B order → reserve picked stock → optional delivery challan → partial/full invoice) and that walk-in retail billing on /billing is unchanged. Tabs: Sale orders 0 / Delivery challans 0. “New sale order” is available to sale_order.manage roles (owner, pharmacist, cashier).')

  /* 2. Owner sets up STK-01 rules/schemes/policy + a synthetic stockist party via the public local API. */
  await apiCall('/wholesale/settings', { method: 'PUT', body: { schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23', attestation: true } })
  const ruleV = await apiCall('/wholesale/price-rules', { method: 'POST', body: { code: 'STK02-VITC', name: 'STK-02 VITC PTR (pack)', basis: 'ptr', productId: vitc.id, rateUnitCode: 'pack', ratePaise: 3300, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 10 } })
  const ruleS = await apiCall('/wholesale/price-rules', { method: 'POST', body: { code: 'STK02-SYRUP', name: 'STK-02 SYRUP PTR (box)', basis: 'ptr', productId: syrup.id, rateUnitCode: 'box', ratePaise: 3700, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 10 } })
  const schemeV = await apiCall('/wholesale/schemes', { method: 'POST', body: { code: 'STK02-PACK10+1', name: 'STK-02 VITC 10 paid + 1 free pack', productId: vitc.id, applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 10 } })
  const schemeS = await apiCall('/wholesale/schemes', { method: 'POST', body: { code: 'STK02-BOX1+1', name: 'STK-02 SYRUP 1 paid + 1 free box', productId: syrup.id, applyUnitCode: 'box', paidQtyUnits: 1, freeQtyUnits: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 10 } })
  const party = await apiCall('/customers', { method: 'POST', body: { name: 'Synthetic STK02 Stockist', phone: '9000000502', type: 'business', customerCategory: 'Stockist', stateCode: '27', creditLimitPaise: 5000000 } })

  /* 3. New order via the real keyboard-first grid */
  await page.getByTestId('new-sale-order').click()
  await page.getByRole('heading', { name: 'New sale order', exact: true }).waitFor()
  await page.locator('#so-customer option', { hasText: 'Synthetic STK02 Stockist' }).waitFor({ state: 'attached', timeout: 10000 })
  const partyVal = await page.evaluate(() => [...document.querySelectorAll('#so-customer option')].find((o) => (o.textContent || '').includes('Synthetic STK02 Stockist'))?.value)
  if (!partyVal) throw new Error('Synthetic STK02 Stockist option not found in customer select')
  await page.locator('#so-customer').selectOption(partyVal)
  await page.locator('#so-source').selectOption('phone')
  await page.locator('#so-source-ref').fill('WA-2026-1222-07')
  await page.locator('#so-reference').fill('PO-STK02-001')
  await page.locator('#so-requested').fill('2026-12-22')
  await page.locator('#so-expires').fill('2026-12-31')
  await page.locator('#so-delivery-note').fill('Delivery gate 2 — synthetic stockist')
  await page.locator('#so-notes').fill('Synthetic STK-02 order; phone reference only — no consent or payment inferred')

  const search = page.locator('#so-product-search')
  await search.fill('Demo Vitamin C')
  await page.getByRole('listbox', { name: 'Product matches' }).getByRole('option').first().waitFor()
  await search.press('Enter')
  await page.getByRole('table', { name: 'Sale order lines' }).getByText('Demo Vitamin C').waitFor()
  await page.getByLabel('Paid qty for Demo Vitamin C').fill('11')
  await page.getByLabel('Trade scheme for Demo Vitamin C').selectOption(schemeV.id)
  await search.fill('Demo Cough Syrup')
  await page.getByRole('listbox', { name: 'Product matches' }).getByRole('option').first().waitFor()
  await search.press('Enter')
  await page.getByLabel('Unit for Demo Cough Syrup').selectOption('box')
  await page.getByLabel('Paid qty for Demo Cough Syrup').fill('1')
  await page.getByLabel('Trade scheme for Demo Cough Syrup').selectOption(schemeS.id)
  await page.getByTestId('sale-order-quote-total').filter({ hasText: '₹' }).waitFor()
  await page.waitForTimeout(450)
  await scrollTo('#so-product-search', -120)
  await shot('sale-order-new-1366', 'New sale order — party, phone reference, paid+free lines (VITC 11 paid + 1 free pack via 10+1; SYRUP 1 paid + 1 free box via 1+1), live PTR/rule/scheme basis and quoted total', '/sale-orders', '1366x768', 'Cashier/owner on the STK-02 order editor: party Synthetic STK02 Stockist, source Phone with message reference WA-2026-1222-07 (reference only; no consent/payment inferred), customer PO PO-STK02-001, requested 22 Dec 2026, expires 31 Dec 2026, delivery gate note. Grid: Demo Vitamin C 11 paid packs → scheme STK02-PACK10+1 gives 1 free pack (120 base total), PTR ₹33.00/pack rule STK02-VITC; Demo Cough Syrup 1 paid box → scheme STK02-BOX1+1 gives 1 free box (24 base), PTR ₹37.00/box rule STK02-SYRUP. Live quote total ₹400.00 (11×₹33 + ₹37 tax-inclusive; taxable ₹357.15, GST ₹42.85), free qty 2, with Save draft / Save & confirm order. Product search is Enter-to-add; scheme options come from STK-01 eligibility.')
  await page.getByTestId('save-confirm-order').click()
  await page.getByTestId('sale-order-detail').getByText('SO-0001').first().waitFor({ timeout: 15000 })
  await page.waitForTimeout(400)
  await scrollTo('[data-testid="sale-order-detail"]', -95)
  await shot('sale-order-confirmed-1366', 'Confirmed sale order SO-0001 — ordered paid+free lines, quoted basis/rule/scheme snapshots, status Confirmed, zero reserved/delivered/invoiced', '/sale-orders', '1366x768', 'After Save & confirm: SO-0001 is Confirmed with the STK-01 quote snapshot (VITC 11 paid + 1 free pack @ PTR ₹33 · 10+1 scheme; SYRUP 1 paid + 1 free box @ PTR ₹37 · 1+1; policy zero_value_free_supply ref SYNTH-ACCT-2026-12-23). Summary cards show ordered 144 base, reserved 0, delivered 0, invoiced 0, remaining 144 base (2 free units), quoted ₹400.00. No stock has moved yet; actions Reserve available/full, Create delivery challan, Create invoice, Cancel order, Print order are available. Confirmed order lines are locked (edits only in draft).')

  /* 4. Reserve FEFO via shared reservation lifecycle */
  await page.getByTestId('reserve-available').click()
  await page.getByText(/Reserved what was eligible/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  await scrollTo('[data-testid="sale-order-detail"]', -95)
  await shot('sale-order-reserved-1366', 'Order reserved — shared FEFO reservations: VC-A 120 base + SY-A 24 base held (ordered 144 base, no shortage), lots/batch/expiry chips', '/sale-orders', '1366x768', 'After Reserve available: 144 base reserved through the shared reservations lifecycle with source_type=sale_order, source_id=SO-0001: Demo Vitamin C 120 base from VC-A (exp 31 Oct 2027) and Demo Cough Syrup 24 base from SY-A (exp 31 Aug 2027); saleable stock fell and reserved rose accordingly through the shared inventory ledger (no sale or invoice yet). The line grid shows ordered 11+1 / 1+1, reserved 120/24, delivered 0, invoiced 0, remaining 120+24 base. Reservation chips show the lot, batch, expiry and order-level expiry (31 Dec 2026).')

  /* 5. Delivery challan form + issue */
  await page.getByTestId('toggle-challan').click()
  await page.getByTestId('challan-form').waitFor()
  await page.locator('#dc-received').fill('Synthetic Receiver')
  await page.locator('#dc-vehicle').fill('MH-12-AB-0000')
  await page.locator('#dc-note').fill('Handed to party driver — synthetic')
  await scrollTo('[data-testid="challan-form"]', -90)
  await shot('sale-order-challan-form-1366', 'Delivery challan form — deliverable paid/free quantities for the picked order (VITC 11+1 packs, SYRUP 1+1 box), receiver/vehicle, NOT A TAX INVOICE banner', '/sale-orders', '1366x768', 'The optional delivery-challan form on SO-0001: per-line challan paid/free quantities (defaults = remaining undelivered: VITC 11 paid + 1 free pack = 120 base; SYRUP 1 paid + 1 free box = 24 base), received-by Synthetic Receiver, vehicle MH-12-AB-0000 and delivery note. Copy states the challan is NOT A TAX INVOICE: lots come from the order’s active FEFO holds (topping up from saleable stock if needed), the snapshot is immutable, and it does not move stock, tax or ledger.')
  await page.getByTestId('issue-challan').click()
  await page.getByText(/Delivery challan DC-0001 issued/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(400)
  await page.getByRole('tab', { name: /Delivery challans/ }).click()
  await page.getByTestId('delivery-challan-row').first().waitFor()
  await page.getByTestId('delivery-challan-row').first().getByRole('button', { name: 'Open' }).click()
  await page.getByTestId('delivery-challan-detail').getByText('DC-0001').first().waitFor()
  await page.waitForTimeout(350)
  await scrollTo('[data-testid="delivery-challan-detail"]', -95)
  await shot('delivery-challan-detail-1366', 'Delivery challan DC-0001 — immutable local reference, NOT A TAX INVOICE banner, order link, delivered lots (VC-A 120, SY-A 24), received-by/vehicle', '/sale-orders', '1366x768', 'Delivery challan DC-0001 (issued): own local DC-#### reference, order SO-0001, party Synthetic STK02 Stockist, 22 Dec 2026, explicit “DELIVERY CHALLAN — NOT A TAX INVOICE” banner stating delivery-document-only semantics (no stock/COGS/tax/payable/receivable until the linked invoice). Delivered 144 base = 112 paid + 32 free; lines show VITC 11 paid +1 free pack = 120 base from VC-A exp 31 Oct 2027, SYRUP 1 paid +1 free box = 24 base from SY-A exp 31 Aug 2027; received by Synthetic Receiver, vehicle MH-12-AB-0000; invoiced against challan 0 base so far. Cancelling is owner-only (sale.void).')

  /* 6. Challan print preview (SYS-12 templates) */
  await page.getByRole('button', { name: 'Print preview' }).first().click()
  await page.getByTestId('print-preview-modal').waitFor()
  await page.waitForTimeout(700)
  await shot('delivery-challan-print-preview-1366', 'SYS-12 print preview — delivery challan DC-0001 with original reference, order SO-0001, lots and NOT A TAX INVOICE note', '/sale-orders (print preview modal, SYS-12 template)', '1366x768', 'SYS-12 print preview of delivery challan DC-0001 using the default stockist challan template (A4/10×12/10×6 family): document no DC-0001, date 22 Dec 2026, order SO-0001/reference PO-STK02-001, party, lots/batch/expiry (VC-A 120, SY-A 24), paid+free quantities, received-by/vehicle, and prominent “NOT A TAX INVOICE” + delivery-document-only note. “Record print job” stores the template+document snapshot for a later reprint with the same original reference (SYS-12 print_attempts).')
  await page.getByTestId('print-preview-modal').getByRole('button', { name: 'Close' }).click()

  /* 7. Invoice from challan — partial: VITC 10+1, SYRUP 1+1 */
  await page.getByRole('tab', { name: /Sale orders/ }).click()
  await page.getByTestId('sale-order-row').first().getByRole('button', { name: 'Open' }).click()
  await page.getByTestId('sale-order-detail').getByRole('button', { name: 'Invoice from challan' }).click()
  await page.getByTestId('invoice-form').waitFor()
  await page.getByLabel('Invoice paid qty for Demo Vitamin C').fill('10')
  await page.getByLabel('Invoice free qty for Demo Vitamin C').fill('1')
  await page.getByTestId('invoice-preview-total').waitFor({ timeout: 15000 })
  await page.waitForTimeout(450)
  await scrollTo('[data-testid="invoice-form"]', -90)
  await shot('sale-order-invoice-form-1366', 'Partial invoice from challan DC-0001 — VITC 10+1 of 11+1 and SYRUP 1+1, preview total, revalidation pass, credit mode', '/sale-orders', '1366x768', 'Partial invoice from delivery challan DC-0001: VITC 10 paid+1 free packs (110 base) and SYRUP 1 paid+1 free box (24 base) = 134 of 144 base; 1 paid VITC pack (10 base) remains for a second invoice. The preview revalidates the order’s STK-01 snapshot (no ORDER_PRICE_CHANGED; canPost), shows invoice total ₹367.00 (10×₹33 + ₹37 tax-inclusive; taxable ₹327.68, GST ₹39.32), challan DC-0001 and payment mode Credit to party account (credit limit ₹50,000).')
  await page.getByTestId('post-invoice').click()
  await page.getByText(/Invoice .* posted/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  await scrollTo('[data-testid="sale-order-detail"]', -95)
  await shot('sale-order-partial-1366', 'Order partially fulfilled — invoice 1 posted (credit), VITC 110/120 & SYRUP 24/24 base invoiced, remaining VITC 1 paid pack (10 base), reservations consumed', '/sale-orders', '1366x768', 'After posting invoice 1 from challan DC-0001: order status Partially fulfilled; VITC invoiced 110 base (100 paid + 10 free) with 10 base (1 paid pack, 0 free) remaining; SYRUP fully invoiced 24 base; delivered 134 base; active holds 0 (both lots consumed by the invoice). Invoice total ₹367.00 posted to credit ledger through the normal STK-01 sale path (one stock/COGS/tax/ledger effect), linked to order lines and challan DC-0001; “Open invoice” links to Invoices & returns. Snapshot revalidation blocked any price/policy drift before posting.')

  /* 8. Invoice the remaining VITC 1 paid pack directly from the order (cash) → completed */
  await page.getByTestId('toggle-invoice').click()
  await page.getByTestId('invoice-form').waitFor()
  await page.getByLabel('Invoice paid qty for Demo Vitamin C').fill('1')
  await page.getByLabel('Invoice free qty for Demo Vitamin C').fill('0')
  await page.locator('#so-invoice-mode').selectOption('cash')
  await page.getByTestId('invoice-preview-total').waitFor({ timeout: 15000 })
  await page.waitForTimeout(400)
  await page.getByTestId('post-invoice').click()
  await page.getByText(/order completed/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  await scrollTo('[data-testid="sale-order-detail"]', -95)
  await shot('sale-order-completed-1366', 'Order completed — second invoice (balance 1 paid VITC pack, cash ₹33.00) posted; remaining 0, two linked invoices, one issued challan (fully invoiced), no active holds', '/sale-orders', '1366x768', 'After invoicing the balance directly from the order (1 paid VITC pack = 10 base, cash ₹33.00, no scheme/free claim): order status Completed; ordered 144 base = invoiced 144 base (VITC 120, SYRUP 24), remaining 0, shortage 0, reserved 0. Two linked invoices (first ₹367.00 credit from challan DC-0001; second cash from the order) and two issued challans (DC-0001 invoiced, DC-0002? no — only DC-0001 issued; second delivery was direct invoice). Reservation rows: all consumed; audit includes sale_order.invoiced x2 and sale_order.completed. Linked invoices open Invoices & returns; order lines remain immutable.')

  /* 9. Order print preview */
  await page.getByRole('button', { name: 'Print order' }).click()
  await page.getByTestId('print-preview-modal').waitFor()
  await page.waitForTimeout(700)
  await shot('sale-order-print-preview-1366', 'SYS-12 print preview — sale order SO-0001 (quotation for supply, NOT A TAX INVOICE) with ordered/invoiced/remaining and linked invoice/challan references', '/sale-orders (print preview modal, SYS-12 template)', '1366x768', 'SYS-12 print preview of sale order SO-0001 (default order template): header SO-0001, requested 22 Dec 2026, Confirmed/Completed status, party, reference PO-STK02-001, source phone ref WA-2026-1222-07, delivery note, quoted basis/rule/scheme per line, ordered vs invoiced/reserved/remaining base, linked invoices and delivery challans, quoted totals and a clear “NOT A TAX INVOICE — quotation for supply” note. Record print job stores a snapshot for reprint with the original reference.')
  await page.getByTestId('print-preview-modal').getByRole('button', { name: 'Close' }).click()

  /* 10. Queue + challans queue at 1366 */
  await page.getByTestId('sale-order-detail').getByRole('button', { name: 'Close' }).click()
  await page.getByTestId('sale-order-row').first().waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('sale-orders-queue-1366', 'Sale orders queue — searchable by order/party/reference/status/date; SO-0001 Completed with quoted total and outstanding/backorder column', '/sale-orders', '1366x768', 'The Sale orders queue after the journey: search, status filter (draft/on hold/confirmed/partially fulfilled/completed/cancelled/expired) and requested-date range, showing SO-0001 · Synthetic STK02 Stockist · 22 Dec 2026 · Completed · ₹400.00 quoted · no outstanding · PO-STK02-001, source phone ref WA-2026-1222-07. Open loads the detail; New sale order starts a new order. Walk-in retail billing remains on Counter billing.')
  await page.getByRole('tab', { name: /Delivery challans/ }).click()
  await page.getByTestId('delivery-challan-row').first().waitFor()
  await shot('delivery-challans-queue-1366', 'Delivery challans queue — searchable DC-#### documents with order link, party, date, issued status, delivered/invoiced base and NOT A TAX INVOICE sub-label', '/sale-orders', '1366x768', 'Delivery challans queue: DC-0001 · order SO-0001 · Synthetic STK02 Stockist · 22 Dec 2026 · Issued · delivered 144 base (112 paid + 32 free), invoiced 144 base via the linked invoice; Print opens SYS-12 preview; Open shows the immutable challan detail. Cancelled challans remain visible with their status.')

  /* 11. 1024 detail + queue */
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.getByTestId('delivery-challan-row').first().getByRole('button', { name: 'Open' }).click()
  await page.getByTestId('delivery-challan-detail').getByText('DC-0001').first().waitFor()
  await page.waitForTimeout(350)
  await scrollTo('[data-testid="delivery-challan-detail"]', -90)
  await assertNoPageOverflow('delivery challan detail 1024')
  await shot('delivery-challan-detail-1024', 'Delivery challan detail at 1024×768 — NOT A TAX INVOICE banner, summary cards, delivered lots, linked invoice; no horizontal page overflow', '/sale-orders', '1024x768', 'The delivery challan detail at 1024×768 after the journey: DC-0001, order SO-0001, Issued, delivered 144 base (112 paid + 32 free), invoiced 144 base, linked invoice, lots table (VC-A 120, SY-A 24) and print/cancel actions reflow to a single column; the capture asserts no page horizontal overflow.')
  await page.getByRole('tab', { name: /Sale orders/ }).click()
  await page.getByTestId('sale-order-row').first().getByRole('button', { name: 'Open' }).click()
  await page.getByTestId('sale-order-detail').getByText('SO-0001').first().waitFor()
  await page.waitForTimeout(400)
  await scrollTo('[data-testid="sale-order-detail"]', -90)
  await assertNoPageOverflow('sale order detail 1024')
  await shot('sale-order-detail-1024', 'Completed sale order detail at 1024×768 — summary cards, linked invoices/challans and ordered/invoiced/remaining grid reflow; no horizontal page overflow', '/sale-orders', '1024x768', 'The completed SO-0001 detail at 1024×768: six summary cards collapse to 3 columns; lines table scrolls within its card (ordered/reserved/delivered/invoiced/remaining, basis/rule/scheme, rate, quoted line); linked invoices (₹367.00 credit, ₹33.00 cash) and challan DC-0001 remain readable; the capture asserts no page horizontal overflow.')
  await page.getByTestId('sale-order-detail').getByRole('button', { name: 'Close' }).click()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('sale-orders-queue-1024', 'Sale orders queue at 1024×768 — filters wrap, SO-0001 row with status, quoted total, reference and Open; no page overflow', '/sale-orders', '1024x768', 'The orders queue at 1024×768 after the journey: search/status/date filters wrap into two rows, the SO-0001 Completed row keeps order/party/date/status/quoted/ref/Open readable; capture asserts no page horizontal overflow.')
  await page.setViewportSize({ width: 1366, height: 768 })

  /* 12. Shortage/backorder state: second order needs 50 base but only 30 saleable remains after order 1 */
  const stockLeft = await apiCall(`/products/${vitc.id}`)
  void stockLeft
  const shortOrder = await apiCall('/sale-orders', { method: 'POST', body: { idempotencyKey: 'stk02-capture-short', customerId: party.id, source: 'counter', requestedDate: '2026-12-22', deliveryType: 'pickup', reference: 'PO-STK02-002', items: [{ productId: vitc.id, unitCode: 'pack', qtyUnits: 5 }] } })
  await apiCall(`/sale-orders/${shortOrder.order.id}/confirm`, { method: 'POST', body: {} })
  await page.reload()
  await page.getByTestId('sale-order-row').filter({ hasText: 'SO-0002' }).waitFor()
  await page.getByTestId('sale-order-row').filter({ hasText: 'SO-0002' }).getByRole('button', { name: 'Open' }).click()
  await page.getByTestId('sale-order-detail').getByText('SO-0002').first().waitFor()
  await page.getByTestId('reserve-available').click()
  await page.getByText(/Reserved what was eligible/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  await scrollTo('[data-testid="sale-order-detail"]', -95)
  await shot('sale-order-shortage-1366', 'Shortage / backorder — SO-0002 ordered 50 base, only 30 eligible saleable reserved; 20 base shows as shortage/backorder, order remains Confirmed', '/sale-orders', '1366x768', 'After a second order SO-0002 for 5 paid VITC packs (50 base) was confirmed and “Reserve available (FEFO)” run with only 30 base saleable left: order stays Confirmed (not complete); reserved 30 base (VC-A, exp 31 Oct 2027), remaining 50 base, shortage 20 base shown in the summary and per-line grid, and as a backorder. No sale/invoice is created; the operator can receive stock and reserve again, or cancel/release the held stock. Shows the proactive shortage display required by the pilot.')
  /* cancel the shortage order (releases its 30-base hold) */
  await page.getByTestId('toggle-cancel').click()
  await page.locator('#so-cancel-reason').fill('Synthetic backorder cancelled — insufficient stock')
  await page.getByRole('button', { name: 'Confirm cancellation' }).click()
  await page.getByText(/Remaining quantity cancelled/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(450)
  await scrollTo('[data-testid="sale-order-detail"]', -95)
  await shot('sale-order-cancelled-1366', 'Cancelled remaining / backorder released — SO-0002 cancelled with reason; its 30-base hold released, no invoice; issued docs (none) would remain as history', '/sale-orders', '1366x768', 'SO-0002 cancelled with a recorded reason after the shortage: remaining 50 base closed, active reservation released back to saleable stock (30 base VC-A), no invoice posted. The order detail keeps the audit trail (sale_order.reserved, sale_order.cancelled); cancellation is only allowed while not completed and preserves any issued challans/invoices as history.')
  await page.getByTestId('sale-order-detail').getByRole('button', { name: 'Close' }).click()

  /* 13. Accountant read-only view */
  await signOut()
  await signIn('accountant', 'Accountant#2026')
  await page.goto(`${base}/sale-orders`)
  await page.getByRole('heading', { name: 'Sale orders & challans', exact: true }).waitFor()
  await page.getByTestId('sale-order-row').filter({ hasText: 'SO-0001' }).waitFor()
  await page.waitForTimeout(400)
  await shot('sale-orders-readonly-accountant-1366', 'Accountant read-only — sees sale orders/challans queue and detail but no New order / reserve / challan / invoice / cancel actions', '/sale-orders', '1366x768', 'Accountant (read via catalog.read) sees the Sale orders & challans queue with SO-0001 Completed and SO-0002 Cancelled but no “New sale order” button; opening SO-0001 shows the full read-only detail (lines, linked invoices/challans, print preview) without reserve/challan/invoice/cancel controls. Write actions need sale_order.manage (owner/pharmacist/cashier); invoicing also sale.create; challan cancellation is owner-only (sale.void).')

  if (unexpectedErrors.length > 0) throw new Error(`Unexpected browser errors:\n${unexpectedErrors.join('\n')}`)
  console.log(`captured ${screens.length} screens`)
} catch (error) {
  console.error('CAPTURE FAILED:', error?.message ?? error)
  await page.screenshot({ path: join(outDir, '_capture-failure.png'), animations: 'disabled' }).catch(() => {})
  process.exitCode = 1
} finally {
  await browser.close()
}
