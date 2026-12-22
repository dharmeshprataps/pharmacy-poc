#!/usr/bin/env node
// Capture real screenshots of the POS owner-UX follow-up (task-53): keyboard
// checkout, lot confirmation, shortcut guide, held bills + resume, post/print/
// tender recovery, and 1024x768 / 125%-scaling-equivalent layouts.
//
// Usage:
//   node scripts/capture-ui-pos-ux.mjs --base-url http://127.0.0.1:4310 --out docs/agent-ops/screens/pr-<N>
//
// Expected: a freshly seeded demo workspace (PHARMACY_SEED_DEMO=1,
// PHARMACY_RESET_DATA=1) with the cashier's synthetic open shift. Every record
// is created through the running app by synthetic demo users; no real data.
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4310').replace(/\/$/, '')
const outDir = arg('out', process.env.UI_SCREENSHOT_OUT ?? 'docs/agent-ops/screens/pr-tbd')
mkdirSync(outDir, { recursive: true })

const browser = await chromium.launch()
const contexts = []
const shots = []

function attachErrors(page) {
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('CONSOLE', message.text())
  })
}

async function openSession(username, password, viewport = { width: 1366, height: 768 }) {
  const context = await browser.newContext({ viewport })
  contexts.push(context)
  const page = await context.newPage()
  attachErrors(page)
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
  return { context, page }
}

async function shot(page, name, scrollTo) {
  // Let any pending scroll timer settle before positioning the viewport.
  await page.waitForTimeout(180)
  if (scrollTo) {
    await page.locator(scrollTo).first().scrollIntoViewIfNeeded()
  }
  await page.waitForTimeout(320)
  await page.screenshot({ path: join(outDir, name.endsWith('.png') ? name : `${name}.png`), fullPage: false, animations: 'disabled' })
  shots.push(name)
  console.log('captured', name)
}

async function invoiceFromText(text) {
  const match = /DEMO\d{4,}/.exec(text)
  if (!match) throw new Error(`No invoice number in: ${text.slice(0, 200)}`)
  return match[0]
}

async function waitPostEnabled(page) {
  await page.waitForFunction(() => {
    const button = document.querySelector('.pos-action-post')
    return button instanceof HTMLButtonElement && !button.disabled
  })
}

async function waitConfirmEnabled(page) {
  await page.waitForFunction(() => {
    const buttons = Array.from(document.querySelectorAll('button.pos-confirm-lots'))
    return buttons.length > 0 && buttons.every((button) => !(button instanceof HTMLButtonElement) || !button.disabled)
  })
}

