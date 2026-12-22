#!/usr/bin/env node
// Capture real screenshots for CRM-04 phone & message orders (task-93, PR <N>).
//
// Usage:
//   node scripts/capture-ui-orders.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// Requires a freshly seeded demo server built from the capture head:
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.e2e-data/capture-crm04 \
//     PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//
// The script refuses to run against a store that already has staff orders, so
// every state in the manifest is produced by this run from the synthetic demo
// seed. It uses the real UI and real local APIs only:
//   - the first order (WhatsApp intake, two lines) is entered through the UI
//     form and made partly ready by clicking “Reserve every available unit”;
//   - remaining synthetic orders (Rx gate, deposit, delivery dispatch,
//     cancelled, verified-Rx dispatched) are created through the public
//     /api/staff-orders endpoints with the cashier session; the prescription is
//     captured as cashier and verified by a real pharmacist session;
//   - the deposit order is previewed and billed (Bill & complete) in the UI, so
//     the completed screen shows the authenticated invoice + deposit allocation.
// No data is fabricated, no online messaging service is involved, and no
// screenshot is approved here (the conductor approves each screen).
import { chromium, request } from 'playwright'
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
const evidence = `node scripts/capture-ui-orders.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server, built at the capture head)`
const screens = []
const unexpectedErrors = []
let allowExpectedConflict = false

