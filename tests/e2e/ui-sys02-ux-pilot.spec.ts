import { test, expect, type Page } from '@playwright/test'

/**
 * SYS-02 (#72) pilot UX contract — remaining keyboard / scanner / 1024 / 125%
 * / persisted-state gaps (task-151).
 *
 * Exercises the real local API and seeded synthetic demo. Every test creates
 * only its own synthetic records and tolerates records created by earlier
 * spec files. No external requests; all selectors are local UI.
 *
 * Journeys:
 *  - keyboard-wedge scanner emulation (fast barcode + Enter) and unknown-code recovery
 *  - keyboard-only invoice search → detail → linked return → Escape focus return
 *  - keyboard-only Reports (Alt+Shift+P, tab arrows, preset) and Expiry window
 *  - persisted filters / tab / selection / scroll across reload
 *  - long medicine/customer names and a long server error at 1024 / 1093
 *  - remaining screens hold 1024×768 and the 125% equivalent (1093×614)
 */

const BUSINESS_DATE = '2026-12-22'
const UNKNOWN_CODE = '8900000000999'

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

interface ApiInit {
  method?: 'GET' | 'POST' | 'PATCH'
  body?: unknown
}

/** Call the local JSON API as the signed-in browser session (CSRF included). */
async function apiCall<T = any>(page: Page, path: string, init: ApiInit = {}): Promise<T> {
  return page.evaluate(
    async ({ path: target, init: options }) => {
      const session = await fetch('/api/auth/session').then((response) => response.json())
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (options.body !== undefined) headers['Content-Type'] = 'application/json'
      if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
      const response = await fetch(`/api${target}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`API ${options.method ?? 'GET'} ${target} failed (${response.status}): ${text}`)
      return text ? JSON.parse(text) : null
    },
    { path, init },
  ) as Promise<T>
}

async function ensureOpenShift(page: Page): Promise<{ id: string; expectedCashPaise: number }> {
  const current = await apiCall<{ shift: { id: string } | null; expectedCashPaise: number | null }>(page, '/shifts/current')
  if (current.shift) return { id: current.shift.id, expectedCashPaise: Number(current.expectedCashPaise) }
  const opened = await apiCall<{ shift: { id: string }; expectedCashPaise: number }>(page, '/shifts/open', {
    method: 'POST',
    body: { openingCashPaise: 200000, notes: 'SYS-02 pilot UX shift', idempotencyKey: `sys02-open-${Date.now()}` },
  })
  return { id: opened.shift.id, expectedCashPaise: Number(opened.expectedCashPaise) }
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

const activeLabel = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null
    return (element?.getAttribute('aria-label') || element?.id || element?.textContent || element?.tagName || '').trim().replace(/\s+/g, ' ')
  })

interface Box {
  x: number
  y: number
  width: number
  height: number
}

async function boxOf(page: Page, selector: string): Promise<Box | null> {
  const locator = page.locator(selector).first()
  if ((await locator.count()) === 0) return null
  return locator.boundingBox()
}

function overlaps(a: Box, b: Box): boolean {
  return !(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y)
}

test.describe('SYS-02 pilot UX — scanner emulation & unknown-code recovery', () => {
  test('a fast barcode wedge + Enter adds the exact medicine; an unknown code keeps the code, adds nothing and recovers by keyboard', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await ensureOpenShift(page)
    await page.goto('/billing')
    const search = page.getByLabel('Search products')
    await expect(search).toBeFocused()

    // Pick a seeded synthetic product that still has saleable stock and a manufacturer barcode.
    const list = await apiCall<{ items: Array<{ id: string; name: string; skuCode: string; barcode: string | null; totalSaleable: number }> }>(
      page,
      '/products?status=active&limit=200',
    )
    const product = list.items.find((item) => item.barcode && item.totalSaleable >= 4) ?? list.items.find((item) => item.totalSaleable >= 4)
    if (!product) throw new Error('No saleable synthetic product available for the scanner journey')
    const scanCode = product.barcode ?? product.skuCode

    // Emulate a keyboard-wedge scanner: the whole code and Enter arrive far faster than the 250 ms search debounce.
    const cartBefore = await page.getByTestId('cart-line').count()
    const started = Date.now()
    await page.keyboard.type(scanCode, { delay: 1 })
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('cart-line').filter({ hasText: product.name }).first()).toBeVisible({ timeout: 5000 })
    const wedgeMs = Date.now() - started
    const wedgeKeys = scanCode.length + 1

    await expect(search).toHaveValue('')
    await expect(page.getByLabel(`Quantity for ${product.name}`)).toBeFocused()
    expect(await page.getByTestId('cart-line').count()).toBe(cartBefore + 1)

    // Unknown barcode: stays in the box, creates nothing, shows explicit recovery options.
    await page.keyboard.press('Escape') // leaves the quantity field and returns focus to search
    await expect(search).toBeFocused()
    const cartAfterScan = await page.getByTestId('cart-line').count()
    const unknownStarted = Date.now()
    await page.keyboard.type(UNKNOWN_CODE, { delay: 1 })
    await page.keyboard.press('Enter')
    const unknownPanel = page.getByTestId('pos-unknown-code')
    await expect(unknownPanel).toBeVisible({ timeout: 5000 })
    const unknownMs = Date.now() - unknownStarted
    await expect(unknownPanel).toContainText(`No medicine found for “${UNKNOWN_CODE}”`)
    await expect(unknownPanel).toContainText('re-scan the pack')
    await expect(search).toHaveValue(UNKNOWN_CODE)
    await expect(search).toBeFocused()
    await expect(page.getByTestId('product-result')).toHaveCount(0)
    expect(await page.getByTestId('cart-line').count()).toBe(cartAfterScan)

    // Enter retries the same lookup; nothing is added and the recovery panel stays.
    await page.keyboard.press('Enter')
    await page.waitForTimeout(500)
    await expect(unknownPanel).toBeVisible()
    expect(await page.getByTestId('cart-line').count()).toBe(cartAfterScan)

    // Keyboard-only recovery: Tab → Retry code → Search by name → Enter clears and focuses the box.
    await page.keyboard.press('Tab')
    expect(await activeLabel(page)).toBe('Retry code')
    await page.keyboard.press('Tab')
    expect(await activeLabel(page)).toBe('Search by name')
    await page.keyboard.press('Enter')
    await expect(search).toHaveValue('')
    await expect(search).toBeFocused()

    // The recovery cleared the unknown code and a name lookup works immediately.
    await page.keyboard.type(product.name.split(' ').slice(0, 2).join(' '))
    await expect(page.getByTestId('product-result').filter({ hasText: product.name }).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(search).toHaveValue('')

    // Unknown code → keyboard to "Open catalogue search" → the same code is pre-filtered in the catalogue.
    await page.keyboard.type(UNKNOWN_CODE, { delay: 1 })
    await page.keyboard.press('Enter')
    await expect(unknownPanel).toBeVisible()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    expect(await activeLabel(page)).toBe('Open catalogue search')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/catalogue\\?q=${UNKNOWN_CODE}$`))
    await expect(page.getByRole('searchbox', { name: 'Search medicines' })).toHaveValue(UNKNOWN_CODE)
    await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)

    // At the 125% equivalent (1093×614) a fresh unknown-code lookup scrolls the recovery panel
    // clear of the fixed bill bar so Retry / Search by name / Open catalogue search stay visible.
    await page.setViewportSize({ width: 1093, height: 614 })
    await page.goto('/billing')
    await expect(page.getByLabel('Search products')).toBeFocused()
    await page.keyboard.type(UNKNOWN_CODE, { delay: 1 })
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('pos-unknown-code')).toBeVisible({ timeout: 5000 })
    await expect(page.getByRole('button', { name: 'Retry code' })).toBeInViewport()
    await expect(page.getByRole('button', { name: 'Search by name' })).toBeInViewport()
    await expect(page.getByRole('button', { name: 'Open catalogue search' })).toBeInViewport()
    await page.setViewportSize({ width: 1366, height: 768 })

    // Counts recorded for docs/validation/sys02-ux-pilot.md (real measured values, not estimates).
    console.log(`[SYS-02 measured] scanner wedge: ${wedgeKeys} keys, ${wedgeMs} ms; unknown-code panel: ${unknownMs} ms; recovery keys: 4 (Tab, Tab, Enter, Enter)`)
  })
})

