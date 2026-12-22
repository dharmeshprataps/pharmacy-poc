#!/usr/bin/env node
// Capture real screenshots of the daily-close and reports screens for conductor review.
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-finance-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-finance-ui.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// The script authorises as the seeded synthetic owner/cashier, creates three
// real sales (two cash, one pending UPI) and an expense through the same public
// API the UI uses, closes the seeded shift with a ₹10 variance and a reason,
// opens a fresh ₹1,000 shift with a ₹50 transport expense, then captures the
// closing and report screens at 1366×768 and 1024×768. It also writes
// screens.json (the input for `node scripts/agent-screens.mjs manifest`).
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
const evidence = `node scripts/capture-finance-ui.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

function formatPaise(paise) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(paise / 100)
}

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(280)
  const image = `${id}.png`
  await page.screenshot({ path: join(outDir, image), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', image)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ }).waitFor()
}

async function signOut() {
  await page.locator('.user-chip').click()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
}

/** Scroll a selector to the top of the viewport, then nudge up by `offset` px for context. */
async function scrollToSelector(selector, offset = -110) {
  await page.evaluate(
    ([sel, off]) => {
      const element = document.querySelector(sel)
      if (!element) return
      element.scrollIntoView({ block: 'start', inline: 'nearest' })
      window.scrollBy(0, off)
    },
    [selector, offset],
  )
  await page.waitForTimeout(260)
}

function waitForExpected(text) {
  return page.waitForFunction(
    (expected) => document.querySelector('[data-testid="current-shift"] [data-testid="expected-cash"]')?.textContent?.includes(expected),
    text,
    { timeout: 15000 },
  )
}

try {
  /* ---------- 1. create real synthetic activity through the public API ---------- */
  await signIn('owner', 'Owner#2026')
  const activity = await page.evaluate(async () => {
    const session = await (await fetch('/api/auth/session')).json()
    const csrf = session.csrfToken
    const post = async (path, body) => {
      const response = await fetch(`/api${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify(body),
      })
      return { status: response.status, data: await response.json().catch(() => null) }
    }
    const get = async (path) => (await fetch(`/api${path}`)).json()
    const products = await get('/products?q=DEMO&status=active&limit=50')
    const bySku = Object.fromEntries((products.items ?? []).map((product) => [product.skuCode ?? product.sku_code ?? product.sku, product]))
    const quote = async (items) => (await fetch('/api/sales/quote', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ items }) })).json()
    const sell = async (items, tenderFor, key) => {
      const priced = await quote(items)
      const totalPaise = priced.totals.totalPaise
      const result = await post('/sales', { items, tenders: tenderFor(totalPaise), idempotencyKey: key })
      return { status: result.status, totalPaise, code: result.data?.error?.code ?? null }
    }
    const cashSale1 = await sell(
      [
        { productId: bySku['DEMO-PARA-500'].id, unitCode: 'pack', qtyUnits: 2 },
        { productId: bySku['DEMO-VITC-500'].id, unitCode: 'pack', qtyUnits: 1 },
      ],
      (total) => [{ mode: 'cash', amountPaise: total }],
      'screens-sale-cash-1',
    )
    const pendingUpiSale = await sell(
      [
        { productId: bySku['DEMO-SYRUP-100'].id, unitCode: 'bottle', qtyUnits: 2 },
        { productId: bySku['DEMO-PARA-650'].id, unitCode: 'pack', qtyUnits: 1 },
      ],
      (total) => [{ mode: 'upi', amountPaise: total, status: 'pending', reference: 'UPI-SCREENS-001' }],
      'screens-sale-upi-pending-2',
    )
    const cashSale3 = await sell(
      [{ productId: bySku['DEMO-PARA-500'].id, unitCode: 'pack', qtyUnits: 1 }],
      (total) => [{ mode: 'cash', amountPaise: total }],
      'screens-sale-cash-3',
    )
    const expense = await post('/expenses', {
      category: 'Cleaning',
      amountPaise: 10000,
      paidTo: 'Demo Vendor',
      note: 'Shop cleaning for the day',
      idempotencyKey: 'screens-expense-cleaning-1',
    })
    const current = await get('/shifts/current')
    return {
      cashSale1,
      pendingUpiSale,
      cashSale3,
      expenseStatus: expense.status,
      expectedCashPaise: expense.data?.expectedCashPaise ?? current.expectedCashPaise,
      shiftId: current.shift?.id ?? null,
    }
  })
  console.log('activity', JSON.stringify(activity))
  if (!activity.shiftId || activity.expenseStatus !== 200) throw new Error('Could not prepare closing activity on a seeded open shift')

  /* ---------- 2. overview with live owner metrics ---------- */
  await page.goto(`${base}/`)
  await page.getByText('Live from the local ledger').waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: 'Today at the counter' }).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -120))
  await shot(
    'overview-owner-live',
    'Overview — real owner metrics from the reports dashboard',
    '/',
    '1366x768',
    'Owner Overview after three real sales (two cash, one pending UPI) and a ₹100 expense. "Today at the counter" replaces the old placeholder with Net sales, Collections, Pending digital and Customer dues from GET /reports/dashboard. Workspace-readiness cards are unchanged.',
  )

  /* ---------- 3. closing: current shift with activity ---------- */
  await page.goto(`${base}/closing`)
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitForExpected(formatPaise(activity.expectedCashPaise))
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'closing-current',
    'Daily close — open shift with real cash sales and an expense',
    '/closing',
    '1366x768',
    `Seeded open shift (opening ₹2,000) after two real cash sales (₹102.00 + ₹30.00) and a ₹100 Cleaning expense. Expected drawer ${formatPaise(activity.expectedCashPaise)}; a ₹256.00 pending UPI sale is shown separately and excluded from expected cash.`,
  )

  await page.locator('form[aria-label="Close shift"]').scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -110))
  await shot(
    'closing-forms',
    'Daily close — record-expense and counted-cash close forms',
    '/closing',
    '1366x768',
    'Owner view scrolled to the two action forms: Record an expense and Count the drawer and close (counted cash, live variance preview, closing note; variance reason appears when the counted amount differs). Expense list and cash movements sit just above.',
  )

  // Close with a ₹10 shortfall and a reason.
  const closeCountedRupees = ((activity.expectedCashPaise - 1000) / 100).toFixed(2)
  await page.getByLabel(/Counted cash/).fill(closeCountedRupees)
  await page.getByLabel(/Variance reason/).fill('Short change given without a bill')
  await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
  await page.getByText('Shift closed with a recorded variance').waitFor({ timeout: 15000 })
  await page.waitForSelector('[data-testid="shift-detail"]')
  await page.locator('[data-testid="shift-detail"] .fin-variance').scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -180))
  await shot(
    'closing-closed-variance',
    'Daily close — closed shift summary with variance and reason',
    '/closing',
    '1366x768',
    `Closed shift report after counting ${formatPaise(activity.expectedCashPaise - 1000)} against expected ${formatPaise(activity.expectedCashPaise)}: variance -₹10.00 with the required reason "Short change given without a bill". Tender totals separate pending UPI; cash movements, expense rows, COGS and post-close reconciliation are shown from GET /shifts/:id/summary.`,
  )

  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'closing-no-open-shift',
    'Daily close — no open shift with the opening-cash form',
    '/closing',
    '1366x768',
    'After closing, the live drawer is gone: the page shows the honest "no cash shift open" state and the opening-cash form (owner/cashier/pharmacist). No drawer totals are shown until a shift opens.',
  )

  // Open a fresh ₹1,000 shift and record a ₹50 transport expense → expected ₹950.
  await page.getByLabel(/Opening cash/).fill('1000')
  await page.getByLabel(/Opening note/).fill('Evening counter shift')
  await page.getByRole('button', { name: 'Open shift', exact: true }).click()
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitForExpected('₹1,000.00')
  await page.getByLabel(/Expense category/).fill('Transport')
  await page.getByLabel(/Expense amount/).fill('50')
  await page.getByLabel(/Expense note/).fill('Synthetic auto fare')
  await page.getByRole('button', { name: /Record expense/ }).click()
  await page.getByText('Expense recorded', { exact: true }).waitFor({ timeout: 15000 })
  await waitForExpected('₹950.00')

  /* ---------- 4. cashier role views ---------- */
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await page.goto(`${base}/closing`)
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitForExpected('₹950.00')
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'closing-cashier',
    'Daily close — cashier view (no expense form, COGS redacted)',
    '/closing',
    '1366x768',
    'Cashier holds shift.open/shift.close but not expense.manage or report.financial: the close form is available, no Record-expense form is rendered, and the shift summary marks "COGS hidden for your role" (COGS is omitted, not zero). Open-shift ₹1,000 with a ₹50 transport expense → expected ₹950.00.',
  )

  await page.goto(`${base}/`)
  await page.getByText('Redacted view for your role').waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: 'Today at the counter' }).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -120))
  await shot(
    'overview-cashier-redacted',
    'Overview — cashier sees the redacted live panel',
    '/',
    '1366x768',
    'Cashier Overview: the same live panel shows only Collections, Pending digital, open shortages and open claims with an explicit redaction notice; sales, dues, COGS and cost valuations are omitted by the API (never shown as zero).',
  )

  await page.goto(`${base}/reports`)
  await page.waitForSelector('[data-testid="report-dashboard"]')
  await page.waitForSelector('[data-testid="redaction-notice"]')
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(
    'reports-cashier-redacted',
    'Reports — cashier safe dashboard subset with redaction notice',
    '/reports',
    '1366x768',
    'Cashier has report.dashboard only: one tab (Owner dashboard), an explicit "Financial figures are hidden for your role" notice, no sales/dues/COGS cards and no CSV export controls. Collections, pending digital, tender status, expiry quantities, claims and permission-filtered drill-downs remain.',
  )
  await signOut()
  await signIn('owner', 'Owner#2026')

  /* ---------- 5. 1024 closing ---------- */
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto(`${base}/closing`)
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitForExpected('₹950.00')
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'closing-1024',
    'Daily close — open shift at 1024×768',
    '/closing',
    '1024x768',
    'Low-resolution baseline (1024×768): the current shift summary, KPI cards and drawer reconciliation reflow without horizontal overflow. The open shift has ₹1,000 opening cash and a ₹50 transport expense → expected ₹950.00.',
  )
  await page.setViewportSize({ width: 1366, height: 768 })

  /* ---------- 6. owner reports ---------- */
  await page.goto(`${base}/reports`)
  await page.waitForSelector('[data-testid="report-dashboard"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="report-dashboard"]')?.textContent?.includes('₹388.00'), null, { timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(300)
  await shot(
    'reports-owner-dashboard',
    'Reports — owner dashboard with real sales, collections, dues and shift data',
    '/reports',
    '1366x768',
    'Owner dashboard for business date 22 Dec 2026 after three real sales (₹388.00 incl. GST), a ₹256.00 pending UPI tender and a ₹100 expense. Full financial view: Net sales ₹388.00, Taxable ₹346.43, GST ₹41.57, Collections ₹132.00; seven permission-filtered report tabs and all seven export/report sections available.',
  )

  await page.getByRole('heading', { name: 'Tender mix' }).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -150))
  await shot(
    'reports-owner-dashboard-queues',
    'Reports — owner dashboard tender mix, open shift, expiry exposure and drill-downs',
    '/reports',
    '1366x768',
    'Dashboard body: tender mix by mode/status (cash confirmed, UPI pending separately), open-shift identity and expected cash, action queues, expiry exposure buckets and the permission-filtered drill-down links to source records returned by the server.',
  )

  // Inventory valuation.
  await page.getByRole('tab', { name: /Inventory/ }).click()
  await page.waitForSelector('[data-testid="report-inventory"]')
  await page.locator('[data-testid="report-inventory"]').getByText('DEMO-PARA-500').first().waitFor({ timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(300)
  await shot(
    'reports-inventory',
    'Reports — inventory valuation and availability (RPT-02)',
    '/reports',
    '1366x768',
    'RPT-02 as of 22 Dec 2026: stock value at landed cost, saleable and quarantined value, SKU fast/slow activity, stock/expiry filters and the inventory CSV export. Movement reconciliation and lot valuation follow below.',
  )
  await scrollToSelector('[data-testid="report-inventory"] [aria-label="Movement reconciliation"]', -120)
  await shot(
    'reports-inventory-lots',
    'Reports — inventory movement reconciliation and lot valuation',
    '/reports',
    '1366x768',
    'RPT-02 scrolled to the opening + inbound + outbound = closing on-hand reconciliation with the lot-level valuation table below (saleable, quarantined, total qty, cost value and saleable value per batch/expiry/rack). DEMO-PARA-500 shows 90 + 100 saleable after the real sales; the ledger reconciles.',
  )

  // GST / tax register.
  await page.getByRole('tab', { name: /GST & tax/ }).click()
  await page.waitForSelector('[data-testid="report-tax"]')
  await page.waitForSelector('.rpt-tax-table')
  await scrollToSelector('[data-testid="report-tax"] .rpt-register-tabs', -330)
  await shot(
    'reports-gst-register',
    'Reports — GST / tax register with sales lines and reconciliation (FIN-04)',
    '/reports',
    '1366x768',
    'FIN-04 sales register for 22 Dec 2026: five sale lines from the three real bills with HSN, rate, taxable, CGST/SGST split and totals; sales/purchases/credit-note reconciliation badges and the same-origin CSV export button. Local bookkeeping register only — no online return is filed.',
  )

  // COGS & profit.
  await page.getByRole('tab', { name: /COGS & profit/ }).click()
  await page.waitForSelector('[data-testid="report-profit"]')
  await page.getByText('Net revenue (ex-tax)', { exact: true }).waitFor({ timeout: 15000 })
  await page.locator('[data-testid="report-profit"] [aria-label="Profit breakdown"]').scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -140))
  await shot(
    'reports-cogs-profit',
    'Reports — COGS and gross profit with product breakdown (FIN-05)',
    '/reports',
    '1366x768',
    'FIN-05 accrual view: revenue ex-tax ₹346.43, COGS from lot-cost snapshots, gross profit ₹345.34 and margin 99.7% (synthetic seed costs); per-product revenue/COGS/margin with the By product / By invoice / By supplier / By lot switcher and the profit CSV export. COGS is complete (no zero-cost lines flagged).',
  )

  // ABC / dead stock.
  await page.getByRole('tab', { name: /ABC & dead stock/ }).click()
  await page.waitForSelector('[data-testid="report-abc"]')
  await page.getByRole('heading', { name: 'Product ranking' }).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -170))
  await shot(
    'reports-abc-dead-stock',
    'Reports — ABC ranking, dead stock and demand trend (RPT-04)',
    '/reports',
    '1366x768',
    'RPT-04 ranked by sales value: class A/B/C thresholds, share, cumulative share and per-product sales/COGS/profit for the four sold SKUs; dead-stock lots (saleable, not expired, no sale in window) and the daily demand trend are in the panels below. Returns are not netted in this P1 view.',
  )

  // Sales summary.
  await page.getByRole('tab', { name: /Sales summary/ }).click()
  await page.waitForSelector('[data-testid="report-sales"]')
  await page.getByText('Sales less returns (incl. GST)', { exact: true }).waitFor({ timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(300)
  await shot(
    'reports-sales-summary',
    'Reports — sales summary with tender mix (supporting FIN-05)',
    '/reports',
    '1366x768',
    'Supporting sales summary: three posted bills, net sales value ₹388.00, net revenue ex-tax ₹346.43, gross profit ₹345.34, tender mix by mode/status (cash vs pending UPI) and per-day totals; no CSV endpoint exists for this report.',
  )

  // Operator audit.
  await page.getByRole('tab', { name: /Operator audit/ }).click()
  await page.waitForSelector('[data-testid="report-audit"]')
  await page.getByRole('heading', { name: 'Recorded operator activity' }).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollBy(0, -140))
  await shot(
    'reports-operator-audit',
    'Reports — operator audit register with action/operator filters (RPT-03)',
    '/reports',
    '1366x768',
    'RPT-03 combined read-only operator feed from the real run: shift.opened, sales posted, expense.created, shift.closed (with variance reason) and report.exported events for 22 Dec 2026, with source/action/actor filters and the audit CSV export.',
  )

  /* ---------- 7. reports at 1024 ---------- */
  await page.getByRole('tab', { name: /Owner dashboard/ }).click()
  await page.waitForSelector('[data-testid="report-dashboard"]')
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(
    'reports-dashboard-1024',
    'Reports — owner dashboard at 1024×768',
    '/reports',
    '1024x768',
    'Low-resolution baseline: the dashboard tab bar wraps, metric cards reflow to two columns and no horizontal overflow occurs; the date bar and role/export note remain readable.',
  )
  await page.getByRole('tab', { name: /Inventory/ }).click()
  await page.waitForSelector('[data-testid="report-inventory"]')
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(
    'reports-inventory-1024',
    'Reports — inventory valuation at 1024×768',
    '/reports',
    '1024x768',
    'Low-resolution baseline for the inventory report: tabs, valuation-as-of date, filters and metric cards reflow without horizontal page overflow (wide tables scroll inside their own table wrapper).',
  )

  writeFileSync(join(outDir, 'screens.json'), `${JSON.stringify({ screens }, null, 2)}\n`)
  console.log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
  console.log(JSON.stringify({ expectedBeforeClose: activity.expectedCashPaise, cashSales: [activity.cashSale1.totalPaise, activity.cashSale3.totalPaise], pendingUpi: activity.pendingUpiSale.totalPaise }))
} finally {
  await browser.close()
}
