#!/usr/bin/env node
// Capture real screenshots for STK-01 wholesale pricing, paid/free trade schemes and keyboard
// wholesale billing (task-148, PR <N>).
//
// Usage:
//   node scripts/capture-ui-stk01-wholesale.mjs --base-url http://127.0.0.1:4323 --out docs/agent-ops/screens/pr-<N>
//
// Requires a freshly seeded demo server built from the capture head:
//   PHARMACY_PORT=4323 PHARMACY_DATA_DIR=.e2e-data/capture-stk01 PHARMACY_SEED_DEMO=1 \
//     PHARMACY_RESET_DATA=1 node dist/server.mjs
//
// Refuses to run against a store that already has sales/wholesale rules. Drives the real UI
// (owner creates a PTR rule, a 10+1 scheme and records the synthetic scheme GST policy; cashier
// adds products/paid+free lines and posts a wholesale bill; owner shows a manual override; accountant
// is read-only). The public local API is used only for extra rule/scheme states and product ids.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4323').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-stk01-wholesale.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server, built at the capture head)`
const screens = []
const unexpectedErrors = []
const COMPANY = 'Demo Labs Pvt Ltd (synthetic)'

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (e) => unexpectedErrors.push(`PAGEERROR ${e.message}`))
page.on('console', (m) => {
  // Expected API validation probes (the intentional blocked quote / 403 override checks) show up as
  // browser resource errors; those states are asserted by the flows and captured as alerts.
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
  const sales0 = await apiCall('/sales?limit=1')
  const rules0 = await apiCall('/wholesale/price-rules?limit=1')
  if (sales0.total > 0 || rules0.total > 0) throw new Error(`Refusing to capture: store already has ${sales0.total} sale(s) / ${rules0.total} wholesale rule(s). Start a fresh seeded server.`)
  const products = await apiCall('/products?status=active&limit=100')
  const vitc = products.items.find((p) => p.skuCode === 'DEMO-VITC-500')
  const syrup = products.items.find((p) => p.skuCode === 'DEMO-SYRUP-100')
  if (!vitc || !syrup) throw new Error('Seed products missing')

  /* 1. Wholesale pricing page: empty → rule form → populated rules list */
  await page.goto(`${base}/wholesale`)
  await page.getByRole('heading', { name: 'Wholesale pricing & schemes' }).waitFor()
  await page.getByText('No wholesale price rules yet.').waitFor()
  await shot('wholesale-rules-empty-1366', 'Wholesale pricing & schemes — honest empty state (no price rules yet; policy unconfigured indicator in tab)', '/wholesale', '1366x768', 'Owner on a fresh store: the STK-01 owner screen opens on Price-basis rules with an honest empty state and the precedence explanation (party > product > category > company > default; no rule blocks, never MRP fallback). The Scheme GST policy tab shows Unconfigured.')
  await page.getByRole('button', { name: 'New price rule' }).click()
  await page.getByRole('heading', { name: 'Create a price rule', exact: true }).waitFor()
  await page.locator('input[name="wrCode"]').fill('STK-VITC-PTR')
  await page.locator('input[name="wrName"]').fill('Stockist PTR — Demo Vitamin C')
  await page.locator('input[name="wrRate"]').fill('33.00')
  await page.locator('input[name="wrRateUnit"]').fill('pack')
  await page.locator('input[name="wrDiscount"]').fill('5')
  await page.locator('input[name="wrPriority"]').fill('20')
  await page.locator('select[name="wrProduct"]').selectOption(vitc.id)
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-rule-form-1366', 'Wholesale price rule form — PTR ₹33.00/pack for Demo Vitamin C, 5% trade discount, priority 20, effective 22 Dec 2026 → 22 Mar 2027', '/wholesale', '1366x768', 'Owner-only price-basis rule form: code STK-VITC-PTR, basis PTR, rate ₹33.00 per pack, 5% trade discount on paid gross, priority 20, effective from the store business date (2026-12-22) for 90 days, product Demo Vitamin C. Helper copy explains exact rate-unit→sale-unit conversion via pack/box factors + roundHalfUp, no silent MRP fallback, and deterministic precedence. The form also supports party (customer/category), product category, company (manufacturer), wholesale-rate/party-price bases and effective dates.')
  await page.getByRole('button', { name: 'Create price rule' }).click()
  await page.getByText(/Price rule STK-VITC-PTR created\./).waitFor({ timeout: 15000 })
  await page.getByRole('table', { name: 'Wholesale price rules' }).getByRole('row', { name: /Stockist PTR — Demo Vitamin C/ }).waitFor()

  // Extra rule states via the public API: company default PTR, syrup box PTR, expired and future rules.
  for (const body of [
    { code: 'STK-COMPANY-PTR', name: 'Company PTR default (pack)', basis: 'ptr', company: COMPANY, ratePaise: 3400, rateUnitCode: 'pack', priority: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' },
    { code: 'STK-SYRUP-BOX', name: 'Stockist PTR — Cough Syrup box', basis: 'ptr', productId: syrup.id, ratePaise: 3700, rateUnitCode: 'box', priority: 10, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' },
    { code: 'STK-EXPIRED', name: 'Expired stockist rate (ignored)', basis: 'wholesale_rate', productId: vitc.id, ratePaise: 3000, rateUnitCode: 'pack', priority: 99, effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30' },
    { code: 'STK-FUTURE', name: 'Future rate (not yet effective)', basis: 'party_price', productCategory: 'Wellness', ratePaise: 3100, rateUnitCode: 'pack', priority: 99, effectiveFrom: '2027-01-01', effectiveTo: '2027-01-31' },
  ]) {
    await apiCall('/wholesale/price-rules', { method: 'POST', body })
  }
  await page.goto(`${base}/wholesale`)
  await page.getByRole('table', { name: 'Wholesale price rules' }).getByRole('row', { name: /Stockist PTR — Demo Vitamin C/ }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-rules-list-1366', 'Wholesale price rules — PTR product/company rules, 5% trade discount, effective windows and Active / Expired / Scheduled states', '/wholesale', '1366x768', 'Price rules list: STK-VITC-PTR (product-specific PTR ₹33.00/pack, 5% trade discount, priority 20, Active), STK-SYRUP-BOX (box PTR ₹37.00/box), STK-COMPANY-PTR (company Demo Labs default, priority 1), STK-EXPIRED (Expired — never prices), STK-FUTURE (Scheduled — not yet effective). Each row explains scope × rate × discount × priority × validity; Active rows offer Edit/Archive; archived/expired history is retained (no delete).')
  await page.setViewportSize({ width: 1024, height: 768 })
  await assertNoPageOverflow('wholesale rules 1024')
  await shot('wholesale-rules-list-1024', 'Wholesale price rules at 1024×768 (scope, rate, state readable; no page horizontal overflow)', '/wholesale', '1024x768', 'The rules list at 1024×768 shows the rules, states and actions; the capture script asserts the page has no horizontal overflow.')
  await page.setViewportSize({ width: 1366, height: 768 })

  /* 2. Trade scheme form + list */
  await page.getByRole('tab', { name: /Paid \+ free trade schemes/ }).click()
  await page.getByText('No paid + free trade schemes yet.').waitFor()
  await page.getByRole('button', { name: 'New trade scheme' }).click()
  await page.getByRole('heading', { name: 'Create a trade scheme', exact: true }).waitFor()
  await page.locator('input[name="wsCode"]').fill('STK-PACK10+1')
  await page.locator('input[name="wsName"]').fill('Stockist 10 paid + 1 free (pack)')
  await page.locator('select[name="wsProduct"]').selectOption(vitc.id)
  await page.locator('input[name="wsPaid"]').fill('10')
  await page.locator('input[name="wsFree"]').fill('1')
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-scheme-form-1366', 'Paid + free trade scheme form — 10 paid + 1 free packs for Demo Vitamin C (explicit opt-in, whole multiples, never silent)', '/wholesale', '1366x768', 'Owner-only trade scheme form: STK-PACK10+1, 10 paid + 1 free in pack, product Demo Vitamin C, effective 22 Dec 2026 → 22 Mar 2027. Copy explains whole-multiple arithmetic (10→1, 20→2, 9→none), exact unit conversion (a box/case line may or may not be eligible; non-integral conversions are never rounded), explicit selection only, and that free units require the scheme GST policy configured.')
  await page.getByRole('button', { name: 'Create trade scheme' }).click()
  await page.getByText(/Trade scheme STK-PACK10\+1 created\./).waitFor({ timeout: 15000 })
  // Syrup box scheme for the two-product wholesale bill.
  await apiCall('/wholesale/schemes', { method: 'POST', body: { code: 'STK-BOX1+1', name: 'Stockist 1 paid + 1 free box (Cough Syrup)', productId: syrup.id, applyUnitCode: 'box', paidQtyUnits: 1, freeQtyUnits: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' } })
  await page.goto(`${base}/wholesale`)
  await page.getByRole('tab', { name: /Paid \+ free trade schemes/ }).click()
  await page.getByRole('table', { name: 'Wholesale trade schemes' }).getByRole('row', { name: /Stockist 10 paid \+ 1 free/ }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-schemes-list-1366', 'Trade schemes — 10 paid + 1 free per pack (Vitamin C) and 1 paid + 1 free per box (Cough Syrup, 12 bottles), with scope, validity and state', '/wholesale', '1366x768', 'Trade schemes list: STK-PACK10+1 (10 paid + 1 free per pack for Demo Vitamin C) and STK-BOX1+1 (1 paid + 1 free per box for Demo Cough Syrup; box = 12 bottles). Free units are never auto-applied — they require explicit scheme selection on the wholesale bill; archived schemes are explicitly ineligible.')

  /* 3. Policy: unconfigured → billing blocked → owner configures → configured */
  await page.getByRole('tab', { name: /Scheme GST policy/ }).click()
  await page.getByText('Free trade-scheme units are blocked', { exact: true }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-policy-unconfigured-1366', 'Scheme GST policy — default Unconfigured: free trade-scheme units blocked, no tax rule invented; owner record form + limits', '/wholesale', '1366x768', 'Scheme GST policy tab before configuration: explicit warning that free trade-scheme units are blocked (WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED). Copy states the application does not invent a tax rule, only the synthetic zero-value free supply option is supported (free units zero taxable value, in stock/COGS; no credit note) and that real accountant validation remains open. Owner form needs a reference + synthetic attestation; unsupported/credit-note policies stay blocked.')
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await page.goto(`${base}/billing?mode=wholesale`)
  await page.getByRole('heading', { name: 'Wholesale counter' }).waitFor()
  await shot('wholesale-billing-empty-1366', 'Wholesale counter (/billing?mode=wholesale) — explicit wholesale mode, empty state, party/prescription fields, keyboard search hint', '/billing?mode=wholesale', '1366x768', 'Cashier opens the explicit Wholesale billing tab on /billing: “Wholesale counter” with party selector, optional Rx link, keyboard-first product search (Enter adds first result; wholesale defaults to the largest sellable unit), mode tabs (Retail/Wholesale), links to price rules and an honest empty-bill state. Retail billing remains the default at /billing.')
  await page.getByLabel('Search wholesale products').fill('Demo Vitamin C')
  await page.getByRole('button', { name: 'Add Demo Vitamin C to wholesale bill' }).click()
  await page.getByTestId('wholesale-line-0').waitFor()
  await page.getByLabel('Paid qty for Demo Vitamin C').fill('10')
  await page.getByTestId('wholesale-total').filter({ hasText: '₹313.50' }).waitFor()
  const viteSchemeSelect = page.locator('select[aria-label="Scheme for Demo Vitamin C"]')
  const schemeOpt = viteSchemeSelect.locator('option', { hasText: 'STK-PACK10+1' })
  await schemeOpt.waitFor({ state: 'attached' })
  const schemeVal = await schemeOpt.getAttribute('value')
  await viteSchemeSelect.selectOption(schemeVal)
  await page.getByText(/Wholesale quote blocked/).waitFor({ timeout: 15000 })
  await scrollTo('.ops-alert, .alert, [role="alert"]', -200).catch(() => {})
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('*')].find((n) => /Wholesale quote blocked/.test(n.textContent ?? '') && (n.className ?? '').toString().includes('alert'))
    if (el) window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - 180), behavior: 'instant' })
  })
  await page.waitForTimeout(250)
  await shot('wholesale-billing-policy-blocked-1366', 'Wholesale billing — selecting an approved 10+1 scheme while the scheme GST policy is unconfigured is blocked with actionable guidance (no free units posted)', '/billing?mode=wholesale', '1366x768', 'Cashier has a wholesale line Demo Vitamin C 10 paid packs with scheme STK-PACK10+1 selected. The row visibly keeps the selection and computed free quantity — SCHEME “STK-PACK10+1 · 10+1 pack → 1 free”, “Selected (blocked) STK-PACK10+1: 10 paid + 1 free in pack”, free qty placeholder 1 / “→ 1 free pack”, PTR basis + rule STK-VITC-PTR — while the red block explains: “Wholesale quote blocked — WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED … Free trade-scheme units are blocked because the scheme GST valuation / credit-note policy is not configured. An owner must record the synthetic policy …”. The net payable is not quoted (—) and Post is disabled: no free units can be posted until the policy is recorded. Paid-only lines remain available without a scheme.')

  await signOut()
  await signIn('owner', 'Owner#2026')
  await page.goto(`${base}/wholesale`)
  await page.getByRole('tab', { name: /Scheme GST policy/ }).click()
  await page.locator('select[name="wsPolicy"]').selectOption('zero_value_free_supply')
  await page.locator('input[name="wsPolicyRef"]').fill('SYNTH-ACCT-2026-12-23')
  await page.getByLabel(/I attest this is a synthetic, configurable policy assumption/).check()
  await page.getByRole('button', { name: 'Record synthetic policy' }).click()
  await page.getByText(/Scheme GST policy recorded/).waitFor({ timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-policy-configured-1366', 'Scheme GST policy — recorded synthetic zero-value free supply policy with reference, attestation, actor/timestamp and updated Configured state', '/wholesale', '1366x768', 'Scheme GST policy recorded by the owner: zero_value_free_supply (synthetic zero-value free supply), reference SYNTH-ACCT-2026-12-23, attestation recorded with actor/timestamp, tab now Configured. Copy repeats the synthetic/no-compliance-claim limit; clearing the policy blocks free units again; unsupported policies (e.g. credit-note modes) remain refused.')

  /* 4. Cashier wholesale bill: two products, paid+free (pack 10+1, box 1+1), basis badges + totals */
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await page.goto(`${base}/billing?mode=wholesale`)
  await page.getByRole('heading', { name: 'Wholesale counter' }).waitFor()
  await page.getByLabel('Search wholesale products').fill('Demo Vitamin C')
  await page.getByRole('button', { name: 'Add Demo Vitamin C to wholesale bill' }).click()
  await page.getByTestId('wholesale-line-0').waitFor()
  await page.getByLabel('Paid qty for Demo Vitamin C').fill('10')
  await page.getByTestId('wholesale-total').filter({ hasText: '₹313.50' }).waitFor()
  const s1 = page.locator('select[aria-label="Scheme for Demo Vitamin C"]')
  await s1.locator('option', { hasText: 'STK-PACK10+1' }).waitFor({ state: 'attached' })
  await s1.selectOption(await s1.locator('option', { hasText: 'STK-PACK10+1' }).getAttribute('value'))
  await page.getByText(/Applied STK-PACK10\+1: 10 paid \+ 1 free in pack/).waitFor({ timeout: 15000 })
  await page.getByLabel('Search wholesale products').fill('Demo Cough Syrup')
  await page.getByRole('button', { name: 'Add Demo Cough Syrup to wholesale bill' }).click()
  await page.getByTestId('wholesale-line-1').waitFor()
  // Wholesale defaults to the largest sellable unit → box of 12 bottles for the syrup.
  const syrUnit = page.locator('select[aria-label="Unit for Demo Cough Syrup"]')
  if ((await syrUnit.inputValue()) !== 'box') await syrUnit.selectOption('box')
  await page.getByLabel('Paid qty for Demo Cough Syrup').fill('1')
  await page.getByTestId('wholesale-total').filter({ hasText: '₹350.50' }).waitFor({ timeout: 15000 })
  const s2 = page.locator('select[aria-label="Scheme for Demo Cough Syrup"]')
  await s2.locator('option', { hasText: 'STK-BOX1+1' }).waitFor({ state: 'attached' })
  await s2.selectOption(await s2.locator('option', { hasText: 'STK-BOX1+1' }).getAttribute('value'))
  await page.getByText(/Applied STK-BOX1\+1: 1 paid \+ 1 free in box/).waitFor({ timeout: 15000 })
  await page.getByTestId('wholesale-total').filter({ hasText: '₹350.50' }).waitFor()
  await scrollTo('[aria-label="Wholesale bill lines"]', -90)
  await shot('wholesale-billing-lines-1366', 'Wholesale billing — two products, PTR basis badges (STK-VITC-PTR, STK-SYRUP-BOX), explicit 10+1 pack and 1+1 box schemes, free units and sticky billable/free/physical/taxable/net totals', '/billing?mode=wholesale', '1366x768', 'Wholesale bill with two products: Demo Vitamin C 10 paid + 1 free pack at PTR ₹33.00/pack (rule STK-VITC-PTR, 5% trade discount) and Demo Cough Syrup 1 paid + 1 free box at PTR ₹37.00/box (rule STK-SYRUP-BOX; box = 12 bottles). Basis badges show PTR + rule code; scheme cells show the applied 10+1 / 1+1 scheme and computed free units; sticky summary shows billable qty 11, free qty 2, total physical 134 base units, taxable ₹312.95, discount ₹16.50, net payable ₹350.50 (paid value only; free units zero-value under the recorded synthetic policy). POS-11 retail offers are never applied here.')
  await page.setViewportSize({ width: 1024, height: 768 })
  await scrollTo('[aria-label="Wholesale bill lines"]', -90)
  await assertNoPageOverflow('wholesale billing 1024')
  await shot('wholesale-billing-lines-table-1024', 'Wholesale billing at 1024×768 — the paid/free line grid compresses (unit, paid qty, scheme, free qty, rate, discount, PTR basis badge/rule, line total) without page overflow', '/billing?mode=wholesale', '1024x768', 'The same two-product wholesale bill at 1024×768 with the line grid in view: the editable unit/paid-qty/scheme/free/rate/discount cells, PTR basis badges + rule codes and line totals are all visible; the table compresses responsively and the capture script asserts no page horizontal overflow.')
  await scrollTo('.wholesale-summary', -260)
  await shot('wholesale-billing-lines-1024', 'Wholesale billing at 1024×768 — sticky totals: billable 11, free 2, physical 134, taxable ₹312.95, discount ₹16.50, net payable ₹350.50, payment mode and Post action', '/billing?mode=wholesale', '1024x768', 'The same two-product wholesale bill at 1024×768 scrolled to the sticky summary: billable qty 11, free qty 2, total physical 134 base units, taxable ₹312.95 (GST ₹37.55), discount ₹16.50, net payable ₹350.50, payment mode/reference and the Post wholesale sale action all fit without page horizontal overflow.')
  await page.setViewportSize({ width: 1366, height: 768 })
  await scrollTo('.wholesale-summary', -220)
  await page.getByRole('button', { name: 'Post wholesale sale' }).click()
  const success = page.getByTestId('wholesale-sale-success')
  await success.waitFor({ timeout: 20000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-posted-1366', 'Wholesale invoice posted — immutable snapshot summary (paid/free, PTR rules + schemes, COGS incl. free, policy reference) with invoice/receipt link', '/billing?mode=wholesale', '1366x768', 'After “Post wholesale sale”: one normal posted invoice (FEFO consumed 110 VC-A + 24 SY-A base atomically; paid+free), success panel shows invoice total ₹350.50 (gross ₹367.00, discount ₹16.50, taxable ₹312.95), COGS incl. free, and the immutable basis/scheme snapshot per line: Demo Vitamin C 10 paid + 1 free · PTR (STK-VITC-PTR) · scheme STK-PACK10+1; Demo Cough Syrup 1 paid + 1 free · PTR (STK-SYRUP-BOX) · scheme STK-BOX1+1. Links to invoice/receipt and “New wholesale bill”.')


  /* 4b. Invoice detail, paid/free return UI (free ₹0) and A4 receipt (architect items 1–3; conductor screen request) */
  const postedText = await success.innerText()
  const postedInvoiceNo = /DEMO\d+/.exec(postedText)?.[0]
  if (!postedInvoiceNo) throw new Error('Could not parse posted invoice number')
  const salesList = await apiCall(`/sales?invoiceNo=${encodeURIComponent(postedInvoiceNo)}`)
  const postedSaleId = salesList.items.find((x) => x.invoice_no === postedInvoiceNo)?.id
  if (!postedSaleId) throw new Error('Posted wholesale sale not found via API')

  await page.goto(`${base}/invoices?invoice=${encodeURIComponent(postedInvoiceNo)}`)
  await page.getByTestId('returns-section').waitFor({ timeout: 15000 })
  await page.getByText('10 pack + 1 free', { exact: true }).waitFor()
  await page.getByText('100 paid + 10 free = 110 base total').waitFor()
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('section')].find((s) => s.textContent?.includes('10 pack + 1 free'))
    if (el) window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - 80), behavior: 'instant' })
  })
  await page.waitForTimeout(250)
  await shot('wholesale-invoice-detail-1366', 'Invoice detail for the wholesale invoice — paid + free lines (“10 pack + 1 free”, “100 paid + 10 free = 110 base total”), PTR badge/rule, scheme and free-units-₹0 policy', '/invoices?invoice=DEMO0001', '1366x768', 'The posted wholesale invoice opened from the success panel on Invoices & returns: Demo Vitamin C now reads “10 pack + 1 free” with “100 paid + 10 free = 110 base total” (previously only “10 pack / 110 base” — paid units presented as total), a PTR basis pill with rule STK-VITC-PTR, scheme STK-PACK10+1 and “free units ₹0 (zero_value_free_supply)”; Demo Cough Syrup reads “1 box + 1 free”, “12 paid + 12 free = 24 base total”, PTR STK-SYRUP-BOX and scheme STK-BOX1+1. Lot batches, tax and totals reconcile to the immutable invoice snapshot; the returns section below carries paid/free return controls.')
  await page.evaluate(() => {
    const form = document.querySelector('form[aria-label="Create a return"]')
    if (form) window.scrollTo({ top: Math.max(0, form.getBoundingClientRect().top + window.scrollY - 70), behavior: 'instant' })
  })
  await page.waitForTimeout(250)
  await shot('wholesale-return-form-1366', 'Wholesale return form — separate paid / free return quantities with per-kind sold/returned/returnable caps and the ₹0 free-refund rule', '/invoices?invoice=DEMO0001', '1366x768', 'The wholesale return form (Invoices & returns → Create a linked return): separate columns for Paid sold / Paid returned / Paid returnable and Free sold / Free returned / Free returnable (10 paid packs = 100 base; 1 free pack = 10 base), separate paid and free return-qty inputs, and the note “Free units: refund ₹0.00, taxable/tax reversed ₹0.00; only the original lot COGS is reversed and stock is quarantined (original invoice lot allocations). Cumulative caps are enforced separately for paid and free base units.” Refund-mode hint adds that a free-unit-only return needs neither an open shift nor a customer.')
  // Free-only return: 1 free pack (10 base) → refund ₹0.00, COGS reversed ₹0.21; no cash movement.
  await page.locator('input[aria-label="Free return quantity for Demo Vitamin C"]').fill('10')
  await page.locator('#return-reason').fill('Synthetic free-unit return — zero refund')
  await page.getByRole('button', { name: 'Create return' }).click()
  await page.getByText(/created for free units · refund ₹0\.00/).waitFor({ timeout: 15000 })
  await page.getByText('Free units · refund ₹0').first().waitFor()
  // Paid return: 2 paid packs (20 base) → refund ₹62.70 (taxable/discount/tax reversed proportionally; COGS ₹0.42).
  await page.locator('input[aria-label="Return quantity for Demo Vitamin C"]').fill('20')
  await page.locator('#return-reason').fill('Synthetic paid return — 2 packs')
  await page.getByRole('button', { name: 'Create return' }).click()
  await page.getByText(/refund ₹62\.70 by cash/).waitFor({ timeout: 15000 })
  await page.waitForTimeout(350)
  await scrollTo('[data-testid="returns-section"]', -70)
  await shot('wholesale-returns-posted-1366', 'Wholesale returns — free return refunds ₹0.00 (COGS ₹0.21 reversed, stock quarantined) and paid return refunds ₹62.70 proportionally (COGS ₹0.42), with per-kind kind pills and caps', '/invoices?invoice=DEMO0001', '1366x768', 'Returns & quarantine disposition after two returns on the wholesale invoice: (1) free return of 1 free pack = 10 base — pill “Free units · refund ₹0”, refund ₹0.00 with “₹0 — nothing was charged for free units”, COGS reversed ₹0.21, stock quarantined against the original invoice lot allocation, no cash movement/ledger row; (2) paid return of 2 paid packs = 20 base — pill “Paid units”, refund ₹62.70 cash (taxable ₹55.98, tax ₹6.72, COGS reversed ₹0.42), refund bound to the cashier’s open shift. The return form below now shows free returnable 0 (free cap exhausted, free input disabled) and paid returnable 80; same-key replays are idempotent and over-cap returns are refused.')
  // A4 receipt showing paid/free + basis/rule/scheme/policy.
  await page.goto(`${base}/api/sales/${postedSaleId}/receipt?format=a4`)
  await page.locator('.receipt').waitFor({ timeout: 15000 })
  await page.waitForTimeout(350)
  await shot('wholesale-receipt-a4-1366', 'A4 tax invoice for the wholesale sale — paid/free qty and base split, PTR basis + rule + scheme per line, and the synthetic scheme GST policy note', `/api/sales/${postedSaleId}/receipt?format=a4`, '1366x768', 'The printable A4 tax invoice (same receipt endpoint/print pipeline as retail): lines show “10 pack + 1 free” / “100 paid + 10 free = 110 base”, “Basis PTR (STK-VITC-PTR) · Scheme STK-PACK10+1 · … free units ₹0 (zero-value free supply)” and the boxed syrup line “1 box + 1 free” / “12 paid + 12 free = 24 base” / STK-SYRUP-BOX / STK-BOX1+1; the footer note records “Wholesale invoice · Paid + free trade scheme · Scheme GST policy: zero_value_free_supply · ref SYNTH-ACCT-2026-12-23 · Free units carry zero taxable value/payable and are included in physical stock/COGS (synthetic policy assumption; not tax advice).” The thermal receipt carries the same paid/free + basis/scheme text (integration-tested).')
  await page.goto(`${base}/wholesale`)
  await page.getByRole('heading', { name: 'Wholesale pricing & schemes' }).waitFor()


  /* 5. Owner manual override on a wholesale line (audited; basis badge Manual override) */
  await signOut()
  await signIn('owner', 'Owner#2026')
  await page.goto(`${base}/billing?mode=wholesale`)
  await page.getByRole('heading', { name: 'Wholesale counter' }).waitFor()
  await page.getByLabel('Search wholesale products').fill('Demo Vitamin C')
  await page.getByRole('button', { name: 'Add Demo Vitamin C to wholesale bill' }).click()
  await page.getByTestId('wholesale-line-0').waitFor()
  await page.getByLabel('Rate override for Demo Vitamin C').fill('30.00')
  await page.getByLabel('Override reason for Demo Vitamin C').fill('Owner-approved counter negotiation — ref 23 Dec')
  await page.getByTestId('wholesale-total').filter({ hasText: '₹30.00' }).waitFor({ timeout: 15000 })
  await scrollTo('[aria-label="Wholesale bill lines"]', -90)
  await shot('wholesale-billing-override-1366', 'Owner manual rate override — editable rate cell + required traceable reason, Manual override basis badge, audited (wholesale.rate_overridden)', '/billing?mode=wholesale', '1366x768', 'Owner (wholesale.override) edits the rate cell on a wholesale line to ₹30.00/pack (below the PTR ₹33.00 rule; ≤ MRP) and supplies a required rationale. The resolved basis badge switches to “Manual override” with the reason; the quote totals update to ₹30.00; the rule discount is not applied on an override. Posting would snapshot basis=manual_override, rule context, override_by and reason, and write a wholesale.rate_overridden audit event. Cashiers do not see an editable rate cell (owner-only permission).')
  await page.goto(`${base}/wholesale`)
  await page.getByRole('table', { name: 'Wholesale price rules' }).getByRole('row', { name: /Stockist PTR — Demo Vitamin C/ }).waitFor()

  /* 6. Accountant read-only */
  await signOut()
  await signIn('accountant', 'Accountant#2026')
  await page.goto(`${base}/wholesale`)
  await page.getByRole('table', { name: 'Wholesale price rules' }).getByRole('row', { name: /Stockist PTR — Demo Vitamin C/ }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('wholesale-readonly-accountant-1366', 'Wholesale pricing — accountant read-only view (catalog.read; no New/Edit/Archive controls; prices/basis auditable for reconciliation)', '/wholesale', '1366x768', 'Accountant (catalog.read, no wholesale.rule.manage): price rules, scope, basis/rate, validity and Active/Expired/Scheduled states are visible for reconciliation, with a read-only note; there is no New price rule action and no row Edit/Archive. Scheme GST policy is visible read-only. Direct POST/PATCH/PUT is refused 403 by the API (integration-tested).')

  if (unexpectedErrors.length > 0) throw new Error(`Unexpected browser errors:\n${unexpectedErrors.join('\n')}`)
  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