try {
  const cashier = await openSession('cashier', 'Cashier#2026')
  const page = cashier.page
  await page.goto(`${base}/billing`)
  await page.getByRole('heading', { name: 'Counter billing', exact: true }).waitFor()
  await page.waitForTimeout(500)
  console.log('search autofocus:', await page.evaluate(() => document.activeElement?.getAttribute('aria-label')))

  // ── A. A small held bill first, so the held-bills panel shows two rows ────
  await page.keyboard.type('Para 650')
  await page.getByRole('button', { name: 'Add Demo Para 650' }).waitFor()
  await page.keyboard.press('Enter')
  await page.getByLabel('Quantity for Demo Para 650').waitFor()
  await waitConfirmEnabled(page)
  await page.keyboard.press('Enter')
  await page.getByLabel('Search products').waitFor()
  await page.waitForTimeout(300)
  await page.keyboard.press('F2')
  await page.getByText(/Bill held as/).waitFor()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="cart-line"]').length === 0)
  await page.waitForTimeout(500)

  // ── B. Keyboard-only 3-line cart: lookup → arrows → 3 lines → lots → customer ──
  await page.keyboard.type('Para')
  await page.getByTestId('product-result').first().waitFor()
  await page.waitForTimeout(400)
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(250)
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }))
  await shot(page, 'billing-keyboard-results-1366')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await page.getByLabel('Quantity for Demo Para 500').waitFor()
  await page.keyboard.type('2')
  await page.getByTestId('bill-total').filter({ hasText: '₹60.00' }).waitFor()
  await waitConfirmEnabled(page)
  await page.getByTestId('lot-allocation').filter({ hasText: 'DP500-A' }).waitFor()
  await shot(page, 'billing-lot-confirm-1366', '.pos-cart-line')
  await page.keyboard.press('Enter')
  await page.getByTestId('lots-confirmed').filter({ hasText: 'DP500-A × 20' }).waitFor()

  for (const [search, name] of [
    ['Vitamin', 'Demo Vitamin C'],
    ['Cough', 'Demo Cough Syrup'],
  ]) {
    await page.keyboard.type(search)
    await page.getByRole('button', { name: `Add ${name}` }).waitFor()
    await page.keyboard.press('Enter')
    await page.getByLabel(`Quantity for ${name}`).waitFor()
    await waitConfirmEnabled(page)
    await page.keyboard.press('Enter')
    await page.getByTestId('lots-confirmed').filter({ hasText: name === 'Demo Vitamin C' ? 'VC-A' : 'SY-A' }).waitFor()
  }
  await page.getByTestId('lots-confirmed').filter({ hasText: 'DP500-A × 20' }).waitFor()
  // Optional customer through Alt+C + ArrowDown.
  await page.keyboard.press('Alt+c')
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(800)
  await page.getByTestId('action-total').filter({ hasText: '₹212.00' }).waitFor()
  await shot(page, 'billing-keyboard-cart-1366', '.pos-cart-panel')

  // ── C. Shortcut guide (F1), closed with Esc and focus returned ────────────
  await page.keyboard.press('F1')
  await page.getByTestId('shortcut-guide').waitFor()
  await page.waitForTimeout(300)
  await shot(page, 'billing-shortcut-guide-1366')
  // The Counter billing group is long: scroll the overlay to capture the F2/F3/Alt+C/Alt+T/Ctrl+Enter part too.
  await page.evaluate(() => {
    const scrim = document.querySelector('.shortcut-scrim')
    if (scrim instanceof HTMLElement) scrim.scrollTop = scrim.scrollHeight
  })
  await page.waitForTimeout(350)
  await shot(page, 'billing-shortcut-guide-counter-1366')
  await page.keyboard.press('Escape')
  await page.getByTestId('shortcut-guide').waitFor({ state: 'detached' })

  // ── D. Hold (F2), reload, held-bills panel (F3), keyboard resume ──────────
  await page.keyboard.press('F2')
  await page.getByText(/Bill held as/).waitFor()
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="cart-line"]').length === 0)
  await page.waitForTimeout(500)
  await page.reload()
  await page.getByRole('heading', { name: 'Counter billing', exact: true }).waitFor()
  await page.waitForTimeout(800)
  await page.keyboard.press('F3')
  await page.getByTestId('held-bills').waitFor()
  await page.locator('.pos-held-resume').nth(1).waitFor()
  await page.waitForTimeout(400)
  const heldRows = await page.locator('.pos-held-resume').count()
  console.log('held rows after reload:', heldRows, '| focused:', await page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
  await shot(page, 'billing-held-bills-1366', '.pos-held-panel')
  await page.keyboard.press('Enter')
  await page.getByTestId('cart-line').first().waitFor()
  await page.getByTestId('resumed-bill').waitFor()
  await page.waitForTimeout(900)
  await page.getByTestId('action-total').filter({ hasText: '₹212.00' }).waitFor()
  console.log('resumed lines:', await page.getByTestId('cart-line').count(), '| lots confirmed:', await page.getByTestId('lots-confirmed').count(), '| total:', await page.getByTestId('action-total').innerText())
  await shot(page, 'billing-resumed-held-1366', '.pos-cart-panel')

  // Post the resumed draft (receipt autofocus) — the draft becomes posted.
  await waitPostEnabled(page)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('sale-success').waitFor()
  const invoiceOne = await invoiceFromText(await page.getByTestId('sale-success').innerText())
  await page.getByTestId('sale-success').getByRole('button', { name: 'Dismiss', exact: true }).click()
  await page.waitForTimeout(600)

  // ── E. Failed post recovery: server commits, response is lost, retry same key ──
  await page.keyboard.type('Para 500')
  await page.getByRole('button', { name: 'Add Demo Para 500' }).waitFor()
  await page.keyboard.press('Enter')
  await page.getByLabel('Quantity for Demo Para 500').waitFor()
  await waitConfirmEnabled(page)
  await page.keyboard.press('Enter')
  await page.getByTestId('lots-confirmed').waitFor()
  await page.waitForTimeout(400)

  let posts = 0
  const postedKeys = []
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    posts += 1
    postedKeys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
    if (posts === 1) {
      const response = await route.fetch()
      console.log('first post committed server-side:', response.status(), '; dropping the response')
      await route.abort('failed')
      return
    }
    await route.continue()
  })
  await waitPostEnabled(page)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('retry-post').waitFor()
  await page.waitForTimeout(300)
  console.log('after lost response — cart lines:', await page.getByTestId('cart-line').count(), '| lots confirmed:', await page.getByTestId('lots-confirmed').count())
  await shot(page, 'billing-post-recovery-1366', '#billing-post-error')
  await page.getByTestId('retry-post').click()
  await page.getByTestId('sale-success').waitFor()
  await page.getByTestId('sale-success').filter({ hasText: 'Recovered after a retry' }).waitFor()
  const invoiceTwo = await invoiceFromText(await page.getByTestId('sale-success').innerText())
  console.log('recovered invoice:', invoiceTwo, '| idempotency keys:', postedKeys.length, '| same key:', postedKeys[0] === postedKeys[1])
  await page.waitForTimeout(300)
  await shot(page, 'billing-recovered-1366', '.pos-success')

  // ── F. Failed print retry (no re-post) ────────────────────────────────────
  let receiptRequests = 0
  await page.route('**/api/sales/*/receipt*', async (route) => {
    receiptRequests += 1
    if (receiptRequests === 1) {
      await route.abort('failed')
      return
    }
    await route.continue()
  })
  await page.keyboard.press('Enter') // focus is on Print thermal receipt after the success panel mounts
  await page.getByTestId('retry-print').waitFor()
  await page.waitForTimeout(300)
  await shot(page, 'billing-print-recovery-1366', '.pos-success .alert-error')
  await page.getByTestId('retry-print').click()
  await page.frameLocator('iframe[title="Printable receipt"]').locator('body').waitFor()
  await page.getByText('Receipt printed after a retry').waitFor()
  await page.waitForTimeout(300)
  await shot(page, 'billing-receipt-preview-1366', '.pos-receipt-preview')
  console.log('receipt requests:', receiptRequests, '| invoices:', invoiceOne, invoiceTwo)
  await page.getByTestId('sale-success').getByRole('button', { name: 'Dismiss', exact: true }).click()
  await page.waitForTimeout(600)

  // ── G. Pending UPI tender → confirm → confirmed state ─────────────────────
  await page.keyboard.type('Para 650')
  await page.getByRole('button', { name: 'Add Demo Para 650' }).waitFor()
  await page.keyboard.press('Enter')
  await page.getByLabel('Quantity for Demo Para 650').waitFor()
  await waitConfirmEnabled(page)
  await page.keyboard.press('Enter')
  await page.getByLabel('Cash amount').fill('0')
  await page.getByLabel('UPI amount').fill('36.00')
  await page.getByLabel('UPI reference').fill(`UPI-UX-${Date.now()}`)
  await page.getByLabel('UPI payment confirmed').uncheck()
  await page.waitForTimeout(300)
  await waitPostEnabled(page)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('pending-payments').waitFor()
  await page.waitForTimeout(400)
  await shot(page, 'billing-pending-tender-1366', '[data-testid="pending-payments"]')
  await page.getByRole('button', { name: 'Confirm UPI payment' }).click()
  await page.getByTestId('pending-payments').waitFor({ state: 'detached' })
  await page.getByText('Payment confirmed and recorded on the invoice').waitFor()
  await page.waitForTimeout(400)
  await shot(page, 'billing-tender-confirmed-1366', '.pos-success-totals')
  console.log('pending tender confirmed on invoice:', await invoiceFromText(await page.getByTestId('sale-success').innerText()))

  // ── G2. B1: lost response → edit cart → same-key retry → IDEMPOTENCY_CONFLICT → recover the committed invoice ──
  await page.getByTestId('sale-success').getByRole('button', { name: 'Dismiss', exact: true }).click()
  await page.waitForTimeout(600)
  await page.unroute('**/api/sales')

  let b1Posts = 0
  const b1Keys = []
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    b1Posts += 1
    b1Keys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
    if (b1Posts === 1) {
      const response = await route.fetch()
      console.log('B1 first attempt committed server-side:', response.status(), '; response dropped')
      await route.abort('failed')
      return
    }
    await route.continue()
  })
  await page.keyboard.type('Para 500')
  await page.getByRole('button', { name: 'Add Demo Para 500' }).waitFor()
  await page.keyboard.press('Enter')
  await page.getByLabel('Quantity for Demo Para 500').waitFor()
  await waitConfirmEnabled(page)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  await waitPostEnabled(page)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('retry-post').waitFor()
  // Edit the cart after the ambiguous failure: qty 1 → 2, re-confirm the new FEFO split.
  await page.getByLabel('Quantity for Demo Para 500').fill('2')
  await page.getByTestId('action-total').filter({ hasText: '₹60.00' }).waitFor()
  await page.getByTestId('lots-confirmed').waitFor({ state: 'detached' })
  await waitConfirmEnabled(page)
  await page.getByRole('button', { name: 'Confirm lots for Demo Para 500' }).click()
  await page.getByTestId('lots-confirmed').filter({ hasText: 'DP500-A × 20' }).waitFor()
  await waitPostEnabled(page)
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('sale-success').waitFor()
  await page.getByTestId('sale-success').filter({ hasText: 'had already posted invoice' }).waitFor()
  const conflictInvoice = await invoiceFromText(await page.getByTestId('sale-success').innerText())
  await page.waitForTimeout(300)
  await shot(page, 'billing-post-conflict-recovered-1366', '.pos-success')
  console.log('B1 conflict recovered committed invoice:', conflictInvoice, '| same key:', b1Keys[0] === b1Keys[1], '| posts:', b1Posts)

  // ── G3. B1: conflict whose invoice lookup cannot see the sale yet → honest blocking state, then Check again ──
  await page.getByTestId('sale-success').getByRole('button', { name: 'Dismiss', exact: true }).click()
  await page.waitForTimeout(600)
  await page.unroute('**/api/sales')
  let b2Posts = 0
  const b2Keys = []
  await page.route('**/api/sales', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    b2Posts += 1
    b2Keys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
    if (b2Posts === 1) {
      const response = await route.fetch()
      console.log('B1 blocked-state attempt committed server-side:', response.status(), '; response dropped')
      await route.abort('failed')
      return
    }
    await route.continue()
  })
  let hideLookup = true
  await page.route(/\/api\/sales\?limit=100$/, async (route) => {
    if (hideLookup && route.request().method() === 'GET') {
      hideLookup = false
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], total: 0, limit: 100, offset: 0 }) })
      return
    }
    await route.continue()
  })
  await page.keyboard.type('Para 650')
  await page.getByRole('button', { name: 'Add Demo Para 650' }).waitFor()
  await page.keyboard.press('Enter')
  await page.getByLabel('Quantity for Demo Para 650').waitFor()
  await waitConfirmEnabled(page)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  await waitPostEnabled(page)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('retry-post').waitFor()
  await page.getByLabel('Quantity for Demo Para 650').fill('2')
  await page.getByTestId('action-total').filter({ hasText: '₹72.00' }).waitFor()
  await page.getByTestId('lots-confirmed').waitFor({ state: 'detached' })
  await waitConfirmEnabled(page)
  await page.getByRole('button', { name: 'Confirm lots for Demo Para 650' }).click()
  await page.getByTestId('lots-confirmed').filter({ hasText: 'DP650-A × 20' }).waitFor()
  await waitPostEnabled(page)
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+Enter')
  await page.getByTestId('recheck-committed-sale').waitFor()
  await page.waitForTimeout(400)
  console.log(
    'B1 conflict unresolved: Post disabled =',
    await page.getByRole('button', { name: 'Post sale' }).isDisabled(),
    '| Hold disabled =',
    await page.getByRole('button', { name: 'Hold bill' }).isDisabled(),
  )
  await shot(page, 'billing-post-conflict-blocked-1366', '#billing-post-error')
  await page.getByTestId('recheck-committed-sale').click()
  await page.getByTestId('sale-success').waitFor()
  await page.getByTestId('sale-success').filter({ hasText: 'had already posted invoice' }).waitFor()
  console.log('B1 check-again recovered:', await invoiceFromText(await page.getByTestId('sale-success').innerText()), '| same key:', b2Keys[0] === b2Keys[1], '| posts:', b2Posts)

  // ── H. 1024×768 and 125%-scaling-equivalent (819×614 CSS px) layouts ──────
  for (const [name, width, height] of [
    ['billing-1024x768', 1024, 768],
    ['billing-125pct-819x614', 819, 614],
  ]) {
    const small = await openSession('cashier', 'Cashier#2026', { width, height })
    const sp = small.page
    await sp.goto(`${base}/billing`)
    await sp.getByRole('heading', { name: 'Counter billing', exact: true }).waitFor()
    await sp.waitForTimeout(500)
    await sp.keyboard.type('Para 500')
    await sp.getByRole('button', { name: 'Add Demo Para 500' }).waitFor()
    await sp.keyboard.press('Enter')
    await sp.getByLabel('Quantity for Demo Para 500').waitFor()
    await sp.keyboard.type('2')
    await sp.getByTestId('action-total').filter({ hasText: '₹60.00' }).waitFor()
    await waitConfirmEnabled(sp)
    await sp.keyboard.press('Enter')
    await sp.getByTestId('lots-confirmed').waitFor()
    await sp.waitForTimeout(500)
    await sp.evaluate(() => window.scrollTo({ top: 0, behavior: 'auto' }))
    const overflow = await sp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
    const totalBox = await sp.getByTestId('action-total').boundingBox()
    const postBox = await sp.getByRole('button', { name: 'Post sale' }).boundingBox()
    const inView = (box) => box !== null && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1
    console.log(`${name}: no horizontal overflow=${overflow}; total in view=${inView(totalBox)}; post in view=${inView(postBox)}`)
    await shot(sp, name)
  }

  console.log(`\nCaptured ${shots.length} screens into ${outDir}`)
  console.log('Invoices used:', invoiceOne, invoiceTwo)
} finally {
  for (const context of contexts) {
    try {
      await context.close()
    } catch {
      /* best effort */
    }
  }
  await browser.close()
}
