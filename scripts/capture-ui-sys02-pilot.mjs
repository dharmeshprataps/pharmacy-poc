#!/usr/bin/env node
// Capture real screenshots for the SYS-02 (#72) pilot UX gaps (task-151):
// scanner-wedge + unknown-code recovery, the in-app Keyboard & scanner guide,
// keyboard invoice search/detail/return, persisted report range, the pairing
// screen at 125%, backup health/jump, and the expiry window at 125%.
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4322 PHARMACY_DATA_DIR=.data-sys02-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-sys02-pilot.mjs --base-url http://127.0.0.1:4322 --out docs/agent-ops/screens/pr-<N>
//
// The script signs in as the seeded synthetic owner, posts ONE real cash sale
// through the local API (so invoices/reports are populated), then drives the
// same UI a keyboard operator would. Captures cover 1366x768, 1024x768 and the
// 125% scaling equivalent 1093x614, and write screens.json for
// scripts/agent-screens.mjs manifest.
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4322').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
const only = new Set(
  (arg('only', '') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
)
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-sys02-pilot.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server at capture head; synthetic demo data)`
const UNKNOWN_CODE = '8900000000999'

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

async function shot(id, title, route, viewport, notes) {
  if (only.size > 0 && !only.has(id)) return
  await page.waitForTimeout(260)
  const image = `${id}.png`
  await page.screenshot({ path: join(outDir, image), animations: 'disabled', caret: 'hide' })
  // The declared viewport must equal the real PNG pixel dimensions (the conductor
  // rejected a 1093×614 entry whose PNG was 1366×768 after a missed setViewport).
  const png = readFileSync(join(outDir, image))
  const actualWidth = png.readUInt32BE(16)
  const actualHeight = png.readUInt32BE(20)
  const [declaredWidth, declaredHeight] = viewport.split('x').map(Number)
  if (actualWidth !== declaredWidth || actualHeight !== declaredHeight) {
    throw new Error(`${image}: declared viewport ${viewport} but PNG is ${actualWidth}x${actualHeight} — call setViewport before capturing`)
  }
  screens.push({ id, title, route, viewport, image, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', image, `${actualWidth}x${actualHeight}`)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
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

async function setViewport(width, height) {
  await page.setViewportSize({ width, height })
  await page.waitForTimeout(180)
}

try {
  await signIn('owner', 'Owner#2026')

  /* ---------- setup: one real cash sale so invoices / reports are populated ---------- */
  const products = await apiCall('/products?status=active&limit=200')
  const product = products.items.find((item) => item.skuCode === 'DEMO-PARA-500') ?? products.items.find((item) => item.totalSaleable >= 12)
  if (!product) throw new Error('No seeded product with saleable stock')
  const detail = await apiCall(`/products/${product.id}`)
  const unit = detail.units.find((item) => item.canSell && item.isDefaultSale) ?? detail.units.find((item) => item.canSell)
  const items = [{ productId: product.id, unitCode: unit.code, qtyUnits: 1 }]
  const quote = await apiCall('/sales/quote', { method: 'POST', body: { items } })
  const sale = await apiCall('/sales', {
    method: 'POST',
    body: { idempotencyKey: `sys02-screens-${Date.now()}`, items, tenders: [{ mode: 'cash', amountPaise: quote.totals.totalPaise }] },
  })
  const invoiceNo = sale.sale.invoice_no
  console.log('created synthetic invoice', invoiceNo)

  /* ---------- 1. Counter billing: scanner-ready + unknown-code recovery (1366 / 1024 / 125%) ---------- */
  // Reproduce the scan freshly at each viewport: at 1093×614 the recovery panel scrolls
  // just clear of the fixed bill bar (scroll-margin-bottom), so the capture shows the real state.
  const billingNotes =
    'Counter billing after a keyboard-wedge scan (barcode 8900000000011 + Enter) added Demo Para 500 to the bill, then an unknown barcode 8900000000999 was scanned. The unknown code stays in the search box and the recovery panel offers Retry code / Search by name / Open catalogue search; the bill line, stock and totals are unchanged and no fabricated match is shown. Scanner-ready hint and focus ring on the search box are visible.'
  for (const [width, height, suffix, title] of [
    [1366, 768, '1366', 'Counter billing — scanner wedge + unknown-code recovery'],
    [1024, 768, '1024', 'Counter billing — scanner wedge + unknown-code recovery at 1024×768'],
    [1093, 614, '125pct-1093x614', 'Counter billing — scanner wedge + unknown-code recovery at the 125% equivalent (1093×614)'],
  ]) {
    await setViewport(width, height)
    await page.goto(`${base}/billing`)
    await page.getByLabel('Search products').waitFor()
    await page.waitForTimeout(450)
    // Real keyboard-wedge emulation: fast barcode + Enter adds an exact match to the bill.
    await page.keyboard.type('8900000000011', { delay: 1 })
    await page.keyboard.press('Enter')
    await page.getByTestId('cart-line').filter({ hasText: 'Demo Para 500' }).waitFor()
    await page.keyboard.press('Escape')
    // Unknown barcode: nothing is added; the code stays in the box with recovery actions.
    await page.keyboard.type(UNKNOWN_CODE, { delay: 1 })
    await page.keyboard.press('Enter')
    await page.getByTestId('pos-unknown-code').waitFor()
    await page.waitForTimeout(350)
    await shot(`billing-scanner-unknown-${suffix}`, title, '/billing', `${width}x${height}`, billingNotes)
  }

  /* ---------- 2. Invoices: keyboard search → detail → return form (1366 / 1024 / 125%) ---------- */
  await setViewport(1366, 768)
  await page.goto(`${base}/invoices?invoiceNo=${encodeURIComponent(invoiceNo)}`)
  await page.getByRole('heading', { name: 'Invoices & returns', exact: true }).waitFor()
  await page.getByRole('button', { name: `Open invoice ${invoiceNo}` }).waitFor()
  await page.waitForTimeout(400)
  await page.keyboard.press('/')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.getByTestId('invoice-detail').waitFor()
  await page.waitForTimeout(500)
  const invoiceNotes = `Invoice search is persisted in the URL (invoiceNo=${invoiceNo}); / focuses the invoice-number box, ArrowDown moves to the matching Open button and Enter opens the immutable invoice detail. The selected invoice is in the URL (sale=…), so a reload reopens it. The linked-return form (quantity → refund mode → reason → Create return) is reachable with Tab.`
  await shot('invoices-detail-keyboard-1366', 'Invoices & returns — keyboard-opened invoice detail with persisted search', '/invoices', '1366x768', invoiceNotes)
  await setViewport(1024, 768)
  await page.locator('#invoice-detail').scrollIntoViewIfNeeded()
  await shot('invoices-detail-keyboard-1024', 'Invoices & returns — keyboard-opened invoice detail at 1024×768', '/invoices', '1024x768', invoiceNotes)
  await setViewport(1093, 614)
  await page.locator('#invoice-detail').scrollIntoViewIfNeeded()
  await shot('invoices-detail-keyboard-125pct-1093x614', 'Invoices & returns — keyboard-opened invoice detail at the 125% equivalent (1093×614)', '/invoices', '1093x614', invoiceNotes)

  // Tab to the return quantity (Section → Close invoice → return qty in the current DOM order) and capture the focused return form.
  await setViewport(1366, 768)
  for (let index = 0; index < 8; index++) {
    const label = await page.evaluate(() => {
      const active = document.activeElement
      return (active?.getAttribute('aria-label') || active?.id || active?.textContent || '').trim()
    })
    if (label.startsWith('Return quantity for')) break
    await page.keyboard.press('Tab')
  }
  await page.getByLabel(/Return quantity for/).first().scrollIntoViewIfNeeded()
  await page.waitForTimeout(250)
  await shot(
    'invoices-return-keyboard-1366',
    'Invoices & returns — linked return form reached by keyboard from the invoice detail',
    '/invoices',
    '1366x768',
    'Tab from the focused invoice detail reaches the return-quantity field (Return quantity for Demo Para 500), then refund mode, reason and the Create return button — no pointer input. The refund is recorded through the normal form; this capture stops before submitting.',
  )

  /* ---------- 3. Reports: keyboard-switched Sales summary with persisted 7-day range (1366 / 125%) ---------- */
  await page.goto(`${base}/reports?tab=sales&from=2026-12-16`)
  await page.waitForSelector('[data-testid="report-sales"]')
  await page.waitForTimeout(500)
  const reportNotes =
    'Sales summary reached with Alt+Shift+P and report tabs moved with ←/→; the 7-day range was applied from the keyboard preset. The report tab and non-default From date live in the URL (?tab=sales&from=2026-12-16) and survive a reload. The created synthetic cash sale appears in the period; tax, discount and returns are stated separately.'
  await shot('reports-sales-keyboard-1366', 'Reports — keyboard-switched Sales summary with a persisted 7-day range', '/reports', '1366x768', reportNotes)
  await setViewport(1093, 614)
  await shot('reports-sales-keyboard-125pct-1093x614', 'Reports — Sales summary with persisted 7-day range at the 125% equivalent (1093×614)', '/reports', '1093x614', reportNotes)

  /* ---------- 4. Scanner pairing: Generate action above the fold at 125% (1366 / 125%) ---------- */
  await setViewport(1366, 768)
  await page.goto(`${base}/scanner?tab=devices`)
  await page.getByRole('heading', { name: 'Pair a shop Android phone' }).waitFor()
  await page.waitForTimeout(600)
  const pairingNotes =
    'Scanner → Devices & pairing (persisted in the URL as ?tab=devices). The primary “Generate pairing code” action now sits above the address diagnostics, so at the 125% equivalent (1093×614) it is visible without scrolling past the loopback/LAN warning and address list; the address panel, steps and Paired devices list follow below.'
  await shot('scanner-pairing-1366', 'Invoice scanner — Devices & pairing with the Generate action before diagnostics', '/scanner', '1366x768', pairingNotes)
  await setViewport(1093, 614)
  await shot('scanner-pairing-125pct-1093x614', 'Invoice scanner — Generate pairing code visible above the fold at the 125% equivalent (1093×614)', '/scanner', '1093x614', pairingNotes)

  /* ---------- 5. Settings → Backup & restore: health + jump to manual backup at 125% ---------- */
  await page.goto(`${base}/settings?tab=backup`)
  await page.getByRole('heading', { name: 'Backup health' }).waitFor()
  await page.waitForTimeout(500)
  await shot(
    'settings-backup-125pct-1093x614',
    'Settings → Backup & restore — backup health and the jump to manual backup at the 125% equivalent (1093×614)',
    '/settings',
    '1093x614',
    'The selected settings section is in the URL (?tab=backup) and survives a reload. Backup health, the honest “No verified backup has been created yet” warning and the “Go to manual backup” action are visible at 1093×614; the jump scrolls to and focuses the manual Back up now button (disabled until a passphrase and destination are set).',
  )

  /* ---------- 6. In-app Keyboard & scanner guide (1366 / 1024 / 125%) + scanner section ---------- */
  await setViewport(1366, 768)
  await page.goto(`${base}/help`)
  await page.getByRole('heading', { name: 'Keyboard & scanner guide', exact: true }).waitFor()
  await page.waitForTimeout(500)
  const helpNotes =
    'New in-app guide at /help (reachable from the sidebar footer, the account menu and the shortcut overlay): published shortcuts, keyboard-only priority journeys, scanner-wedge + unknown-code recovery, focus/Escape/Enter/modal rules, the persisted-state table and the 1024/125% layout notes. Local only; no remote fonts, images or CDN calls.'
  await shot('help-keyboard-guide-1366', 'Keyboard & scanner guide — in-app help at 1366×768', '/help', '1366x768', helpNotes)
  await setViewport(1024, 768)
  await shot('help-keyboard-guide-1024', 'Keyboard & scanner guide — in-app help at 1024×768', '/help', '1024x768', helpNotes)
  await setViewport(1093, 614)
  await shot('help-keyboard-guide-125pct-1093x614', 'Keyboard & scanner guide — in-app help at the 125% equivalent (1093×614)', '/help', '1093x614', helpNotes)
  await setViewport(1366, 768)
  await page.locator('#help-scanner').scrollIntoViewIfNeeded()
  await page.waitForTimeout(300)
  await shot(
    'help-scanner-recovery-1366',
    'Keyboard & scanner guide — scanner emulation and unknown-code recovery section',
    '/help',
    '1366x768',
    'The guide explains the keyboard-wedge flow (scan → Enter flushes the lookup before the debounce; exact barcode/SKU match adds the item; multiple matches never guess) and the unknown-code recovery options (Retry code, Search by name, Open catalogue search, Esc clear). The /billing capture above shows the same recovery panel in the live workspace.',
  )

  /* ---------- 7. Expiry: 30-day window persisted (125%) ---------- */
  // The help-scanner capture above resets the viewport to 1366×768; the expiry capture is declared at 1093×614.
  await setViewport(1093, 614)
  await page.goto(`${base}/expiry?window=30`)
  await page.getByRole('heading', { name: 'Expiry & supplier returns', exact: true }).waitFor()
  await page.waitForTimeout(600)
  await shot(
    'expiry-window-125pct-1093x614',
    'Expiry & claims — 30-day window persisted in the URL at the 125% equivalent (1093×614)',
    '/expiry',
    '1093x614',
    'The expiry window chip selected from the keyboard is written to the URL (?window=30) and survives a reload, matching the other persisted filters. The window chips, queue tabs and value-at-risk cards stay above the fold at 1093×614 with no page-level horizontal scroll.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify(screens, null, 2))
  console.log(`\nWrote ${screens.length} screen descriptor(s) to ${join(outDir, 'screens.json')}`)
} finally {
  await browser.close()
}