test.describe('SYS-02 pilot UX — keyboard-only invoice search, detail & return', () => {
  test('search with / + Enter, ↓ into the first row, open detail, Tab to a linked return, Escape returns focus and reload reopens the same invoice', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)

    // Setup: post one synthetic cash sale through the real API so the keyboard journey has a deterministic invoice.
    const products = await apiCall<{ items: Array<{ id: string; name: string; totalSaleable: number }> }>(page, '/products?status=active&limit=200')
    const product = products.items.filter((item) => item.totalSaleable >= 12).sort((a, b) => b.totalSaleable - a.totalSaleable)[0]
    if (!product) throw new Error('No saleable product for the invoice keyboard journey')
    const detail = await apiCall<{ units: Array<{ code: string; canSell: boolean; isDefaultSale: boolean }> }>(page, `/products/${product.id}`)
    const unit = detail.units.find((item) => item.canSell && item.isDefaultSale) ?? detail.units.find((item) => item.canSell)
    if (!unit) throw new Error('Product has no sellable unit')
    const items = [{ productId: product.id, unitCode: unit.code, qtyUnits: 1 }]
    const quote = await apiCall<{ totals: { totalPaise: number } }>(page, '/sales/quote', { method: 'POST', body: { items } })
    const sale = await apiCall<{ sale: { invoice_no: string } }>(page, '/sales', {
      method: 'POST',
      body: { idempotencyKey: `sys02-invoice-kbd-${Date.now()}`, items, tenders: [{ mode: 'cash', amountPaise: quote.totals.totalPaise }] },
    })
    const invoiceNo = sale.sale.invoice_no

    await page.goto('/invoices')
    await expect(page.getByRole('heading', { name: 'Invoices & returns', exact: true })).toBeVisible()
    await page.waitForTimeout(500)

    const started = Date.now()
    let keys = 0
    const press = async (key: string) => {
      keys += 1
      await page.keyboard.press(key)
    }

    // / jumps to the invoice-number box; typing and Enter run the search.
    await press('/')
    const invoiceField = page.getByLabel('Invoice number')
    await expect(invoiceField).toBeFocused()
    await page.keyboard.type(invoiceNo)
    keys += invoiceNo.length
    await press('Enter')
    const openButton = page.getByRole('button', { name: `Open invoice ${invoiceNo}` })
    await expect(openButton).toBeVisible()

    // ↓ moves from the search box into the first matching invoice's Open button; Enter opens the detail.
    await press('ArrowDown')
    await expect(openButton).toBeFocused()
    await press('Enter')
    const detailPanel = page.getByTestId('invoice-detail')
    await expect(detailPanel).toBeVisible()
    await expect(detailPanel).toBeFocused()
    await expect(page).toHaveURL(/\/invoices\?.*sale=/)

    // Tab through the detail until the return-quantity input of the created line.
    let tabsToReturn = 0
    for (; tabsToReturn < 20; tabsToReturn++) {
      if ((await activeLabel(page)).startsWith('Return quantity for')) break
      await press('Tab')
    }
    expect(tabsToReturn, 'return quantity reached by keyboard only').toBeLessThan(20)
    const returnQtyInput = page.getByLabel(/Return quantity for/).first()
    expect(await activeLabel(page)).toMatch(/^Return quantity for/)
    const maxQty = Number((await returnQtyInput.getAttribute('max')) ?? '0')
    expect(maxQty).toBeGreaterThan(0)
    const returnQty = Math.min(2, maxQty)
    await page.keyboard.type(String(returnQty))
    keys += String(returnQty).length

    // Tab → refund mode → reason → Create return; Enter submits once.
    await press('Tab')
    expect(await activeLabel(page)).toBe('return-mode')
    await press('Tab')
    await page.keyboard.type('SYS-02 keyboard return journey')
    keys += 'SYS-02 keyboard return journey'.length
    await press('Tab')
    await expect(page.getByRole('button', { name: 'Create return' })).toBeFocused()
    await press('Enter')
    const returns = page.getByTestId('returns-section')
    await expect(returns).toContainText('RET-', { timeout: 15000 })
    await expect(returns).toContainText('SYS-02 keyboard return journey')
    const elapsed = Date.now() - started

    // Escape closes the detail and returns focus to the row's Open button; the URL drops the selection.
    await press('Escape')
    await expect(detailPanel).toHaveCount(0)
    await expect(openButton).toBeFocused()
    await expect(page).not.toHaveURL(/sale=/)

    // Reload after reopening: the selected invoice is restored from the URL.
    await press('Enter')
    await expect(detailPanel).toBeVisible()
    await expect(page).toHaveURL(/sale=/)
    await page.reload()
    await expect(page.getByTestId('invoice-detail')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('invoice-detail')).toContainText(invoiceNo)
    await expect(page.getByLabel('Invoice number')).toHaveValue(invoiceNo)

    console.log(`[SYS-02 measured] invoice search→detail→return: ${keys} keys, ${elapsed} ms, ${tabsToReturn} Tabs to the return field`)
  })
})

