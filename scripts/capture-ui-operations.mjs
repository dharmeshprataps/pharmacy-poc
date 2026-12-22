#!/usr/bin/env node
// Capture real screenshots of the connected operational screens for conductor
// review: catalogue, inventory, customers/requests, reorder (shortage book,
// proposals, purchase orders), expiry/claims and suppliers.
//
// Usage:
//   node scripts/capture-ui-operations.mjs --base-url http://127.0.0.1:4340 --out docs/agent-ops/screens/pr-<N>
//
// Run against a freshly seeded demo workspace, for example:
//   PHARMACY_PORT=4340 PHARMACY_DATA_DIR=.e2e-data/screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//
// The script logs in as the synthetic demo owner and cashier (documented in
// README.md). It creates a small amount of synthetic operational data through
// the real local APIs (a customer, a customer request + linked shortage, a
// manual shortage, and a draft purchase order) so the lists are not all empty.
// Supplier returns stay empty: the seeded lots are opening stock with no posted
// source purchase, and supplier returns require one. The empty state is real.
// The add-medicine/add-customer/request forms are filled for the screenshot but
// are NOT submitted, so no extra records are created by those captures.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4340').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-000')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-operations.mjs --base-url ${base} --out ${outDir}`

const browser = await chromium.launch()
const screens = []

function nowIso() {
  return new Date().toISOString()
}

async function newPage(width, height) {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
  return { context, page }
}

async function shot(page, { id, title, route, viewport, notes }) {
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: nowIso(), evidence, notes })
  console.log('captured', `${id}.png`)
}

async function login(page, username, password) {
  await page.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ }).waitFor()
}

/**
 * Create the synthetic operational fixtures through the real local APIs using
 * the signed-in owner session (cookie + CSRF token). Idempotent for reruns:
 * existing fixtures are reused instead of duplicated.
 */
async function seedOperationalFixtures(page) {
  return page.evaluate(async () => {
    const session = await (await fetch('/api/auth/session')).json()
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken }
    const get = async (url) => (await fetch(url)).json()
    const post = async (url, body) => {
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
      const payload = await response.json()
      if (!response.ok) throw new Error(`POST ${url} failed (${response.status}): ${JSON.stringify(payload)}`)
      return payload
    }

    const customers = await get('/api/customers?limit=200')
    let customer = customers.items.find((item) => item.phone === '9000000777')
    if (!customer) {
      customer = await post('/api/customers', {
        name: 'Synthetic Capture Customer',
        phone: '9000000777',
        type: 'individual',
        address: '7 Capture Lane, Pune',
        creditLimitPaise: 200000,
      })
    }

    const findProduct = async (sku) => {
      const result = await get(`/api/products?status=active&limit=20&q=${encodeURIComponent(sku)}`)
      return result.items.find((item) => item.skuCode === sku)
    }
    const para = await findProduct('DEMO-PARA-500')
    const azith = await findProduct('DEMO-AZITH-500')
    const syrup = await findProduct('DEMO-SYRUP-100')
    if (!para || !azith || !syrup) throw new Error('The demo seed products were not found; is this a seeded demo workspace?')

    const requests = await get('/api/customer-requests?limit=200')
    if (!requests.items.some((item) => item.customerPhone === '9000000777')) {
      await post('/api/customer-requests', {
        customerId: customer.id,
        productId: para.id,
        qtyBase: 10,
        notes: 'Synthetic capture request — caller will collect',
        createShortage: true,
      })
    }

    const shortages = await get('/api/shortages?limit=200')
    if (!shortages.items.some((item) => item.productId === azith.id && item.status === 'open' && item.reason === 'Synthetic shelf gap')) {
      await post('/api/shortages', { productId: azith.id, qtyBase: 3, reason: 'Synthetic shelf gap', source: 'manual' })
    }

    const existingOrders = await get('/api/purchase-orders?limit=200')
    if (existingOrders.total === 0) {
      const suppliers = await get('/api/suppliers?active=true&q=Demo%20Distributors')
      const supplier = suppliers.items.find((item) => item.code === 'SUP-01')
      if (!supplier) throw new Error('Demo supplier SUP-01 was not found')
      await post('/api/purchase-orders', {
        supplierId: supplier.id,
        expectedDate: '2027-01-10',
        notes: 'Synthetic capture purchase order',
        lines: [{ productId: syrup.id, qtyBase: 24, unitCostPaise: 650 }],
      })
    }

    const orders = await get('/api/purchase-orders?limit=20')
    return { orderNo: orders.items[0]?.orderNo ?? null, customerName: customer.name }
  })
}

