#!/usr/bin/env node
// Capture real screenshots for FIN-06 (task-91): accounting journals, trial balance, reconciliation,
// mapping, periods and accountant export on the Reports & exports → Accounting & journals tab.
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-fin06-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-fin06-accounting.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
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
const evidence = `node scripts/capture-ui-fin06-accounting.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server, built at the capture head)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(350)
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
  await page.locator('.app-shell').waitFor({ timeout: 15000 })
}

async function signOut() {
  await page.locator('.user-chip').click()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
}

async function scrollToSelector(selector, offset = -110) {
  await page.waitForTimeout(420)
  await page.evaluate(
    ([sel, off]) => {
      const element = document.querySelector(sel)
      if (!element) return
      element.scrollIntoView({ block: 'start', inline: 'nearest' })
      window.scrollBy(0, off)
    },
    [selector, offset],
  )
  await page.waitForTimeout(300)
}

async function openAccounting() {
  await page.goto(`${base}/reports?tab=accounting`)
  await page.waitForSelector('[data-testid="report-accounting"]', { timeout: 20000 })
}

try {
  await signIn('owner', 'Owner#2026')

  /* ---------- 1. create real synthetic activity through the public API ---------- */
  const activity = await page.evaluate(async () => {
    const session = await (await fetch('/api/auth/session')).json()
    const csrf = session.csrfToken
    const post = async (path, body) => {
      const response = await fetch(`/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json().catch(() => null) }
    }
    const get = async (path) => (await fetch(`/api${path}`)).json()
    const products = await get('/products?status=active&limit=200')
    const bySku = Object.fromEntries((products.items ?? []).map((p) => [p.skuCode ?? p.sku_code ?? p.sku, p]))
    const customers = await get('/customers?limit=50')
    const customer = (customers.items ?? []).find((c) => c.name === 'Demo Customer')
    const suppliers = await get('/suppliers?limit=50')
    const supplier = (suppliers.items ?? []).find((s) => s.code === 'SUP-01')

    // Credit purchase 10 packs DEMO-PARA-500 @ ₹60, 12% GST, shipping-safe declared total.
    const purLines = [{ productId: bySku['DEMO-PARA-500'].id, batchNo: 'SCR-PUR-A', expiryDate: '2027-09-30', qtyUnits: 10, freeUnits: 0, unitCode: 'pack', ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 1200 }]
    const draft = await post('/purchases', { supplierId: supplier.id, invoiceNo: 'SCREEN/PUR/001', invoiceDate: '2026-12-22', paymentMode: 'credit', declaredTotalPaise: 67200, lines: purLines })
    const purchasePost = draft.body?.purchase?.id ? await post(`/purchases/${draft.body.purchase.id}/post`, { idempotencyKey: 'screens-pur-post-1' }) : { status: 0 }

    // Quote + sale helper.
    const sell = async (items, tendersFor, extra = {}) => {
      const quoteRes = await post('/sales/quote', { items, ...extra })
      const totalPaise = quoteRes.body?.totals?.totalPaise
      const sale = await post('/sales', { items, tenders: tendersFor(totalPaise), ...extra, idempotencyKey: `screens-sale-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` })
      return { status: sale.status, sale, totalPaise }
    }
    const cashSale = await sell(
      [{ productId: bySku['DEMO-PARA-500'].id, unitCode: 'pack', qtyUnits: 3 }],
      (total) => [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
      { roundOff: true },
    )
    const creditSale = await sell(
      [{ productId: bySku['DEMO-VITC-500'].id, unitCode: 'pack', qtyUnits: 2 }],
      (total) => [{ mode: 'credit', amountPaise: total }],
      { customerId: customer.id, roundOff: true },
    )
    // Partial cash return on the cash sale (10 base = 1 pack).
    const cashSaleId = cashSale.sale?.body?.sale?.id
    const cashLineId = cashSale.sale?.body?.lines?.[0]?.id
    const returnRes = cashSaleId && cashLineId
      ? await post(`/sales/${cashSaleId}/returns`, { items: [{ saleLineId: cashLineId, qtyBase: 10 }], reason: 'Damaged strip returned', refundMode: 'cash', idempotencyKey: 'screens-return-1' })
      : { status: 0 }

    // Real expenses: one mapped default category and one intentionally unmapped free-text category.
    const cleaning = await post('/expenses', { category: 'Cleaning', amountPaise: 12000, paidTo: 'Demo Vendor', note: 'Shop cleaning for the day', idempotencyKey: 'screens-exp-cleaning-1' })
    const unmappedExpense = await post('/expenses', { category: 'Window cleaning', amountPaise: 2500, paidTo: 'Window Works', note: 'Quarter-end window cleaning', idempotencyKey: 'screens-exp-window-1' })
    // Customer cash receipt and supplier bank payment.
    const receipt = await post('/payments', { partyType: 'customer', partyId: customer.id, amountPaise: 5000, mode: 'cash', reference: 'SCREEN-RCPT-1', idempotencyKey: 'screens-receipt-1' })
    const supplierPayment = await post('/payments', { partyType: 'supplier', partyId: supplier.id, amountPaise: 20000, mode: 'bank', reference: 'SCREEN-SUPPAY-1', idempotencyKey: 'screens-suppay-1' })

    // First posting: openings + mapped purchase/sales/return/payments/expense are journaled; the unmapped expense is skipped and reported.
    const firstPost = await post('/accounting/post', { asOf: '2026-12-22' })
    return {
      purchase: purchasePost.status,
      cashSale: cashSale.status,
      creditSale: creditSale.status,
      returnStatus: returnRes.status,
      cleaning: cleaning.status,
      unmappedExpense: unmappedExpense.status,
      receipt: receipt.status,
      supplierPayment: supplierPayment.status,
      firstPostStatus: firstPost.status,
      firstPost: firstPost.body,
    }
  })
  console.log('activity', JSON.stringify(activity))
  if (activity.firstPostStatus !== 200 || activity.cashSale !== 200 || activity.purchase !== 200) throw new Error('Could not prepare accounting activity')

  /* ---------- 2. unmapped state: flagged, export locked, mapping controls ---------- */
  await openAccounting()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'accounting-unmapped-owner-1366',
    'Reports → Accounting & journals — unmapped "Window cleaning" expense flagged, export locked',
    '/reports?tab=accounting',
    '1366x768',
    'Owner view after committing a purchase, cash + credit sales, a cash return, payments, a mapped Cleaning expense and an intentionally unmapped free-text "Window cleaning" expense, then posting journals. The mapped sources are journaled (balanced); the unmapped expense is NOT posted (no incomplete/suspense entry), a warning shows the unmapped category/amount, and export stays locked until it is mapped and posted.',
  )

  // Map through the real UI: select 5100 Cleaning & Housekeeping → Map category → Post missing journals.
  await page.getByLabel('Account for Window cleaning').selectOption('5100')
  await page.getByRole('button', { name: 'Map category' }).click()
  await page.getByText('Expense category mapped', { exact: true }).waitFor({ timeout: 15000 })
  await page.getByTestId('accounting-post-button').click()
  await page.getByText(/Posted 1 journal entry/).waitFor({ timeout: 15000 })
  await page.waitForSelector('[data-testid="accounting-export-xlsx"]', { timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))

  await shot(
    'accounting-balanced-owner-1366',
    'Reports → Accounting & journals — all sources journaled, trial balance balanced, controls reconcile, exports unlocked',
    '/reports?tab=accounting',
    '1366x768',
    'After mapping "Window cleaning" → 5100 and posting the last journal: every committed source is journaled; trial balance balanced; all control accounts reconcile to the source inventory/tax/profit reports, party ledgers and cash; export actions (Accountant workbook XLSX, journal register CSV, trial balance CSV) are unlocked; period 2026-12 is open.',
  )

  /* ---------- 3. trial balance + reconciliation ---------- */
  await scrollToSelector('[data-testid="accounting-trial-balance"]', -96)
  await shot(
    'accounting-trial-balance-1366',
    'Accounting & journals — trial balance (debit = credit) with account codes, types and net balances',
    '/reports?tab=accounting',
    '1366x768',
    'Cumulative trial balance as of 22 Dec 2026: Cash in Drawer, Bank & Digital Clearing, Accounts Receivable, Inventory, Accounts Payable, Sales Revenue, Sales Returns, COGS, mapped Cleaning expense, Rounding & Inventory Differences and Opening Balance Equity; TOTAL debits = TOTAL credits with a ₹0.00 difference and a passed per-entry integrity check.',
  )

  await scrollToSelector('[data-testid="accounting-reconciliation"]', -96)
  await shot(
    'accounting-reconciliation-1366',
    'Accounting & journals — reconciliation of every control account to source reports/ledgers',
    '/reports?tab=accounting',
    '1366x768',
    'Each GL control account compared with its authoritative source at the same date: Cash vs shift openings/cash movements/variances, AR/AP vs FIN-02 party ledgers, Inventory vs FIN-05 inventory report, input/output CGST/SGST/IGST vs FIN-04 tax register, revenue & COGS vs FIN-05 profit report, and 1060 vs failed digital tenders. Every row shows zero difference and "Reconciles"; the basis and rounding policy are stated.',
  )

  /* ---------- 4. journal register ---------- */
  await scrollToSelector('[data-testid="accounting-journals"]', -96)
  await shot(
    'accounting-journals-1366',
    'Accounting & journals — append-only journal register with expandable balanced lines and linked reversals',
    '/reports?tab=accounting',
    '1366x768',
    'Newest journal entries first (JV-…), with entry date, source type/reference, description, total, and expandable debit/credit lines per account (party snapshots where relevant). Sale returns and sale voids link back to the original sale entry; source documents remain authoritative and entries cannot be edited/deleted.',
  )

  /* ---------- 5. mapping panel (override list + add mapping) ---------- */
  await page.locator('.acct-map-list summary').click()
  await scrollToSelector('[data-testid="accounting-mappings"]', -96)
  await shot(
    'accounting-mappings-1366',
    'Accounting & journals — expense category mapping: store override for "Window cleaning" → 5100',
    '/reports?tab=accounting',
    '1366x768',
    'The mapping panel after mapping the free-text category through the UI: "Window cleaning" → 5100 Cleaning & Housekeeping is a store override; effective mappings (built-in defaults + store overrides) are visible; an owner/accountant can add another mapping. Mapping changes affect unposted expenses only — posted journals are append-only.',
  )

  /* ---------- 6. accounting periods: close then reopen (owner) ---------- */
  await page.getByTestId('accounting-close-2026-12').click()
  await page.getByText('Period 2026-12 closed', { exact: true }).first().waitFor({ timeout: 15000 })
  await scrollToSelector('[data-testid="accounting-periods"]', -96)
  await shot(
    'accounting-periods-closed-owner-1366',
    'Accounting & journals — period 2026-12 closed (owner sees Reopen; late journals blocked)',
    '/reports?tab=accounting',
    '1366x768',
    'After the owner closes the current accounting period: the periods table shows Closed, entry/debit/credit totals, 0 unposted and 0 unmapped; the header shows "Current period closed"; the closed-period frontier (closed through 2026-12) is stated, so new journals dated in 2026-12 or any earlier month are refused with PERIOD_CLOSED until reopened; the owner can reopen the latest closed period (Reopen is owner-only via store.manage; an earlier month cannot be reopened while a later period is closed).',
  )
  await page.getByTestId('accounting-reopen-2026-12').click()
  await page.getByText('Period 2026-12 reopened', { exact: true }).waitFor({ timeout: 15000 })

  /* ---------- 7. 1024×768 layout (reconciliation + trial balance) ---------- */
  await page.setViewportSize({ width: 1024, height: 768 })
  await scrollToSelector('[data-testid="accounting-trial-balance"]', -90)
  const overflow1024 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow1024) throw new Error('Accounting page overflows horizontally at 1024x768')
  await shot(
    'accounting-trial-balance-1024',
    'Accounting & journals — trial balance at 1024×768 (no horizontal page overflow)',
    '/reports?tab=accounting',
    '1024x768',
    'The trial balance and page hold 1024×768 without page-level horizontal scrolling; the capture script asserts no horizontal overflow.',
  )
  await scrollToSelector('[data-testid="accounting-reconciliation"]', -90)
  await shot(
    'accounting-reconciliation-1024',
    'Accounting & journals — reconciliation at 1024×768',
    '/reports?tab=accounting',
    '1024x768',
    'Reconciliation table at 1024×768: every control account still shows its GL/source/difference/result; no page-level horizontal overflow.',
  )
  await page.setViewportSize({ width: 1366, height: 768 })

  /* ---------- 8. accountant view: full tab + export, but no owner-only reopen ---------- */
  await signOut()
  await signIn('accountant', 'Accountant#2026')
  await openAccounting()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'accounting-accountant-1366',
    'Accounting & journals — accountant view (read, post/map/close, export; no owner-only reopen)',
    '/reports?tab=accounting',
    '1366x768',
    'Accountant (report.financial + report.export + accounting.manage, no store.manage): the Accounting & journals tab, balanced trial balance, reconciliation and export actions are available. In the periods table the accountant has Close but no Reopen control (owner-only); cashier/pharmacist/stock have no tab and get 403 from the API.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