test.describe('SYS-02 pilot UX — keyboard-only report and expiry lookups', () => {
  test('Alt+Shift+P lands on the report tab, arrows switch reports, a preset sets the range, and Alt+Shift+E toggles the expiry window — all by keyboard', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/')
    await page.waitForSelector('.ov-card')

    let keys = 0
    const press = async (key: string) => {
      keys += 1
      await page.keyboard.press(key)
    }
    const started = Date.now()

    // 1. Reports: shortcut → tab arrows → preset.
    await press('Alt+Shift+P')
    await expect(page).toHaveURL(/\/reports$/)
    await expect(page.getByRole('tab', { name: /Owner dashboard/ })).toBeFocused()
    for (let index = 0; index < 5; index++) await press('ArrowRight') // dashboard → inventory → tax → profit → abc → sales
    const salesTab = page.getByRole('tab', { name: /Sales summary/ })
    await expect(salesTab).toHaveAttribute('aria-selected', 'true')
    await expect(salesTab).toBeFocused()
    for (let index = 0; index < 10; index++) await press('Tab') // From (4 date segments) → To (4) → Business day → Last 7 days
    const last7 = page.getByRole('button', { name: 'Last 7 days' })
    await expect(last7).toBeFocused()
    await press('Enter')
    await expect(last7).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByLabel('From')).toHaveValue('2026-12-16')
    await expect(page).toHaveURL(/from=2026-12-16/)
    await page.waitForSelector('[data-testid="report-sales"]')
    const reportElapsed = Date.now() - started
    const reportKeys = keys

    // 2. Expiry: shortcut → the queue tab → 30-day window; the choice is persisted in the URL and survives a reload.
    await press('Alt+Shift+E')
    await expect(page).toHaveURL(/\/expiry$/)
    await press('Tab')
    await expect(page.locator('#expiry-panel-tab-queue')).toBeFocused()
    await press('Tab')
    const thirty = page.getByRole('button', { name: '30 days' })
    await expect(thirty).toBeFocused()
    await press('Enter')
    await expect(thirty).toHaveAttribute('aria-pressed', 'true')
    await expect(page).toHaveURL(/window=30/)
    await page.reload()
    await expect(page.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page).toHaveURL(/window=30/)
    const expiryElapsed = Date.now() - started

    console.log(`[SYS-02 measured] reports lookup: ${reportKeys} keys, ${reportElapsed} ms; expiry window (incl. reload): ${keys - reportKeys} keys, ${expiryElapsed - reportElapsed} ms`)
  })
})

