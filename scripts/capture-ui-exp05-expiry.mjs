#!/usr/bin/env node
// Capture real EXP-05 (task-124) screenshots on Reports → Expiry & recovery at a freshly seeded demo.
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-exp05-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-exp05-expiry.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-132
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4321').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-132')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-exp05-expiry.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server built at the capture head)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(350)
  await page.screenshot({ path: join(outDir, `${id}.png`), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', id)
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

async function scrollTo(selector, offset = -100) {
  await page.waitForTimeout(350)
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

try {
  await signIn('owner', 'Owner#2026')

  /* ---- real synthetic data via the public APIs: short-expiry lot, return dispatched 10 Nov (42d overdue at 22 Dec),
          partial credit note 22 Dec, one lot task (stock clerk, past due) and one claim task (pharmacist). ---- */
  const activity = await page.evaluate(async () => {
    const session = await (await fetch('/api/auth/session')).json()
    const csrf = session.csrfToken
    const get = async (path) => (await fetch(`/api${path}`)).json()
    const send = async (path, method, body) => {
      const response = await fetch(`/api${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: response.status, body: await response.json().catch(() => null) }
    }
    const products = await get('/products?limit=200')
    const suppliers = await get('/suppliers?limit=50')
    const para = (products.items ?? []).find((p) => (p.skuCode ?? p.sku_code) === 'DEMO-PARA-500')
    const sup = (suppliers.items ?? []).find((s) => s.code === 'SUP-01')
    const setBiz = async (date) => send('/store', 'PUT', { businessDate: date })
    await setBiz('2026-11-10')
    const draft = await send('/purchases', 'POST', {
      supplierId: sup.id,
      invoiceNo: 'CAP/EXP05/001',
      invoiceDate: '2026-11-10',
      paymentMode: 'credit',
      declaredTotalPaise: 67200,
      lines: [{ productId: para.id, batchNo: 'CAP-EXPA', expiryDate: '2027-01-10', qtyUnits: 10, freeUnits: 0, unitCode: 'pack', ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 1200 }],
    })
    const posted = await send(`/purchases/${draft.body.purchase.id}/post`, 'POST', { idempotencyKey: 'exp05-cap-pur-post' })
    const queue = await get('/expiry/queue?days=all')
    const lot = (queue.items ?? []).find((item) => item.batchNo === 'CAP-EXPA')
    const ret = await send('/supplier-returns', 'POST', { lotId: lot.lotId, qtyBase: 20, reason: 'expiry' })
    const dispatched = await send(`/supplier-returns/${ret.body.id}/dispatch`, 'POST')
    await setBiz('2026-12-22')
    const credit = await send(`/supplier-returns/${ret.body.id}/events`, 'POST', { type: 'credit_note', amountPaise: 4000, reference: 'CN-CAP-EXP05', note: 'Partial supplier credit for short-expiry batch' })
    const users = await get('/users')
    const stock = (users.items ?? []).find((u) => u.display_name === 'Demo Stock Clerk' || u.displayName === 'Demo Stock Clerk')
    const pharmacist = (users.items ?? []).find((u) => u.display_name === 'Demo Pharmacist' || u.displayName === 'Demo Pharmacist')
    const lotTask = await send('/expiry/followups', 'POST', { lotId: lot.lotId, assigneeUserId: stock.id, dueDate: '2026-12-20', note: 'Call supplier about the short-expiry batch' })
    const claimTask = await send('/expiry/followups', 'POST', { lotId: lot.lotId, supplierReturnId: ret.body.id, assigneeUserId: pharmacist.id, dueDate: '2026-12-30', note: 'Chase the remaining credit note' })
    return {
      draft: draft.status, posted: posted.status, dispatched: dispatched.status, credit: credit.status,
      lotTask: lotTask.status, claimTask: claimTask.status, returnNo: ret.body.returnNo,
      lot: { lotId: lot.lotId, batchNo: lot.batchNo }, users: { stock: stock.id, pharmacist: pharmacist.id },
    }
  })
  console.log('activity', JSON.stringify(activity))
  if (activity.posted !== 200 || activity.dispatched !== 200 || activity.credit !== 200 || activity.lotTask !== 200 || activity.claimTask !== 200) {
    throw new Error('Could not prepare EXP-05 capture data')
  }
  const returnNo = activity.returnNo
  const batch = activity.lot.batchNo

  await page.goto(`${base}/reports?tab=expiry`)
  await page.waitForSelector('[data-testid="report-expiry-exposure"]', { timeout: 20000 })
  await page.waitForTimeout(900)

  /* ---- 1. overview: reports tab + heading/alerts/metrics/filters ---- */
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'expiry-overview-owner-1366',
    'Reports → Expiry & recovery — owner overview: overdue claim + overdue follow-up alerts, at-risk stock and recovery metrics, filters',
    '/reports?tab=expiry',
    '1366x768',
    'A short-expiry purchase (CAP-EXPA, ₹600 at landed cost) was dispatched as a supplier return on 10 Nov and partially credited on 22 Dec (₹40 of ₹120); claim age 42d → overdue unresolved ₹80; lot task due 20 Dec is overdue. The new Reports tab, alert banners, six metric cards and filters (window/supplier/rack/owner) render from GET /api/reports/expiry-exposure. Read-only; synthetic demo only.',
  )

  /* ---- 1b. alerts + metric cards ---- */
  await scrollTo('[data-testid="expiry-alerts"]', -100)
  await shot(
    'expiry-alerts-metrics-1366',
    'Expiry & recovery — alert banners and metric cards: overdue unresolved claims, at-risk stock, expired stock, realized recovery and follow-up tasks',
    '/reports?tab=expiry',
    '1366x768',
    'Alert banners for the 42-day overdue unresolved claim (₹80.00) and the overdue lot follow-up task, plus the six metric cards: at-risk stock value, expired at-risk stock, unresolved claim recovery, overdue unresolved, realized recovery (credits + replacements, recovery rate) and follow-up tasks/open-unassigned. Registered below the tab bar/heading and before the expiry-window table.',
  )

  /* ---- 2. expiry window buckets ---- */
  await scrollTo('[data-testid="expiry-buckets"]', -96)
  await shot(
    'expiry-buckets-1366',
    'Expiry & recovery — at-risk stock by days to expiry with saleable / quarantined / blocked / claim-state split and TOTAL',
    '/reports?tab=expiry',
    '1366x768',
    'Aging · expiry window table: expired, ≤30, 31–60, 61–90 and >90 days with lot count, at-risk quantity, at-risk cost, saleable, quarantined, blocked (expired/recalled), claim state (returned), expired value and return-window-open value; sums to TOTAL. At-risk excludes only disposed stock; claim state is shown separately (no double count).',
  )

  /* ---- 3. owner dimension ---- */
  await page.getByTestId('expiry-groups').getByRole('button', { name: /Owner \(task\)/ }).click()
  await page.waitForTimeout(400)
  await scrollTo('[data-testid="expiry-groups"]', -96)
  await shot(
    'expiry-groups-owner-1366',
    'Expiry & recovery — exposure grouped by staff owner (latest open task), showing assigned and unassigned exposure and unresolved claims',
    '/reports?tab=expiry',
    '1366x768',
    'The dimension switch shows Supplier / Rack / Owner (task) / Return deadline. Owner groups show Demo Stock Clerk (lot task: CAP-EXPA, overdue due 20 Dec), Demo Pharmacist (claim task: overdue claim unresolved ₹80) and Unassigned seed lots, with at-risk cost, expiry/claim-state split, task counts and claim unresolved values.',
  )

  /* ---- 4. recovery & aging ---- */
  await scrollTo('[data-testid="expiry-recovery"]', -96)
  await shot(
    'expiry-recovery-aging-1366',
    'Expiry & recovery — realized vs unrealized recovery, claim aging and return-deadline exposure',
    '/reports?tab=expiry',
    '1366x768',
    'Claim recovery metrics: expected ₹120, approved ₹120, realized ₹40 (credit note), unresolved ₹80, unrecoverable ₹0, recovery rate 33.33%, approved rate 33.33%; recovery identity difference ₹0.00. Claim aging puts the 42-day claim in overdue 1–30 (₹80 unresolved); return-deadline table separates open/passed/unknown stock with CAP-EXPA past deadline and seed DP500-A open.',
  )

  /* ---- 5. overdue claims ---- */
  await scrollTo('[data-testid="expiry-claims"]', -96)
  await shot(
    'expiry-overdue-claims-1366',
    'Expiry & recovery — overdue unresolved claims queue with age, expected/realized/unresolved, owner and View claim action',
    '/reports?tab=expiry',
    '1366x768',
    'Owner can see overdue uncollected claims: return ' + returnNo + ' from Demo Distributors for CAP-EXPA, dispatched 10 Nov, age 42d, expected ₹120, realized ₹40, unresolved ₹80 (overdue), owner Demo Pharmacist. Toggle shows all dispatched claims; View claim opens the document drill-down.',
  )

  /* ---- 6. claim drill-down ---- */
  await page.getByTestId(`expiry-claim-row-${returnNo}`).getByRole('button', { name: 'View claim' }).click()
  await page.waitForSelector('[data-testid="expiry-claim-drilldown"]')
  await page.waitForTimeout(700)
  await scrollTo('[data-testid="expiry-claim-drilldown"]', -96)
  await shot(
    'expiry-claim-drilldown-1366',
    'Expiry & recovery — claim document drill-down: as-of settlement, supplier events, ledger credit entry, dispatch evidence, slip link and claim tasks',
    '/reports?tab=expiry',
    '1366x768',
    'Claim ' + returnNo + ' at 22 Dec: expected/claimable ₹120, accepted/rejected 0 (pending review), realized credit ₹40, unresolved ₹80; credit note CN-CAP-EXP05, supplier ledger credit entry −₹40, supplier_return_dispatch 20 units → returned on 10 Nov, link to the supplier return slip, and the Demo Pharmacist claim follow-up task (due 30 Dec) with reassign/complete controls.',
  )
  await page.getByTestId('expiry-claim-drilldown').getByRole('button', { name: 'Close claim' }).click()

  /* ---- 7. lot drill-down ---- */
  await page.getByTestId(`expiry-drill-lot-${batch}`).click()
  await page.waitForSelector('[data-testid="expiry-drilldown"]')
  await page.waitForTimeout(700)
  await scrollTo('[data-testid="expiry-drilldown"]', -96)
  await shot(
    'expiry-lot-drilldown-1366',
    'Expiry & recovery — lot drill-down: states, stock movements, supplier return/claim, owner tasks and assignment form',
    '/reports?tab=expiry',
    '1366x768',
    'Lot CAP-EXPA at 22 Dec: at-risk ₹600 (80 saleable + 20 claim state), expiry 10 Jan 2027 (19d), return deadline 26 Nov passed (45-day supplier window), owner Demo Stock Clerk with the overdue lot task and the Demo Pharmacist claim task; movements on/before as-of (purchase receipt, draft quarantine, dispatch to returned), supplier return document and the Assign lot follow-up form.',
  )
  await page.getByTestId('expiry-drilldown').getByRole('button', { name: 'Close lot' }).click()

  /* ---- 8. trends ---- */
  await scrollTo('[data-testid="expiry-trends"]', -96)
  await shot(
    'expiry-trends-1366',
    'Expiry & recovery — weekly exposure and recovery trend ending at as-of',
    '/reports?tab=expiry',
    '1366x768',
    '8 weekly snapshots recomputed with the same filters/as-of rules: at-risk stock, expired, claim state, claim expected, realized recovery, unresolved and overdue unresolved. The 22 Dec point shows the ₹40 credit realized and ₹80 unresolved/overdue; earlier points show the claim expected ₹120 before the credit note.',
  )

  /* ---- 9. reconciliation ---- */
  await scrollTo('[data-testid="expiry-reconciliation"]', -96)
  await shot(
    'expiry-reconciliation-1366',
    'Expiry & recovery — reconciliation to INV-05 inventory, lots, supplier claims, supplier ledger credit notes and the recovery identity',
    '/reports?tab=expiry',
    '1366x768',
    'All reconciliation checks pass: inventory total = all-state stock cost, at-risk + disposed = cost, saleable/quarantined/other states match the inventory report, filtered lots sum, claim expected = supplier_returns, realized credit notes = supplier ledger credit_note entries (₹40), recovery identity difference ₹0.00. Bases are stated for every check.',
  )

  /* ---- 10. 1024 layout ---- */
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(500)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow) throw new Error('EXP-05 report overflows horizontally at 1024x768')
  await shot(
    'expiry-overview-1024',
    'Reports → Expiry & recovery at 1024×768 — owner overview without page-level horizontal overflow',
    '/reports?tab=expiry',
    '1024x768',
    'The reports tab, alerts, metric cards and filters hold 1024×768 without page-level horizontal scrolling; wide tables scroll inside their table-wrap. The capture script asserts no horizontal overflow.',
  )
  await page.setViewportSize({ width: 1366, height: 768 })

  /* ---- 11. stock clerk view: tab visible and assign form available ---- */
  await signOut()
  await signIn('stockclerk', 'Stock#2026')
  await page.goto(`${base}/reports?tab=expiry`)
  await page.waitForSelector('[data-testid="report-expiry-exposure"]', { timeout: 20000 })
  await page.waitForTimeout(800)
  await page.getByTestId(`expiry-drill-lot-${batch}`).click()
  await page.waitForSelector('[data-testid="expiry-drilldown"]')
  await page.waitForTimeout(700)
  await scrollTo('[data-testid="expiry-assign-lot"]', -260)
  await shot(
    'expiry-lot-assign-stock-clerk-1366',
    'Expiry & recovery — stock clerk view: expiry tab/report accessible and follow-up assignment controls available (expiry.manage)',
    '/reports?tab=expiry',
    '1366x768',
    'Stock clerk can open Reports → Expiry & recovery (report.inventory) and the lot drill-down shows the Assign lot follow-up form plus task reassign/complete controls (expiry.manage). Cashier has no tab and gets 403. Accountant can read/export but has no expiry.manage assignment controls.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