const CASHIER = { username: 'cashier', password: 'Cashier#2026' }
const PHARMACIST = { username: 'pharmacist', password: 'Pharmacist#2026' }
const ACCOUNTANT = { username: 'accountant', password: 'Accountant#2026' }

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => unexpectedErrors.push(`PAGEERROR ${error.message}`))
page.on('console', (message) => {
  if (message.type() !== 'error') return
  // The deliberate Rx-gate refusal logs the expected 409 resource error; suppress only that.
  if (allowExpectedConflict && /status of 409/.test(message.text())) return
  unexpectedErrors.push(`CONSOLE ${message.text()}`)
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

/**
 * Assert that every element matching `selector` is fully inside the current
 * viewport horizontally (a layout guard for the 1024×768 captures), and that
 * the page itself has no horizontal overflow. Fails the capture run otherwise.
 */
async function assertNoClip(selector, label) {
  const result = await page.evaluate((sel) => {
    const vw = window.innerWidth
    const els = [...document.querySelectorAll(sel)]
    return {
      vw,
      scrollWidth: document.documentElement.scrollWidth,
      els: els.map((el) => {
        const r = el.getBoundingClientRect()
        return { right: Math.round(r.right), width: Math.round(r.width) }
      }),
    }
  }, selector)
  if (result.els.length === 0) throw new Error(`${label}: no elements matched ${selector}`)
  if (result.scrollWidth > result.vw + 1) throw new Error(`${label}: horizontal overflow ${result.scrollWidth} > ${result.vw}`)
  const clipped = result.els.filter((r) => r.right > result.vw + 1 || r.width <= 0)
  if (clipped.length) throw new Error(`${label}: clipped at ${result.vw}px: ${JSON.stringify(clipped)}`)
  console.log(`layout ok: ${label} (${result.els.length} control(s) fully inside ${result.vw}px)`)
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

let keyCounter = 0
const nextKey = (prefix) => `${prefix}-${Date.now()}-${++keyCounter}`

const products = (await (async () => {
  await signIn(CASHIER.username, CASHIER.password)
  return apiCall('/products?status=active&limit=100')
})()).items
const pid = (sku) => {
  const product = products.find((p) => p.skuCode === sku)
  if (!product) throw new Error(`Seed product ${sku} not found`)
  return product.id
}

// Refuse to run against a store that already has staff orders (manifest states must
// be produced by this run from a fresh seed).
const existing = await apiCall('/staff-orders?limit=1')
if (existing.total > 0) {
  throw new Error(`Refusing to capture: the store already has ${existing.total} staff order(s). Start a fresh PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 server.`)
}

async function createOrder({ source = 'phone', customerName, customerPhone, consentContact = false, consentNote, fulfillmentType = 'pickup', deliveryAddress, deliveryWindow, notes, lines }) {
  return apiCall('/staff-orders', {
    method: 'POST',
    body: { idempotencyKey: nextKey('cap-order'), source, customerName, customerPhone, consentContact, consentNote, fulfillmentType, deliveryAddress, deliveryWindow, notes, lines },
  })
}

async function readyAll(orderId) {
  return apiCall(`/staff-orders/${orderId}/ready`, { method: 'POST', body: {} })
}

async function openOrder(orderNo) {
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.getByRole('button', { name: `Open order ${orderNo}`, exact: true }).click()
  await page.locator('#order-detail').waitFor()
  await page.waitForTimeout(500)
}

try {
  /* ── 1. Empty queue → intake via the real UI (WhatsApp, consent, two lines) ── */
  await page.goto(`${base}/orders`)
  await page.getByRole('heading', { name: 'Phone & message orders', exact: true }).waitFor()
  await page.getByText('No phone or message orders yet.').waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'orders-empty-queue-1366',
    'Phone & message orders — honest empty queue for a fresh store',
    '/orders',
    '1366x768',
    'Cashier on a fresh seeded store before any phone order exists: the CRM-04 Queue tab shows the onboarding empty state, the Active/status filter chips, and the “New phone order” intake action. No online messaging integration is present or implied.',
  )

  await page.getByRole('button', { name: 'New phone order' }).click()
  await page.getByRole('heading', { name: 'Take a phone / message order' }).waitFor()
  await page.locator('select[name="orderSource"]').selectOption('whatsapp')
  await page.locator('input[name="orderCallerName"]').fill('Synthetic Intake Caller')
  await page.locator('input[name="orderCallerPhone"]').fill('9111100301')
  await page.locator('input[name="orderConsent"]').check()
  await page.locator('input[name="orderConsentNote"]').fill('Caller confirmed message consent on the call')
  await page.locator('input[name="orderWindow"]').fill('Tomorrow 5–7 pm')
  await page.locator('textarea[name="orderNotes"]').fill('Caller will collect the ready strips first; the remaining strips when the next lot arrives.')

  const productSelect1 = page.locator('select[name^="orderProduct-"]').nth(0)
  await productSelect1.locator('option', { hasText: 'Demo Para 500' }).waitFor({ state: 'attached' })
  await productSelect1.selectOption({ label: 'Demo Para 500 — DEMO-PARA-500' })
  await page.waitForFunction(() => document.querySelector('select[name^="orderUnit-"]')?.value === 'pack')
  await page.locator('input[name^="orderQty-"]').nth(0).fill('1')

  await page.getByRole('button', { name: 'Add line' }).click()
  const productSelect2 = page.locator('select[name^="orderProduct-"]').nth(1)
  await productSelect2.locator('option', { hasText: 'Demo Short Expiry 30' }).waitFor({ state: 'attached' })
  await productSelect2.selectOption({ label: 'Demo Short Expiry 30 — DEMO-EXPIRING-30' })
  await page.waitForFunction(() => document.querySelectorAll('select[name^="orderUnit-"]')[1]?.value === 'pack')
  await page.locator('input[name^="orderQty-"]').nth(1).fill('4')

  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'orders-intake-whatsapp-1366',
    'Phone & message orders — WhatsApp intake with recorded consent and two catalogue lines (one short-stock)',
    '/orders',
    '1366x768',
    'Cashier taking a WhatsApp order — top of the form: source WhatsApp, caller name/phone, saved-customer option and pickup fulfilment with the preferred window. (The full form is taller than one viewport; the recorded contact consent, consent note, order notes and both catalogue lines — 1 pack Demo Para 500, 4 packs Demo Short Expiry 30 — are captured in orders-intake-consent-lines-1366 / -1024.) No message is sent by the app; consent is recorded only. No order exists until “Record order” is submitted.',
  )
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'orders-intake-whatsapp-1024',
    'Phone & message orders — WhatsApp intake form at 1024×768',
    '/orders',
    '1024x768',
    'The same intake form top at 1024×768: source, caller and pickup fields reflow with no horizontal overflow. Consent records and both catalogue lines are captured in orders-intake-consent-lines-1024.',
  )
  // The intake form is taller than one viewport: capture its lower half too so the
  // recorded consent (checkbox + note), order notes and both catalogue lines are visible.
  await scrollToSelector('#order-intake .order-line-grid', -300)
  await shot(
    'orders-intake-consent-lines-1024',
    'Phone & message orders — intake lower half at 1024×768: recorded consent, notes and both catalogue lines',
    '/orders',
    '1024x768',
    'Scrolled intake form at 1024×768 after the two lines were added: the ticked “Caller consented to be contacted about this order” checkbox (required for WhatsApp/SMS) with consent note “Caller confirmed message consent on the call”, the order notes, and both catalogue lines — Demo Para 500 × 1 pack and Demo Short Expiry 30 × 4 packs with their sale unit controls — are visible; no horizontal overflow.',
  )
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await scrollToSelector('#order-intake .order-line-grid', -300)
  await shot(
    'orders-intake-consent-lines-1366',
    'Phone & message orders — intake lower half at 1366×768: recorded consent + both catalogue lines',
    '/orders',
    '1366x768',
    'Scrolled intake form at 1366×768: the ticked consent checkbox (WhatsApp consent recorded + how it was given), order notes and both catalogue lines are visible together with the “Add line” and “Record order” actions. This completes the intake evidence for the fields that sit below the fold in orders-intake-whatsapp-1366.',
  )
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(200)

  await page.getByRole('button', { name: 'Record order' }).click()
  await page.getByText(/Order SO-0001 recorded for Synthetic Intake Caller/).waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: /SO-0001 · Synthetic Intake Caller/ }).waitFor()
  const partialOrder = (await apiCall('/staff-orders?q=SO-0001')).items[0]
  const partialNo = partialOrder.orderNo

  // Hold what is available via the UI: Para is fully held, the short-expiry line only partly.
  await page.locator('#order-detail').getByRole('button', { name: 'Reserve every available unit' }).click()
  await page.getByRole('heading', { name: /SO-0001 · Synthetic Intake Caller/ }).filter({ hasText: 'Partly ready' }).waitFor({ timeout: 15000 })
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-partial-ready-1366',
    'Phone order detail — mixed availability becomes partly ready (FEFO holds, short-stock line waits)',
    '/orders',
    '1366x768',
    'SO-0001 after “Reserve every available unit”: 10 base units (1 pack) of Demo Para 500 are held from lot DP500-A; Demo Short Expiry 30 requested 40 base but only 20 base (2 packs) could be held from its 25-base saleable lot, so the order is Partly ready. The line table shows ordered / fulfilled / held / available quantities, per-line ready controls, and the lifecycle timeline.',
  )
  await scrollToSelector('#order-detail', -70)

  /* ── 2. Remaining synthetic states through the public local API ── */
  const paraId = pid('DEMO-PARA-500')
  const vitcId = pid('DEMO-VITC-500')
  const h1Id = pid('DEMO-COLD-H1')

  // (a) Restricted H1 delivery order, held but no prescription yet → Rx gate blocks dispatch.
  const rxBlocked = await createOrder({
    customerName: 'Synthetic Rx Caller',
    customerPhone: '9111100302',
    fulfillmentType: 'delivery',
    deliveryAddress: '9 Synthetic Street, Pune',
    deliveryWindow: 'Today 6–8 pm',
    notes: 'Caller will send the prescription photo; hold the strip until verified.',
    lines: [{ productId: h1Id, unitCode: 'pack', qtyUnits: 1 }],
  })
  await readyAll(rxBlocked.id)

  // (b) Deposit order: one pack Para, ₹10 cash advance recorded through the deposit endpoint.
  const depositOrder = await createOrder({
    customerName: 'Synthetic Deposit Caller',
    customerPhone: '9111100303',
    lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
  })
  await readyAll(depositOrder.id)
  await apiCall(`/staff-orders/${depositOrder.id}/deposits`, {
    method: 'POST',
    body: { idempotencyKey: nextKey('cap-deposit'), amountPaise: 1000, mode: 'cash', reference: 'CASH-DEP-1', note: 'Advance against phone order' },
  })

  // (c) Delivery order that is fully ready then dispatched (pickup/delivery lifecycle).
  const dispatchedOrder = await createOrder({
    customerName: 'Synthetic Delivery Caller',
    customerPhone: '9111100304',
    fulfillmentType: 'delivery',
    deliveryAddress: '12 Synthetic Residency, Pune',
    deliveryWindow: 'Tomorrow 5–7 pm',
    lines: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }, { productId: vitcId, unitCode: 'pack', qtyUnits: 1 }],
  })
  await readyAll(dispatchedOrder.id)
  await apiCall(`/staff-orders/${dispatchedOrder.id}/dispatch`, { method: 'POST', body: { note: 'Handed to synthetic courier' } })

  // (d) Cancelled order: hold released, history preserved.
  const cancelledOrder = await createOrder({
    customerName: 'Synthetic Cancel Caller',
    customerPhone: '9111100305',
    notes: 'Caller changed their mind before pickup.',
    lines: [{ productId: vitcId, unitCode: 'pack', qtyUnits: 1 }],
  })
  await readyAll(cancelledOrder.id)
  await apiCall(`/staff-orders/${cancelledOrder.id}/cancel`, { method: 'POST', body: { reason: 'Caller changed their mind' } })

  // (e) Verified-Rx delivery: capture + pharmacist verify a prescription, link it, then dispatch.
  const rxVerifiedOrder = await createOrder({
    customerName: 'Synthetic H1 Caller',
    customerPhone: '9111100306',
    fulfillmentType: 'delivery',
    deliveryAddress: '5 Synthetic Avenue, Pune',
    deliveryWindow: 'Today 7–9 pm',
    notes: 'H1 order; prescription verified by the pharmacist before dispatch.',
    lines: [{ productId: h1Id, unitCode: 'pack', qtyUnits: 1 }],
  })
  await readyAll(rxVerifiedOrder.id)
  const rxCapture = await apiCall('/prescriptions', {
    method: 'POST',
    body: {
      patient: { name: 'Synthetic H1 Patient', age: 35, gender: 'F', phone: '9111100399', address: '7 Synthetic Lane, Pune' },
      prescriber: { name: 'Dr Synthetic Rao', regNo: 'REG-SYN-042', address: '3 Clinic Road, Pune' },
      rxDate: '2026-12-20',
      reference: 'RX-CRM04-CAP-1',
      lines: [{ productId: h1Id, authorizedQtyBase: 10, prescribedText: 'Synthetic H1 order line — 1 strip' }],
    },
  })
  const pharmacistContext = await request.newContext({ baseURL: base })
  const pharmacistLogin = await pharmacistContext.post('/api/auth/login', { data: PHARMACIST })
  if (!pharmacistLogin.ok()) throw new Error(`Pharmacist API login failed (${pharmacistLogin.status()})`)
  const pharmacistSession = await pharmacistLogin.json()
  const verifyResponse = await pharmacistContext.post(`/api/prescriptions/${rxCapture.id}/verify`, {
    headers: { 'X-CSRF-Token': pharmacistSession.csrfToken },
    data: {},
  })
  if (!verifyResponse.ok()) throw new Error(`Prescription verify failed (${verifyResponse.status()}): ${await verifyResponse.text()}`)
  await pharmacistContext.dispose()
  await apiCall(`/staff-orders/${rxVerifiedOrder.id}`, { method: 'PATCH', body: { prescriptionId: rxCapture.id } })
  await apiCall(`/staff-orders/${rxVerifiedOrder.id}/dispatch`, { method: 'POST', body: { note: 'Handed to synthetic courier after Rx check' } })

  /* ── 3. Queue with active + cancelled orders ── */
  await page.goto(`${base}/orders`)
  await page.getByRole('button', { name: `Open order ${partialNo}`, exact: true }).waitFor()
  await page.waitForTimeout(500)
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'orders-queue-active-1366',
    'Phone & message orders — active queue across partly ready, ready/Rx-blocked, deposit, dispatched and Rx-verified delivery',
    '/orders',
    '1366x768',
    'Active queue after the capture flows: SO-0001 Partly ready (mixed availability), SO-0002 Ready with Rx gate RX_REQUIRED, SO-0003 Ready with ₹10.00 deposit unapplied, SO-0004 Dispatched delivery, SO-0006 Dispatched delivery with Rx verified. Each row shows caller, source/consent, pickup or delivery, held/ordered base quantities, deposit and Rx state. SO-0005 is cancelled and appears under Cancelled/All.',
  )
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await assertNoClip('button[aria-label^="Open order "]', 'active queue 1024 Open action')
  await shot(
    'orders-queue-active-1024',
    'Phone & message orders — active queue at 1024×768 (Open action fully visible, no horizontal overflow)',
    '/orders',
    '1024x768',
    'The same active queue at 1024×768 after the responsive fix: the Source column folds into the caller cell (source + consent recorded shown there) and the created-time is dropped, so all seven columns — including the full “Open” action on every row — are inside the viewport. Asserted in the capture script: no horizontal overflow and every Open button is fully within 1024px.',
  )
  await page.setViewportSize({ width: 1366, height: 768 })

  /* ── 4. Rx gate: restricted H1 delivery blocked at dispatch until verified ── */
  await openOrder(rxBlocked.orderNo)
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-rx-gate-blocked-1366',
    'Restricted H1 order ready — prescription gate shown before fulfilment',
    '/orders',
    '1366x768',
    'SO-0002 (Demo ColdCare, Schedule H1, delivery): stock is held and the order is Ready, but no prescription is linked, so the Rx gate banner shows RX_REQUIRED and the H1 line is marked Rx Required / not verified. Billing is blocked until the gate opens; dispatch will also be refused.',
  )
  const dispatchButton = page.locator('#order-detail').getByRole('button', { name: 'Dispatch delivery' })
  if (await dispatchButton.count()) {
    allowExpectedConflict = true
    await dispatchButton.click()
    await page.getByText(/RX_REQUIRED/).first().waitFor({ timeout: 15000 })
  }
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-rx-gate-blocked-dispatch-error-1366',
    'Restricted H1 order — delivery dispatch refused with RX_REQUIRED (real 409, hold preserved)',
    '/orders',
    '1366x768',
    'After clicking “Dispatch delivery” on the unverified H1 order, the server refuses the transition with 409 RX_REQUIRED; the error alert is shown, the order stays Ready and the 10-base hold is preserved. This is the real Rx gate from evaluateOrderRx (the same committed-sale gate protects billing).',
  )
  await page.setViewportSize({ width: 1024, height: 768 })
  await scrollToSelector('#order-detail', -60)
  await assertNoClip('#order-detail .order-ready-input, #order-detail .order-ready-control .btn, #order-detail .orders-lines-table th:last-child, #order-detail .orders-lines-table td:last-child', 'Rx detail 1024 ready control + last column')
  await shot(
    'orders-rx-gate-blocked-dispatch-error-1024',
    'Restricted H1 order — Rx gate refusal at 1024×768 (Set ready units input + Set button fully visible)',
    '/orders',
    '1024x768',
    'The same blocked Rx gate state at 1024×768 after the responsive fix: the Available saleable column folds into the Held / ready cell, the Rx gate banner is now fully punctuated, and the “Set ready units” input + Set button are completely inside the viewport (asserted in the capture script, along with no horizontal overflow and the table’s last column).',
  )
  await page.setViewportSize({ width: 1366, height: 768 })
  // The intentional 409 console resource error can arrive a tick after the UI alert
  // renders; keep suppressing it until both Rx-gate captures are done.
  allowExpectedConflict = false

  /* ── 5. Verified Rx → dispatched delivery (gate open) ── */
  await openOrder(rxVerifiedOrder.orderNo)
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-rx-verified-dispatched-1366',
    'Restricted H1 delivery after pharmacist verification — Rx gate open, dispatched',
    '/orders',
    '1366x768',
    'SO-0006 (Demo ColdCare, Schedule H1): the linked prescription RX-CRM04-CAP-1 was verified by the pharmacist, the line and gate now show Verified / open, and the order was dispatched for delivery with its hold still reserved until billing. The timeline records the ready, Rx-link and dispatch events.',
  )

  /* ── 6. Deposit order: preview bill then complete through the UI ── */
  await openOrder(depositOrder.orderNo)
  await page.locator('#order-detail').getByRole('button', { name: /Preview bill/ }).click()
  await page.locator('#order-detail .order-quote').waitFor()
  await scrollToSelector('#order-detail .order-quote', -240)
  await shot(
    'orders-deposit-bill-preview-1366',
    'Deposit order — bill preview shows invoice total, deposit applied and cash to collect',
    '/orders',
    '1366x768',
    'SO-0003 with a ₹10.00 cash deposit receipt (CASH-DEP-1, unapplied customer advance): “Preview bill” prices the ready 1-pack Para line at ₹30.00 incl. GST, shows ₹10.00 deposit applied to this invoice and prefills ₹20.00 to collect at the counter. The deposit table shows receipt, unapplied and applied-to-order columns.',
  )
  await page.locator('#order-detail').getByRole('button', { name: 'Bill & complete' }).click()
  await page.getByText(/Invoice DEMO0001 posted for ₹30\.00 \(deposit applied ₹10\.00\)/).waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: /SO-0003 · Synthetic Deposit Caller/ }).filter({ hasText: 'Completed' }).waitFor()
  await page.waitForTimeout(600)
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-completed-with-deposit-1366',
    'Order completed — linked invoice DEMO0001, deposit applied and allocated, history preserved',
    '/orders',
    '1366x768',
    'After “Bill & complete”, one normal sales invoice (DEMO0001, ₹30.00: ₹20.00 cash + ₹10.00 deposit credit) is linked to SO-0003. The deposit now shows ₹10.00 applied to this order / ₹0.00 unapplied; the order is Completed with the invoice in Linked invoices and the full timeline (created, ready, deposit recorded, deposit applied, completed). The customer advance was allocated against the sale ledger entry.',
  )

  /* ── 7. Cancelled order: hold released, history intact ── */
  await page.getByRole('button', { name: 'Cancelled', exact: true }).click()
  await page.getByRole('button', { name: `Open order ${cancelledOrder.orderNo}`, exact: true }).waitFor()
  await openOrder(cancelledOrder.orderNo)
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-cancelled-history-1366',
    'Cancelled order — only its own hold released; cancellation reason and history kept',
    '/orders',
    '1366x768',
    'SO-0005 was readied (10 base of Demo Vitamin C held) then cancelled with reason “Caller changed their mind”: the order remains in the Cancelled filter with its line, zero held stock, cancelled timestamp/reason, a release event in the timeline and the audit trail. Cancelling released only this order’s active reservation and moved no money.',
  )

  /* ── 8. Read-only finance role: queue and detail without action controls ── */
  await signOut()
  await signIn(ACCOUNTANT.username, ACCOUNTANT.password)
  await page.goto(`${base}/orders`)
  await page.getByRole('button', { name: 'All', exact: true }).click()
  await page.getByRole('button', { name: `Open order ${depositOrder.orderNo}`, exact: true }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'orders-readonly-accountant-1366',
    'Phone & message orders — accountant read-only queue (customer.read, no order.manage)',
    '/orders',
    '1366x768',
    'Accountant (customer.read but not order.manage): the queue and filters remain visible for reconciliation, the intake action is replaced by a “Read-only for your role” pill, and the read-only note explains that taking/editing/holding/dispatching/cancelling/billing orders needs order.manage.',
  )
  await openOrder(depositOrder.orderNo)
  await scrollToSelector('#order-detail', -70)
  await shot(
    'orders-readonly-accountant-detail-1366',
    'Completed order detail — accountant read-only view (no readiness, cancel, deposit or billing controls)',
    '/orders',
    '1366x768',
    'The accountant opened completed SO-0003: caller, lines, linked invoice DEMO0001, deposit application and full history are visible, but there is no Reserve/Set-ready control, no dispatch/cancel strip, no deposit form and no Bill & complete / link-invoice controls (order.manage and payment.manage are absent).',
  )

  if (unexpectedErrors.length > 0) {
    throw new Error(`Unexpected browser errors:\n${unexpectedErrors.join('\n')}`)
  }

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