test.describe('SYS-02 pilot UX — persisted filters, tab, selection and scroll', () => {
  test('invoice search, report dates, closing selection, scanner/settings tabs, receiving filters, catalogue search and scroll position survive a reload', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)

    // --- Closing: close the current shift and reopen one so a closed shift exists for the selection test.
    const current = await apiCall<{ shift: { id: string } | null; expectedCashPaise: number | null }>(page, '/shifts/current')
    if (current.shift) {
      await apiCall(page, `/shifts/${current.shift.id}/close`, {
        method: 'POST',
        body: { countedCashPaise: current.expectedCashPaise ?? 0, idempotencyKey: `sys02-close-${Date.now()}`, notes: 'SYS-02 persistence journey' },
      })
    }
    await apiCall(page, '/shifts/open', {
      method: 'POST',
      body: { openingCashPaise: 150000, notes: 'SYS-02 reopened after persistence journey', idempotencyKey: `sys02-reopen-${Date.now()}` },
    })

    await page.goto('/closing?shiftStatus=closed')
    await expect(page.getByRole('heading', { name: 'Daily close', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Closed', exact: true })).toHaveAttribute('aria-pressed', 'true')
    const viewSummary = page.getByRole('button', { name: /View summary/ }).first()
    await expect(viewSummary).toBeVisible()
    await viewSummary.click()
    await expect(page.getByTestId('shift-detail')).toBeVisible()
    await expect(page).toHaveURL(/shift=[0-9a-f-]+/)
    await page.reload()
    await expect(page.getByTestId('shift-detail')).toBeVisible({ timeout: 15000 })
    await expect(page.getByRole('button', { name: 'Closed', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page).toHaveURL(/shift=/)

    // --- Scanner: the Devices & pairing tab is restored.
    await page.goto('/scanner?tab=devices')
    await expect(page.getByRole('tab', { name: /Devices & pairing/ })).toHaveAttribute('aria-selected', 'true')
    await page.reload()
    await expect(page.getByRole('tab', { name: /Devices & pairing/ })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('heading', { name: 'Pair a shop Android phone' })).toBeVisible()

    // --- Settings: the selected section is restored.
    await page.goto('/settings?tab=users')
    await expect(page.getByRole('heading', { name: 'Staff accounts and roles' })).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Staff accounts and roles' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Users & roles/ })).toHaveAttribute('aria-current', 'page')

    // --- Receiving: the applied status filter is restored (and can be cleared).
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toBeVisible()
    await page.getByLabel('Purchase status filter').selectOption('draft')
    await page.locator('.supply-toolbar button[type="submit"]').click()
    await expect(page).toHaveURL(/status=draft/)
    await page.reload()
    await expect(page.getByLabel('Purchase status filter')).toHaveValue('draft')
    await expect(page.locator('.supply-active-filters')).toContainText('Draft')
    await page.locator('.supply-active-filters').getByRole('button', { name: 'Clear filters' }).click()
    await expect(page).not.toHaveURL(/status=draft/)

    // --- Invoices: the invoice-number filter is restored.
    await page.goto('/invoices')
    await page.getByLabel('Invoice number').fill('DEMO')
    await page.getByLabel('Invoice number').press('Enter')
    await expect(page).toHaveURL(/invoiceNo=DEMO/)
    await page.reload()
    await expect(page.getByLabel('Invoice number')).toHaveValue('DEMO')
    await expect(page).toHaveURL(/invoiceNo=DEMO/)

    // --- Reports: a non-default date range is restored; the default range keeps the URL clean.
    await page.goto('/reports?tab=sales')
    await expect(page.getByRole('heading', { name: 'Reports & exports', exact: true })).toBeVisible()
    await expect(page.getByLabel('From')).toHaveValue(BUSINESS_DATE)
    await page.getByLabel('From').fill('2026-12-01')
    await expect(page).toHaveURL(/from=2026-12-01/)
    await page.reload()
    await expect(page.getByLabel('From')).toHaveValue('2026-12-01')
    await expect(page.getByRole('tab', { name: /Sales summary/ })).toHaveAttribute('aria-selected', 'true')

    // --- Catalogue: ?q= is restored.
    await page.goto('/catalogue?q=Demo%20Para')
    await expect(page.getByRole('searchbox', { name: 'Search medicines' })).toHaveValue('Demo Para')
    await page.reload()
    await expect(page.getByRole('searchbox', { name: 'Search medicines' })).toHaveValue('Demo Para')

    // --- Scroll memory: a long page returns to the same position after reload.
    await page.goto('/help')
    await expect(page.getByRole('heading', { name: 'Keyboard & scanner guide', exact: true })).toBeVisible()
    await page.waitForTimeout(500)
    await page.evaluate(() => window.scrollTo(0, 900))
    await page.waitForTimeout(350)
    expect(await page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThan(800)
    await page.reload()
    await expect.poll(async () => page.evaluate(() => Math.round(window.scrollY)), { timeout: 6000 }).toBeGreaterThanOrEqual(880)
    await expect.poll(async () => page.evaluate(() => Math.round(window.scrollY)), { timeout: 6000 }).toBeLessThanOrEqual(905)
  })
})

test.describe('SYS-02 pilot UX — long names, long errors & overlays', () => {
  test('long medicine/customer names and a long search error wrap inside the layout at 1024 and 1093 without covering the bill total or primary action', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)

    const stamp = Date.now().toString().slice(-6)
    const longName = `SYS02 Long Name ${stamp} ${'Synthetic Paracetamol Combination Tablet '.repeat(4)}`.trim().slice(0, 200)
    const sku = `SYS02-LONG-${stamp}`
    await apiCall(page, '/products', {
      method: 'POST',
      body: {
        skuCode: sku,
        name: longName,
        packSizeBase: 10,
        packLabel: 'Strip of 10 tablets — long synthetic pack description for layout testing',
        baseUnitLabel: 'tablet',
        barcode: null,
        rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic SYS-02 layout fixture' },
      },
    })
    const longCustomer = `SYS02 Long Customer ${stamp} ${'Synthetic Trade and Retail Enterprises '.repeat(2)}`.trim().slice(0, 120)
    const phone = `9${String(stamp).padStart(9, '0')}`.slice(0, 10)
    await apiCall(page, '/customers', { method: 'POST', body: { name: longCustomer, phone, consent: true } })

    const saleable = await apiCall<{ items: Array<{ id: string; name: string; skuCode: string; totalSaleable: number }> }>(
      page,
      '/products?status=active&limit=200',
    )
    const stockProduct = saleable.items.find((item) => item.totalSaleable >= 4)
    if (!stockProduct) throw new Error('No saleable synthetic product for the long-error billing check')

    for (const [width, height] of [[1024, 768], [1093, 614]] as const) {
      await page.setViewportSize({ width, height })

      // Long medicine name in the catalogue result table.
      await page.goto(`/catalogue?q=${encodeURIComponent(sku)}`)
      await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()
      const medicineRow = page.locator('.ops-table tbody tr').filter({ hasText: `SYS02 Long Name ${stamp}` }).first()
      await expect(medicineRow).toBeVisible({ timeout: 15000 })
      expect(await noHorizontalOverflow(page), `catalogue long name at ${width}x${height}`).toBe(true)
      const medicineBox = await medicineRow.boundingBox()
      expect(medicineBox, 'long-name row has a layout box').not.toBeNull()
      expect((medicineBox?.x ?? -1) >= 0 && (medicineBox?.x ?? 0) + (medicineBox?.width ?? 0) <= width + 1, 'long-name row stays inside the viewport').toBe(true)

      // Long customer name in the customer search results.
      await page.goto('/customers')
      await page.getByRole('searchbox', { name: 'Search customers' }).fill(`SYS02 Long Customer ${stamp}`)
      await page.getByRole('searchbox', { name: 'Search customers' }).press('Enter')
      const customerRow = page.locator('.ops-table tbody tr').filter({ hasText: `SYS02 Long Customer ${stamp}` }).first()
      await expect(customerRow).toBeVisible({ timeout: 15000 })
      expect(await noHorizontalOverflow(page), `customers long name at ${width}x${height}`).toBe(true)
      const customerBox = await customerRow.boundingBox()
      expect((customerBox?.x ?? -1) >= 0 && (customerBox?.x ?? 0) + (customerBox?.width ?? 0) <= width + 1, 'long-customer row stays inside the viewport').toBe(true)

      // Add a real line first so the bill total and the primary Post action are showing, then
      // simulate a long server error on the next lookup: it must wrap and never cover them.
      await page.goto('/billing')
      const search = page.getByLabel('Search products')
      await expect(search).toBeFocused()
      await search.fill(stockProduct.skuCode)
      await expect(page.getByTestId('product-result').first()).toBeVisible({ timeout: 10000 })
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('bill-total')).toBeVisible()
      await page.keyboard.press('Escape') // leave the quantity field → focus returns to search
      await expect(search).toBeFocused()

      const longError = `The local medicine index could not be read: ${'the synthetic fixture directory is unavailable on this PC. '.repeat(6)}`
      await page.route(/\/api\/products\?/, (route) =>
        route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: longError } }) }),
      )
      await page.keyboard.type('ZZZ-SYS02')
      await page.keyboard.press('Enter')
      const alert = page.locator('.pos-search-message .alert')
      await expect(alert).toContainText('synthetic fixture directory is unavailable', { timeout: 10000 })
      await expect(alert).toContainText('could not be read')
      await page.waitForTimeout(250)
      expect(await noHorizontalOverflow(page), `billing long error at ${width}x${height}`).toBe(true)
      const alertBox = await alert.boundingBox()
      expect(alertBox, 'long error has a layout box').not.toBeNull()
      expect((alertBox?.x ?? -1) >= 0 && (alertBox?.x ?? 0) + (alertBox?.width ?? 0) <= width + 1, 'long error stays inside the viewport').toBe(true)
      expect((alertBox?.height ?? 0) > 0).toBe(true)

      const totalBox = await boxOf(page, '[data-testid="bill-total"]')
      if (alertBox && totalBox) expect(overlaps(alertBox, totalBox), 'long error must not cover the bill total').toBe(false)
      await expect(page.getByRole('button', { name: /Post sale/ })).toBeVisible()
      await expect(page.getByRole('button', { name: /Post sale/ })).toBeInViewport()
      await page.unroute(/\/api\/products\?/)
    }

    await page.setViewportSize({ width: 1366, height: 768 })

    // Recover after the simulated error: a real lookup works again without a reload.
    await page.goto('/billing')
    await page.getByLabel('Search products').fill(stockProduct.skuCode)
    await expect(page.getByTestId('product-result').first()).toBeVisible({ timeout: 10000 })
    await page.keyboard.press('Escape')
  })
})