try {
  // ---- Owner, 1366×768: the main operational screens ----------------------
  const owner = await newPage(1366, 768)
  const page = owner.page
  await login(page, 'owner', 'Owner#2026')
  const fixtures = await seedOperationalFixtures(page)
  if (!fixtures.orderNo) throw new Error('No purchase order was available for capture')

  // Catalogue list, record, add form and empty search.
  await page.goto(`${base}/catalogue`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Medicine catalogue', exact: true }).waitFor()
  await page.getByRole('table', { name: 'Medicine catalogue' }).waitFor()
  await shot(page, {
    id: 'catalogue-1366',
    title: 'Catalogue — product master with live stock context',
    route: '/catalogue',
    viewport: '1366x768',
    notes: 'Seeded demo medicines with real saleable quantities, lot counts, nearest expiry, classification and GST. The unverified-classification notice comes from the catalogue API.',
  })

  await page.getByRole('button', { name: 'View Demo Para 500 record' }).click()
  await page.getByRole('region', { name: 'Medicine record' }).getByRole('heading', { name: 'Demo Para 500', exact: true }).waitFor()
  await shot(page, {
    id: 'catalogue-detail-1366',
    title: 'Catalogue — medicine record with classification and lot stock',
    route: '/catalogue',
    viewport: '1366x768',
    notes: 'Product detail opened from the list: classification rule, stock summary and the two real lots (DP500-A, DP500-B).',
  })
  await page.getByRole('region', { name: 'Medicine record' }).getByRole('button', { name: 'Close record' }).click()

  await page.getByRole('button', { name: 'Add medicine', exact: true }).click()
  await page.getByRole('region', { name: 'Add medicine' }).getByRole('heading', { name: 'Add a medicine variant' }).waitFor()
  await page.locator('input[name="skuCode"]').fill('SYN-CAPTURE-500')
  await page.locator('input[name="name"]').fill('Synthetic Capture Paracetamol')
  await page.locator('input[name="strength"]').fill('500 mg')
  await page.locator('input[name="dosageForm"]').fill('Tablet')
  await page.locator('input[name="packLabel"]').fill('Strip of 10 tablets')
  await page.locator('input[name="hsn"]').fill('30049099')
  await page.locator('input[name="category"]').fill('Analgesic')
  await page.locator('input[name="defaultRack"]').fill('Z-01')
  await shot(page, {
    id: 'catalogue-create-1366',
    title: 'Catalogue — add medicine form (filled, not submitted)',
    route: '/catalogue',
    viewport: '1366x768',
    notes: 'Minimal product-master create form: SKU, name, pack hierarchy, HSN/GST and classification schedule. Synthetic values shown; the capture does not submit it.',
  })
  await page.getByRole('button', { name: 'Close form', exact: true }).click()

  await page.getByRole('searchbox', { name: 'Search medicines' }).fill('ZZZ-NOT-A-MEDICINE')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByText('No medicines match this search.').waitFor()
  await shot(page, {
    id: 'catalogue-empty-1366',
    title: 'Catalogue — honest empty search state',
    route: '/catalogue',
    viewport: '1366x768',
    notes: 'A real empty result from /api/products for a term that matches nothing; no fabricated fallback rows.',
  })
  await page.getByRole('button', { name: 'Clear search' }).click()

  // Inventory.
  await page.goto(`${base}/inventory`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Inventory & lots', exact: true }).waitFor()
  await page.getByRole('table', { name: 'Stock lots' }).waitFor()
  await shot(page, {
    id: 'inventory-1366',
    title: 'Inventory — ledger totals, state filter and lot balances',
    route: '/inventory',
    viewport: '1366x768',
    notes: 'Summary cards from /api/inventory/summary and lot rows from /api/inventory/lots with state chips, expiry countdown against the business date, rack and value.',
  })

  // Customers and requests.
  await page.goto(`${base}/customers`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Customers & requests', exact: true }).waitFor()
  await page.getByRole('table', { name: 'Customers' }).waitFor()
  await shot(page, {
    id: 'customers-1366',
    title: 'Customers — customer book with credit context',
    route: '/customers',
    viewport: '1366x768',
    notes: 'Seeded demo customers plus the synthetic capture customer created through /api/customers. Credit limit and outstanding come from the customer ledger.',
  })

  await page.getByRole('button', { name: 'Add customer', exact: true }).click()
  await page.getByRole('region', { name: 'Add customer' }).waitFor()
  await page.locator('input[name="customerName"]').fill('Synthetic Capture Walk-in')
  await page.locator('input[name="customerPhone"]').fill('9000000778')
  await page.locator('input[name="creditLimit"]').fill('1000')
  await shot(page, {
    id: 'customers-add-1366',
    title: 'Customers — add customer form (filled, not submitted)',
    route: '/customers',
    viewport: '1366x768',
    notes: 'Customer add form with inline validation and duplicate-phone protection on the server. Synthetic values shown; not submitted.',
  })
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()

  await page.getByRole('tab', { name: /Customer requests/ }).click()
  await page.getByRole('table', { name: 'Customer requests' }).waitFor()
  await shot(page, {
    id: 'customer-requests-1366',
    title: 'Customers — request queue linked to the shortage book',
    route: '/customers',
    viewport: '1366x768',
    notes: 'The synthetic request created through /api/customer-requests (status waiting, 10 tablets of Demo Para 500) also opened a linked shortage in the same transaction.',
  })

  await page.getByRole('button', { name: 'Add request', exact: true }).click()
  await page.getByRole('region', { name: 'Add customer request' }).waitFor()
  await page.locator('select[name="requestCustomer"]').selectOption({ label: 'Synthetic Capture Customer' })
  await page.locator('select[name="requestProduct"]').selectOption({ label: 'Demo Para 500 — DEMO-PARA-500' })
  await page.locator('input[name="requestQty"]').fill('5')
  await page.locator('textarea[name="requestNotes"]').fill('Synthetic capture request form — not submitted')
  await shot(page, {
    id: 'customer-request-add-1366',
    title: 'Customers — record request form (filled, not submitted)',
    route: '/customers',
    viewport: '1366x768',
    notes: 'Request form: optional saved customer, medicine picker from the catalogue API, base-unit quantity, notes and the “add to shortage book” toggle. Not submitted.',
  })
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()

  // Reorder: shortage book, proposals, purchase orders and detail.
  await page.goto(`${base}/reorder`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Short book & purchase orders', exact: true }).waitFor()
  await page.getByRole('table', { name: 'Shortage entries' }).waitFor()
  await shot(page, {
    id: 'reorder-shortages-1366',
    title: 'Reorder — shortage book grouped by medicine with source entries',
    route: '/reorder',
    viewport: '1366x768',
    notes: 'Synthetic capture data: one shortage created by the customer request (10 tablets Demo Para 500, linked to the waiting request) and one manual shortage (3 tablets Demo Azith 500).',
  })

  await page.getByRole('tab', { name: 'Reorder proposals' }).click()
  await page.getByRole('table', { name: 'Reorder proposals' }).waitFor()
  await shot(page, {
    id: 'reorder-proposals-1366',
    title: 'Reorder — transparent replenishment proposals',
    route: '/reorder',
    viewport: '1366x768',
    notes: 'Proposals calculated from the last 30 days of demand, saleable stock, inbound orders, lead time, safety stock and policy target. Open shortages are shown separately as a demand signal.',
  })

  await page.getByRole('tab', { name: 'Purchase orders' }).click()
  await page.getByRole('table', { name: 'Purchase orders' }).waitFor()
  await shot(page, {
    id: 'reorder-purchase-orders-1366',
    title: 'Reorder — purchase order list (read-only)',
    route: '/reorder',
    viewport: '1366x768',
    notes: 'Read-only in this slice. The synthetic draft order was created through the real /api/purchase-orders endpoint by the capture script; no purchase-order create UI is claimed.',
  })

  await page.getByRole('button', { name: `View purchase order ${fixtures.orderNo}` }).click()
  await page.getByRole('region', { name: 'Purchase order detail' }).getByRole('heading', { name: fixtures.orderNo, exact: true }).waitFor()
  await shot(page, {
    id: 'reorder-purchase-order-detail-1366',
    title: 'Reorder — purchase order detail with lines and totals (read-only)',
    route: '/reorder',
    viewport: '1366x768',
    notes: `Order ${fixtures.orderNo}: Demo Distributors, 24 bottles of Demo Cough Syrup at ₹6.50, expected value ₹156.00, status draft.`,
  })

  // Expiry queue and supplier returns.
  await page.goto(`${base}/expiry`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Expiry & supplier returns', exact: true }).waitFor()
  await page.getByRole('table', { name: 'Expiry action queue' }).waitFor()
  await shot(page, {
    id: 'expiry-queue-1366',
    title: 'Expiry — 90-day action queue with buckets, return deadlines and values',
    route: '/expiry',
    viewport: '1366x768',
    notes: 'Two lots in the default 90-day window: the 30-day lot past its supplier return deadline, and the 68-day Demo Para 500 lot still inside the 45-day return window. Days are counted from the store business date 22 Dec 2026.',
  })

  // Scroll to the action queue itself so the per-lot deadlines and values are visible too.
  await page.evaluate(() => {
    const table = document.querySelector('.ops-table')
    if (table) window.scrollTo(0, table.getBoundingClientRect().top + window.scrollY - 84)
  })
  await shot(page, {
    id: 'expiry-queue-rows-1366',
    title: 'Expiry — action queue rows with return deadlines and recoverable value',
    route: '/expiry',
    viewport: '1366x768',
    notes: 'The same 90-day queue scrolled to the action table: the 30-day lot is past its return deadline (no recoverable value) and Demo Para 500 is inside its supplier return window (₹2.16 recoverable).',
  })
  await page.evaluate(() => window.scrollTo(0, 0))

  await page.getByRole('tab', { name: /Supplier returns & claims/ }).click()
  await page.getByText('No supplier returns yet.').waitFor()
  await shot(page, {
    id: 'expiry-returns-1366',
    title: 'Expiry — supplier returns & claims read-only empty state',
    route: '/expiry',
    viewport: '1366x768',
    notes: 'Honest empty state: the seeded lots are opening stock with no posted source purchase, and supplier returns require one. Return/claim creation is outside this read-only slice.',
  })

  // Suppliers.
  await page.goto(`${base}/suppliers`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Suppliers & payables', exact: true }).waitFor()
  await page.getByRole('table', { name: 'Suppliers' }).waitFor()
  await shot(page, {
    id: 'suppliers-1366',
    title: 'Suppliers — supplier master with terms and return-window verification',
    route: '/suppliers',
    viewport: '1366x768',
    notes: 'Read-only supplier list from /api/suppliers: licence details, payment terms, lead time, return window and verified/unverified return terms.',
  })
  await owner.context.close()

  // ---- Least privilege: cashier, 1366×768 --------------------------------
  const cashier = await newPage(1366, 768)
  await login(cashier.page, 'cashier', 'Cashier#2026')
  await cashier.page.goto(`${base}/catalogue`, { waitUntil: 'networkidle' })
  await cashier.page.getByRole('heading', { name: 'Medicine catalogue', exact: true }).waitFor()
  await cashier.page.getByRole('table', { name: 'Medicine catalogue' }).waitFor()
  await shot(cashier.page, {
    id: 'cashier-catalogue-1366',
    title: 'Catalogue — cashier read-only view',
    route: '/catalogue',
    viewport: '1366x768',
    notes: 'Cashier has catalog.read but not catalog.manage: the add-medicine action is absent and an explicit read-only note is shown.',
  })
  await cashier.page.goto(`${base}/reorder`, { waitUntil: 'networkidle' })
  await cashier.page.getByRole('heading', { name: 'Short book & purchase orders', exact: true }).waitFor()
  await cashier.page.getByRole('table', { name: 'Shortage entries' }).waitFor()
  await shot(cashier.page, {
    id: 'cashier-reorder-1366',
    title: 'Reorder — cashier sees the shortage book only',
    route: '/reorder',
    viewport: '1366x768',
    notes: 'Cashier holds shortage.manage only: the shortage book and add-shortage action are available, while reorder proposals and purchase orders are hidden with an honest explanation.',
  })
  await cashier.context.close()

  // ---- Retryable API error state, 1366×768 --------------------------------
  const errorRun = await newPage(1366, 768)
  await login(errorRun.page, 'owner', 'Owner#2026')
  let failOnce = true
  await errorRun.page.route(/\/api\/products\?/, async (route) => {
    if (failOnce) {
      failOnce = false
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'SYNTHETIC_CAPTURE_FAILURE', message: 'The local catalogue service is temporarily unavailable.' } }),
      })
    } else {
      await route.continue()
    }
  })
  await errorRun.page.goto(`${base}/catalogue`, { waitUntil: 'networkidle' })
  await errorRun.page.getByRole('heading', { name: 'Medicine catalogue', exact: true }).waitFor()
  await errorRun.page.getByText('This data could not be loaded from the local server').waitFor()
  await shot(errorRun.page, {
    id: 'catalogue-error-1366',
    title: 'Catalogue — honest API error with retry',
    route: '/catalogue',
    viewport: '1366x768',
    notes: 'The catalogue request was failed once by the capture harness (HTTP 500 with a real error envelope): the screen shows the server message and a Try again action, and renders no stale or fake rows. Automated E2E covers the successful retry.',
  })
  await errorRun.context.close()

  // ---- 1024×768 layout checks --------------------------------------------
  const small = await newPage(1024, 768)
  const sp = small.page
  await login(sp, 'owner', 'Owner#2026')

  await sp.goto(`${base}/catalogue`, { waitUntil: 'networkidle' })
  await sp.getByRole('heading', { name: 'Medicine catalogue', exact: true }).waitFor()
  await sp.getByRole('table', { name: 'Medicine catalogue' }).waitFor()
  await shot(sp, { id: 'catalogue-1024', title: 'Catalogue at 1024×768', route: '/catalogue', viewport: '1024x768', notes: '1024×768 layout check: header, toolbar, stat/table regions stay within the viewport; the table scrolls inside its own wrapper.' })

  await sp.goto(`${base}/inventory`, { waitUntil: 'networkidle' })
  await sp.getByRole('heading', { name: 'Inventory & lots', exact: true }).waitFor()
  await sp.getByRole('table', { name: 'Stock lots' }).waitFor()
  await shot(sp, { id: 'inventory-1024', title: 'Inventory at 1024×768', route: '/inventory', viewport: '1024x768', notes: '1024×768 layout check: summary cards wrap to two columns; filters and lot table remain usable.' })

  await sp.goto(`${base}/customers`, { waitUntil: 'networkidle' })
  await sp.getByRole('heading', { name: 'Customers & requests', exact: true }).waitFor()
  await sp.getByRole('table', { name: 'Customers' }).waitFor()
  await shot(sp, { id: 'customers-1024', title: 'Customers at 1024×768', route: '/customers', viewport: '1024x768', notes: '1024×768 layout check.' })

  await sp.getByRole('tab', { name: /Customer requests/ }).click()
  await sp.getByRole('table', { name: 'Customer requests' }).waitFor()
  await shot(sp, { id: 'customer-requests-1024', title: 'Customers — request queue at 1024×768', route: '/customers', viewport: '1024x768', notes: '1024×768 layout check: tabs, search and request table.' })

  await sp.goto(`${base}/reorder`, { waitUntil: 'networkidle' })
  await sp.getByRole('heading', { name: 'Short book & purchase orders', exact: true }).waitFor()
  await sp.getByRole('table', { name: 'Shortage entries' }).waitFor()
  await shot(sp, { id: 'reorder-shortages-1024', title: 'Reorder — shortage book at 1024×768', route: '/reorder', viewport: '1024x768', notes: '1024×768 layout check: tabs, summary strip and both shortage tables.' })

  await sp.getByRole('tab', { name: 'Reorder proposals' }).click()
  await sp.getByRole('table', { name: 'Reorder proposals' }).waitFor()
  await shot(sp, { id: 'reorder-proposals-1024', title: 'Reorder — proposals at 1024×768', route: '/reorder', viewport: '1024x768', notes: '1024×768 layout check: the wide proposal table scrolls inside its wrapper without page overflow.' })

  await sp.goto(`${base}/expiry`, { waitUntil: 'networkidle' })
  await sp.getByRole('heading', { name: 'Expiry & supplier returns', exact: true }).waitFor()
  await sp.getByRole('table', { name: 'Expiry action queue' }).waitFor()
  await shot(sp, { id: 'expiry-queue-1024', title: 'Expiry — action queue at 1024×768', route: '/expiry', viewport: '1024x768', notes: '1024×768 layout check: window chips, summary cards and bucket strip.' })

  await sp.goto(`${base}/suppliers`, { waitUntil: 'networkidle' })
  await sp.getByRole('heading', { name: 'Suppliers & payables', exact: true }).waitFor()
  await sp.getByRole('table', { name: 'Suppliers' }).waitFor()
  await shot(sp, { id: 'suppliers-1024', title: 'Suppliers at 1024×768', route: '/suppliers', viewport: '1024x768', notes: '1024×768 layout check.' })
  await small.context.close()
} finally {
  await browser.close()
}

writeFileSync(join(outDir, 'screens.json'), `${JSON.stringify({ screens }, null, 2)}\n`)
console.log(`Captured ${screens.length} screens. Evidence command: ${evidence}`)
console.log(`Next: node scripts/agent-screens.mjs manifest --pr <PR> --dir ${outDir} --head <capture-commit>`)
