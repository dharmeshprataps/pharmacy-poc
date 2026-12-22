#!/usr/bin/env node
// Capture real screenshots for the cross-module chemist UX follow-up (task-52 / SYS-02 #72).
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-finance-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-chemist-ux.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// The script signs in as the seeded synthetic owner/cashier and drives the same
// public APIs the UI uses: three sales (two cash, one pending UPI), a cleaning
// and a transport expense, the stale expected-cash close race, a keyboard-only
// counter sale, a keyboard-only draft entry, catalogue rows, expiry window and
// the shortage form. Captures cover 1366x768, 1024x768 and the 125% scaling
// equivalent 1093x614, and it writes screens.json for agent-screens.mjs manifest.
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
// Optional comma-separated screen-id allow-list (used by the PR109 follow-up / task-61 to recapture only
// the screens touched by a polish change). The whole journey still runs so data/states are real.
const only = new Set((arg('only', '') ?? '').split(',').map((value) => value.trim()).filter(Boolean))
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-chemist-ux.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 })
const formatPaise = (paise) => inr.format(paise / 100)

async function shot(id, title, route, viewport, notes) {
  if (only.size > 0 && !only.has(id)) return
  await page.waitForTimeout(260)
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

async function waitExpected(text) {
  await page.waitForFunction(
    (expected) => document.querySelector('[data-testid="current-shift"] [data-testid="expected-cash"]')?.textContent?.includes(expected),
    text,
    { timeout: 15000 },
  )
}

async function captureScreenAtThreeSizes({ idBase, title, route, notes, readySelector, prepare }) {
  for (const [width, height] of [[1366, 768], [1024, 768], [1093, 614]]) {
    const suffix = width === 1366 ? '1366' : width === 1024 ? '1024' : '125pct-1093x614'
    await page.setViewportSize({ width, height })
    await page.goto(`${base}${route}`)
    if (readySelector) await page.waitForSelector(readySelector)
    if (prepare) await prepare()
    await shot(`${idBase}-${suffix}`, `${title} — ${width === 1093 ? '125% equivalent (1093×614)' : `${width}×${height}`}`, route, `${width}x${height}`, notes)
  }
  await page.setViewportSize({ width: 1366, height: 768 })
}

try {
  /* ---------- 1. start-of-day Overview (honest zeros) + activity ---------- */
  await signIn('owner', 'Owner#2026')
  await page.goto(`${base}/`)
  await page.waitForSelector('.ov-card')
  await page.waitForTimeout(400)
  await shot(
    'overview-owner-start-of-day-1366',
    'Overview — start of day before any sales (honest zero/empty state)',
    '/',
    '1366x768',
    'Compact actionable owner Overview before any activity: the readiness banner/illustration and readiness cards are gone; live cards show honest ₹0.00 / 0 values from GET /reports/dashboard (no fabricated figures), quick actions first, and the “No shift open” state.',
  )

  const activity = await page.evaluate(async () => {
    const session = await (await fetch('/api/auth/session')).json()
    const csrf = session.csrfToken
    const post = async (path, body) => {
      const response = await fetch(`/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) })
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
    const cash1 = await sell(
      [{ productId: bySku['DEMO-PARA-500'].id, unitCode: 'pack', qtyUnits: 2 }, { productId: bySku['DEMO-VITC-500'].id, unitCode: 'pack', qtyUnits: 1 }],
      (total) => [{ mode: 'cash', amountPaise: total }],
      'ux-screens-sale-cash-1',
    )
    const upi = await sell(
      [{ productId: bySku['DEMO-SYRUP-100'].id, unitCode: 'bottle', qtyUnits: 2 }, { productId: bySku['DEMO-PARA-650'].id, unitCode: 'pack', qtyUnits: 1 }],
      (total) => [{ mode: 'upi', amountPaise: total, status: 'pending', reference: 'UPI-UX-001' }],
      'ux-screens-sale-upi-2',
    )
    const cash3 = await sell([{ productId: bySku['DEMO-PARA-500'].id, unitCode: 'pack', qtyUnits: 1 }], (total) => [{ mode: 'cash', amountPaise: total }], 'ux-screens-sale-cash-3')
    const expense = await post('/expenses', { category: 'Cleaning', amountPaise: 10000, paidTo: 'Demo Vendor', note: 'Shop cleaning for the day', idempotencyKey: 'ux-screens-expense-cleaning' })
    const current = await get('/shifts/current')
    return {
      cash1,
      upi,
      cash3,
      expenseStatus: expense.status,
      expectedCashPaise: expense.data?.expectedCashPaise ?? current.expectedCashPaise,
      shiftId: current.shift?.id ?? null,
    }
  })
  console.log('activity', JSON.stringify(activity))
  if (!activity.shiftId) throw new Error('No seeded open shift — run against a fresh seeded demo DB')

  /* ---------- 2. Overview (populated) at 1366 / 1024 / 1093x614 ---------- */
  await captureScreenAtThreeSizes({
    idBase: 'overview-owner',
    title: 'Overview — compact actionable owner overview',
    route: '/',
    readySelector: '[data-testid="ov-card-sales"]',
    notes:
      'Owner Overview after three real sales (₹388.00 incl. GST; ₹132.00 confirmed cash, ₹256.00 pending UPI) and a ₹100 Cleaning expense. All 8 live cards sit above the fold at 1024×768 and at the 125% equivalent (1093×614); the oversized readiness banner/cards are removed. At 1093 the topbar keeps the full store name “Demo Chemist & Wellness” (the decorative BUSINESS DAY eyebrow folds away up to 1120px, so the added nav/guide buttons and user chip no longer truncate it). Each card is a button that opens its filtered source (sales → /reports?tab=sales, expiry → /expiry?window=30, shift → /closing, shortages → /reorder). Quick actions come first: New bill, Medicine lookup, Receive stock, Shortage book, Expiry review, Daily close.',
  })

  // Collapsed navigation (persisted, icon rail + accessible names/tooltips).
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${base}/`)
  await page.waitForSelector('.ov-card')
  await page.getByRole('button', { name: 'Collapse navigation' }).click()
  await page.waitForSelector('.app-shell.shell-compact')
  await page.waitForTimeout(250)
  await shot(
    'nav-collapsed-1366',
    'Compact navigation rail — collapsed sidebar (persisted, labels as tooltips/accessible names)',
    '/',
    '1366x768',
    'Sidebar collapsed via the topbar toggle (also Alt+Shift+M): a 76px icon rail gives the working area more width; nav links keep accessible names and title tooltips; the state persists in localStorage across reloads.',
  )
  await page.getByRole('button', { name: 'Expand navigation' }).click()

  // Keyboard shortcut guide dialog.
  await page.getByRole('button', { name: 'Keyboard shortcuts' }).click()
  await page.getByTestId('shortcut-guide').waitFor()
  await page.waitForTimeout(250)
  await shot(
    'shortcut-guide-1366',
    'Published keyboard shortcut guide (Alt+Shift+K or ?)',
    '/',
    '1366x768',
    'Shortcut guide opened from the topbar keyboard button (also ? or Alt+Shift+K). Documents the global Alt+Shift navigation combos, / search focus, Arrow/Home/End table-row navigation, Enter/Ctrl+Enter posting and daily-close keys, and the no-double-post / no-scanner-required rules. Focus is trapped in the dialog and Escape closes it, returning focus to the opener.',
  )
  await page.keyboard.press('Escape')

  /* ---------- 3. Daily close: guided close bar + stale expected-cash race ---------- */
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${base}/closing`)
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitExpected(formatPaise(activity.expectedCashPaise))
  await page.evaluate(() => window.scrollTo(0, 0))
  await captureScreenAtThreeSizes({
    idBase: 'closing-guided',
    title: 'Daily close — guided close bar with expected cash, counted cash, always-visible variance reason',
    route: '/closing',
    readySelector: '[data-testid="current-shift"]',
    notes: `Open shift after real cash sales + a ₹100 Cleaning expense. The close bar is at the top of the current-shift panel (above the fold at 1366, 1024 and 1093×614): expected ${formatPaise(activity.expectedCashPaise)}, counted-cash input (autofocused), variance preview, always-visible variance reason, and the one primary Close action. Counted value stays on validation/server errors.`,
    prepare: async () => {
      await waitExpected(formatPaise(activity.expectedCashPaise))
      await page.evaluate(() => window.scrollTo(0, 0))
    },
  })

  // Stale expected-cash race: another operator records an expense after the page loaded.
  await page.goto(`${base}/closing`)
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitExpected(formatPaise(activity.expectedCashPaise))
  await page.getByLabel(/Counted cash/).waitFor()
  const staleRupees = (activity.expectedCashPaise / 100).toFixed(2)
  const freshExpected = activity.expectedCashPaise - 10000
  await apiCall('/expenses', {
    method: 'POST',
    body: { category: 'Transport', amountPaise: 10000, note: 'Recorded while the close page was open', idempotencyKey: 'ux-screens-expense-race' },
  })
  await page.getByLabel(/Counted cash/).focus()
  await page.keyboard.type(staleRupees)
  await page.keyboard.press('Enter')
  await page.waitForFunction((expected) => document.querySelector('[data-testid="close-expected"]')?.textContent?.includes(expected), formatPaise(freshExpected), { timeout: 15000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
  await shot(
    'closing-variance-refresh-1366',
    'Daily close — stale expected cash refreshed by the server; counted cash and reason kept',
    '/closing',
    '1366x768',
    `After the page loaded, a ₹100 Transport expense changed the drawer. Entering the OLD expected ${formatPaise(activity.expectedCashPaise)} and pressing Enter made the server answer VARIANCE_REASON_REQUIRED: the expected amount refreshed to ${formatPaise(freshExpected)}, the counted value ${staleRupees} is kept, the variance preview shows +₹100.00, focus moved to the always-visible reason field, and the error explains the server's expected/counted/variance. Adding a reason and pressing Enter then closes with the recorded variance.`,
  )

  await page.getByLabel(/Variance reason/).fill('Short change given without a bill')
  await page.keyboard.press('Enter')
  await page.getByText('Shift closed with a recorded variance').waitFor({ timeout: 15000 })
  await page.waitForSelector('[data-testid="shift-detail"]')
  // Follow the notice's "View closed-shift summary" jump: it scrolls the loaded summary into view and focuses its section.
  await page.getByRole('button', { name: /View closed-shift summary/ }).click()
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'shift-detail', null, { timeout: 10000 })
  await page.waitForTimeout(400)
  await shot(
    'closing-closed-variance-1366',
    'Daily close — closed shift summary with recorded variance, reason and tender totals',
    '/closing',
    '1366x768',
    'Closed shift summary after the stale-race close, reached via the notice’s “View closed-shift summary” jump: it scrolls the loaded summary into view and focuses the section (View summary in Recent shifts does the same). Server expected ₹1,932.00, counted ₹2,032.00, variance +₹100.00 with the reason; tender totals separate pending UPI; cash movements, expense rows, COGS and post-close reconciliation are shown from GET /shifts/:id/summary.',
  )
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(250)
  await shot(
    'closing-no-open-shift-1366',
    'Daily close — no open shift after close; opening-cash form autofocused',
    '/closing',
    '1366x768',
    'After the close the page shows the honest “no cash shift open” state with the opening-cash form (autofocus on opening cash; Enter opens the next shift). The notice now states where the result really is (“Its closed summary is open below the Recent shifts list”), repeats the recorded variance reason inline, and offers a “View closed-shift summary” jump that scrolls/focuses the summary section; the notice no longer claims the summary is shown directly below.',
  )

  // Open the next shift by keyboard only. (The jump above moved focus to the summary, so return to the
  // opening-cash field explicitly; a plain close leaves focus there via autofocus.)
  await page.getByLabel(/Opening cash/).waitFor()
  await page.getByLabel(/Opening cash/).focus()
  await page.keyboard.type('1000')
  await page.keyboard.press('Enter')
  await page.waitForSelector('[data-testid="current-shift"]')
  await waitExpected('₹1,000.00')

  /* ---------- 4. Cashier: counter billing keyboard lookup + checkout ---------- */
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await page.waitForSelector('input[aria-label="Search products"]')
  await page.waitForTimeout(350)
  if (!page.url().endsWith('/billing')) throw new Error(`Cashier did not land in counter billing: ${page.url()}`)
  await page.keyboard.type('Demo Para 500')
  await page.getByTestId('product-result').filter({ hasText: 'Demo Para 500' }).first().waitFor({ timeout: 15000 })
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(300)
  await shot(
    'billing-keyboard-lookup-1366',
    'Counter billing — keyboard search and highlighted result (Arrow keys, Enter adds)',
    '/billing',
    '1366x768',
    'Cashier lands in the permitted counter billing workspace after sign-in. The medicine search is autofocused; `/` returns to it. Typing “Demo Para 500” and pressing ArrowDown highlights the first result (focus ring + teal highlight); Enter adds it, clears the search and keeps focus in the search box. The auto-filled cash tender and the Ctrl/⌘+Enter post action follow.',
  )
  await page.keyboard.press('Enter')
  await page.getByTestId('cart-line').filter({ hasText: 'Demo Para 500' }).waitFor()
  await page.getByTestId('bill-total').waitFor()
  await page.waitForTimeout(500)
  await page.keyboard.press('Control+Enter')
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('sale-success').waitFor({ timeout: 15000 })
  await page.waitForTimeout(350)
  await shot(
    'billing-keyboard-posted-1366',
    'Counter billing — keyboard-only sale posted (Ctrl/⌘+Enter), single post',
    '/billing',
    '1366x768',
    'The keyboard-only checkout completed without a pointer: `/`/autofocus search, typed query, ArrowDown + Enter added Demo Para 500 (1 pack, ₹30.00), auto-filled cash tender, Ctrl+Enter posted. Ctrl+Enter was pressed twice in quick succession and the synchronous in-flight guard allowed exactly one sale (verified in the E2E by API count before/after).',
  )

  await captureScreenAtThreeSizes({
    idBase: 'billing',
    title: 'Counter billing — primary workspace',
    route: '/billing',
    readySelector: 'input[aria-label="Search products"]',
    notes:
      'Counter billing at 1366×768, 1024×768 and the 125% equivalent (1093×614): no page-level horizontal overflow, search autofocused, dense cart/tender tables scroll inside their own regions and the primary Post action remains reachable. Measured by the E2E layout journey.',
  })

  // Cashier Overview stays redacted.
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${base}/`)
  await page.waitForSelector('.ov-card')
  await page.waitForTimeout(350)
  await shot(
    'overview-cashier-redacted-1366',
    'Overview — cashier safe operational subset with redaction notice (no financial cards)',
    '/',
    '1366x768',
    'Cashier Overview: Collections, Pending digital, Open shift, Open shortages, Expiring in 30 days and Open claims only. Sales billed, customer/supplier dues and cost values are omitted by the API and an explicit redaction notice explains that they are absent, not zero. All cards still drill to their permitted sources.',
  )

  await signOut()
  await signIn('owner', 'Owner#2026')

  /* ---------- 5. Lookup: catalogue keyboard rows ---------- */
  await captureScreenAtThreeSizes({
    idBase: 'catalogue',
    title: 'Medicine lookup — search results with keyboard-selectable rows',
    route: '/catalogue',
    readySelector: 'input[type="search"]',
    notes:
      'Catalogue lookup at 1366, 1024 and 1093×614. Search is autofocused; `/` focuses it; Enter runs the search; ArrowDown moves from the search box into the first result row action (Arrow Up/Down/Home/End move between rows); Enter opens the record and Escape clears the search. At 1024/125% the table no longer scrolls sideways when ArrowDown focuses the far-right View button: the Classification and Pack columns fold into the sticky Medicine cell (pack · classification shown under the name), so Medicine and SKU stay on screen and the table fits the panel. The focused row carries a full-strength mint tint (#d9f0e8), a 2px accent rule top/bottom and a 3px accent edge on the first/last cell, with a high-contrast ring on the focused View button.',
    prepare: async () => {
      await page.waitForTimeout(400)
      await page.keyboard.type('Demo Para')
      await page.keyboard.press('Enter')
      await page.getByRole('button', { name: /View .* record/ }).first().waitFor({ timeout: 15000 })
      await page.keyboard.press('ArrowDown')
      await page.waitForTimeout(300)
    },
  })

  /* ---------- 6. Expiry at 30-day window ---------- */
  await captureScreenAtThreeSizes({
    idBase: 'expiry-window-30',
    title: 'Expiry & supplier returns — 30-day window (deep link /expiry?window=30)',
    route: '/expiry?window=30',
    readySelector: 'main h1',
    notes:
      'Expiry & supplier returns opened via the Overview card deep link ?window=30. The 30-day window chip is selected (aria-pressed) and the window chips are keyboard toggles; the expiry queue and supplier-returns tab keep the shared dense table styling; the layout fits 1366, 1024 and 1093×614 without page-level horizontal overflow.',
    prepare: async () => {
      await page.waitForTimeout(500)
    },
  })

  /* ---------- 7. Reorder: keyboard-opened shortage form ---------- */
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${base}/reorder`)
  await page.getByRole('heading', { name: 'Short book & purchase orders' }).waitFor()
  await page.waitForTimeout(500)
  const addShortage = page.getByRole('button', { name: /Add shortage/ }).first()
  await addShortage.focus()
  await page.keyboard.press('Enter')
  await page.locator('select[name="shortageProduct"]').waitFor()
  await page.waitForTimeout(250)
  for (const [width, height] of [[1366, 768], [1024, 768], [1093, 614]]) {
    const suffix = width === 1366 ? '1366' : width === 1024 ? '1024' : '125pct-1093x614'
    await page.setViewportSize({ width, height })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(250)
    await shot(
      `reorder-shortage-form-${suffix}`,
      `Shortage book — keyboard-opened add-shortage form (${width === 1093 ? '125% equivalent 1093×614' : `${width}×${height}`})`,
      '/reorder',
      `${width}x${height}`,
      'The Add shortage form opened from the keyboard; the Medicine select is autofocused (autofocus after opening a workflow), Tab moves to quantity → reason → cancel → Add to shortage book, and native select type-ahead picks the medicine. The E2E completes this shortage entry without a pointer click.',
    )
  }

  /* ---------- 8. Receiving: keyboard purchase-entry start ---------- */
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${base}/receiving`)
  await page.getByRole('heading', { name: 'Receive stock', exact: true }).waitFor()
  await page.waitForTimeout(500)
  const newDraft = page.getByRole('button', { name: /New purchase draft/ }).first()
  await newDraft.focus()
  await page.keyboard.press('Enter')
  await page.locator('#purchase-supplier').waitFor()
  await page.waitForTimeout(400)
  for (const [width, height] of [[1366, 768], [1024, 768], [1093, 614]]) {
    const suffix = width === 1366 ? '1366' : width === 1024 ? '1024' : '125pct-1093x614'
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(250)
    await shot(
      `receiving-keyboard-entry-${suffix}`,
      `Receive stock — keyboard-opened purchase draft form (${width === 1093 ? '125% equivalent 1093×614' : `${width}×${height}`})`,
      '/receiving',
      `${width}x${height}`,
      'The purchase draft opened from the keyboard with New purchase draft (now PR111’s keyboard-first purchase grid): the Supplier select is autofocused, native type-ahead selects the supplier, Tab moves to the supplier invoice number (that field is focused and accepts keyboard input — verified in E2E). PR111 covers the full grid keyboard journey (Enter/Shift+Enter cell moves, inline medicine lookup, Ctrl+Enter save & validate, two-step post) in ui-supply E2E and docs/agent-ops/screens/pr-111; this capture records the shell/autofocus hand-off at 1366, 1024 and 125%.',
    )
  }

  /* ---------- 9. Reports owner dashboard at 1024 / 125% ---------- */
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(`${base}/reports?tab=dashboard`)
  await page.waitForSelector('[data-testid="report-dashboard"]')
  await page.waitForTimeout(400)
  for (const [width, height] of [[1366, 768], [1024, 768], [1093, 614]]) {
    const suffix = width === 1366 ? '1366' : width === 1024 ? '1024' : '125pct-1093x614'
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(350)
    await shot(
      `reports-dashboard-${suffix}`,
      `Reports — owner dashboard (${width === 1093 ? '125% equivalent 1093×614' : `${width}×${height}`})`,
      '/reports?tab=dashboard',
      `${width}x${height}`,
      'Reports & exports owner dashboard at 1366, 1024 and the 125% equivalent (full store name in the topbar at 1093; no page-level horizontal overflow): “Sales billed (incl. GST)” replaces the ambiguous “Net sales” label (it is the sum of posted bill totals incl. GST, not net of returns); the seven permission-filtered report tabs, date presets and role/export note reflow without page-level horizontal overflow.',
    )
  }

  writeFileSync(join(outDir, 'screens.json'), `${JSON.stringify({ screens }, null, 2)}\n`)
  console.log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
} finally {
  await browser.close()
}