test.describe('SYS-02 pilot UX — remaining screens at 1024 and the 125% equivalent', () => {
  test('cold chain, labels, scanner, orders, prescriptions, suppliers, imports, migrations, settings and help hold 1024×768 and 1093×614; primary actions stay reachable', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    const routes: Array<{ path: string; heading: RegExp; ready?: string }> = [
      { path: '/cold-chain', heading: /Cold chain & temperature/ },
      { path: '/offers', heading: /Offers & quotations/ },
      { path: '/labels', heading: /Labels & barcodes/ },
      { path: '/scanner', heading: /Android invoice scanner/ },
      { path: '/orders', heading: /Phone & message orders/ },
      { path: '/prescriptions', heading: /Prescription workspace/ },
      { path: '/suppliers', heading: /Suppliers & payables/ },
      { path: '/imports', heading: /Opening import/ },
      { path: '/migrations', heading: /Legacy ERP migration/ },
      { path: '/settings', heading: /Settings/ },
      { path: '/help', heading: /Keyboard & scanner guide/ },
    ]

    for (const [width, height] of [[1024, 768], [1093, 614]] as const) {
      await page.setViewportSize({ width, height })
      for (const route of routes) {
        await page.goto(route.path)
        await expect(page.getByRole('heading', { level: 1, name: route.heading })).toBeVisible()
        if (route.ready) await page.waitForSelector(route.ready)
        await page.waitForTimeout(180)
        expect(await noHorizontalOverflow(page), `${route.path} at ${width}x${height}`).toBe(true)
      }

      // Receiving, reorder and expiry: keep their primary action / window controls above the fold.
      await page.goto('/receiving')
      await expect(page.getByRole('button', { name: /New purchase draft/ }).first()).toBeInViewport()
      await page.goto('/reorder')
      await expect(page.getByRole('button', { name: /Add shortage/ }).first()).toBeInViewport()
      await expect(page.getByRole('tab', { name: /Reorder proposals/ })).toBeInViewport()
      await page.goto('/expiry')
      await expect(page.getByRole('button', { name: '90 days' })).toBeInViewport()
      await expect(page.getByRole('tab', { name: /Expiry queue/ })).toBeInViewport()

      // Scanner: Import file and the pairing tab are visible; on Devices & pairing the Generate action is above the fold.
      await page.goto('/scanner')
      await expect(page.getByRole('button', { name: 'Import file', exact: true })).toBeInViewport()
      await page.getByRole('tab', { name: /Devices & pairing/ }).click()
      await expect(page.getByRole('heading', { name: 'Pair a shop Android phone' })).toBeVisible()
      await expect(page.getByRole('button', { name: /Generate pairing code/ })).toBeInViewport()

      // Settings → Backup & restore: health + the jump to manual backup are above the fold and the jump lands on Back up now.
      // The earlier iteration scrolled this route (jump click), so clear the tab's scroll memory for a top-of-page check.
      await page.evaluate(() => window.sessionStorage.removeItem('pharmacy.scroll.v1'))
      await page.goto('/settings?tab=backup')
      await expect(page.getByRole('heading', { name: 'Backup health' })).toBeVisible()
      const jump = page.getByRole('button', { name: /Go to manual backup/ })
      await expect(jump).toBeInViewport()
      await jump.click()
      await expect(page.getByTestId('backup-now')).toBeInViewport()

      // Help: the in-app guide's primary action is in view and the guide itself is reachable from the sidebar.
      await page.goto('/help')
      await expect(page.getByRole('button', { name: /Open shortcut overlay/ })).toBeInViewport()
      await expect(page.getByRole('link', { name: 'Keyboard & scanner guide' }).first()).toBeVisible()
    }

    await page.setViewportSize({ width: 1366, height: 768 })
  })
})

test.describe('SYS-02 pilot UX — focus, menu & overlay audit', () => {
  test('the account menu supports ArrowDown/ArrowUp/Escape and returns focus; F1 overlay traps Tab and its full-guide action opens /help', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/')
    await page.waitForSelector('.ov-card')

    const chip = page.locator('.user-chip')
    await chip.focus()
    await page.keyboard.press('ArrowDown')
    const menu = page.getByRole('menu', { name: 'Account menu' })
    await expect(menu).toBeVisible()
    expect(await activeLabel(page)).toContain('Keyboard & scanner guide')
    await page.keyboard.press('ArrowDown')
    expect(await activeLabel(page)).toContain('Lock workspace')
    await page.keyboard.press('ArrowUp')
    expect(await activeLabel(page)).toContain('Keyboard & scanner guide')
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(chip).toBeFocused()

    // F1 opens the one published shortcut overlay; Tab stays inside it.
    await page.keyboard.press('F1')
    const guide = page.getByTestId('shortcut-guide')
    await expect(guide).toBeVisible()
    await expect(guide).toBeFocused()
    for (let index = 0; index < 6; index++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="shortcut-guide"]')))).toBe(true)
    }

    // The overlay's full-guide button opens the in-app guide without the mouse.
    const fullGuide = guide.getByRole('button', { name: /Full keyboard & scanner guide/ })
    await fullGuide.focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/help$/)
    await expect(page.getByRole('heading', { name: 'Keyboard & scanner guide', exact: true })).toBeVisible()

    // The in-app guide opens the same overlay with ? and Escape closes it.
    await page.keyboard.press('Shift+/')
    await expect(page.getByTestId('shortcut-guide')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('shortcut-guide')).toHaveCount(0)
  })
})

test.describe('SYS-02 pilot UX — late autofocus timer never wipes typed text', () => {
  test('typing immediately after /catalogue mounts survives the late SearchForm autofocus (delayed 40 ms timer regression)', async ({ page }) => {
    // Deterministic race: delay only the catalogue's 40 ms SearchForm autofocus.
    // Before the fix the timer selected the just-typed query, so the next keys
    // replaced it (full suite symptom: the search box held only “ra”).
    await page.addInitScript(() => {
      const nativeSetTimeout = window.setTimeout.bind(window)
      window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        const next = timeout === 40 && window.location.pathname === '/catalogue' ? 700 : timeout
        return nativeSetTimeout(handler, next, ...args)
      }) as typeof window.setTimeout
    })
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/catalogue')
    const search = page.getByRole('searchbox', { name: 'Search medicines' })
    await expect(search).toBeFocused()
    await page.keyboard.type('Demo')
    await page.waitForTimeout(950) // the delayed timer fires here and must not select the typed text
    await page.keyboard.type(' Para')
    await expect(search).toHaveValue('Demo Para')
    await page.keyboard.press('Enter')
    await expect(page.getByText(/Showing 2 of 2 medicines/)).toBeVisible()
  })
})
