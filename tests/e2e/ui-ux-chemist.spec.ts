import { test, expect, type Page } from '@playwright/test'

/**
 * Cross-module chemist UX follow-up (task-52 / SYS-02 #72).
 *
 * Runs last (file name sorts after ui-supply) and is tolerant of records created
 * by the earlier journeys; every test creates only its own synthetic activity.
 * Covers: collapsible navigation, the published shortcut guide, the compact
 * actionable Overview + card drill-downs + redaction, keyboard-only lookups and
 * checkout (no pointer clicks), keyboard-only daily close with the stale
 * expected-cash race, an external-close refresh, keyboard-selectable rows, and
 * 1024×768 + 125%-equivalent (1093×614) layouts.
 */

const BUSINESS_DATE = '2026-12-22'

function formatPaise(paise: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(paise / 100)
}

function formatVariance(paise: number): string {
  if (paise === 0) return formatPaise(0)
  return `${paise > 0 ? '+' : '-'}${formatPaise(Math.abs(paise))}`
}

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function signOut(page: Page): Promise<void> {
  await page.locator('.user-chip').click()
  await expect(page.getByRole('menu', { name: 'Account menu' })).toBeVisible()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}

interface ApiInit {
  method?: 'GET' | 'POST'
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

/** Make sure a shift is open (opening ₹2,000 if none) and return its expected cash. */
async function ensureOpenShift(page: Page): Promise<{ id: string; expectedCashPaise: number }> {
  const current = await apiCall<{ shift: { id: string } | null; expectedCashPaise: number | null }>(page, '/shifts/current')
  if (current.shift) return { id: current.shift.id, expectedCashPaise: Number(current.expectedCashPaise) }
  const opened = await apiCall<{ shift: { id: string }; expectedCashPaise: number }>(page, '/shifts/open', {
    method: 'POST',
    body: { openingCashPaise: 200000, notes: 'Chemist UX E2E keyboard shift', idempotencyKey: `ux-open-${Date.now()}` },
  })
  return { id: opened.shift.id, expectedCashPaise: Number(opened.expectedCashPaise) }
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

test.describe('Chemist UX follow-up — shell, shortcuts, compact overview', () => {
  test('navigation collapses and its state persists; the shortcut guide opens from ? and the topbar, traps focus, closes with Escape and global shortcuts navigate', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    const sidebar = page.getByRole('complementary', { name: 'Workspace navigation' })
    await expect(sidebar).toBeVisible()
    await expect(page.locator('.app-shell.shell-compact')).toHaveCount(0)

    // Collapse from the topbar; labels stay available as accessible names + tooltips, and the rail shrinks.
    await page.getByRole('button', { name: 'Collapse navigation' }).click()
    await expect(page.locator('.app-shell.shell-compact')).toHaveCount(1)
    await expect(sidebar).toHaveClass(/sidebar-collapsed/)
    await expect(page.getByRole('link', { name: 'Counter billing' })).toHaveAttribute('title', 'Counter billing')
    const collapsedBox = await sidebar.boundingBox()
    expect(collapsedBox?.width ?? 0).toBeLessThan(100)

    // Persisted across reload.
    await page.reload()
    await expect(page.locator('.app-shell.shell-compact')).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Expand navigation' })).toBeVisible()

    // Alt+Shift+M toggles the rail from the keyboard; expand again so later checks see labels.
    await page.keyboard.press('Alt+Shift+M')
    await expect(page.locator('.app-shell.shell-compact')).toHaveCount(0)
    await page.keyboard.press('Alt+Shift+M')
    await expect(page.locator('.app-shell.shell-compact')).toHaveCount(1)
    await page.getByRole('button', { name: 'Expand navigation' }).click()
    await expect(page.locator('.app-shell.shell-compact')).toHaveCount(0)

    // Keyboard shortcut guide from the topbar button: focus moves into the dialog, Tab stays trapped, Escape closes and returns focus.
    const guideButton = page.getByRole('button', { name: 'Keyboard shortcuts' })
    await guideButton.click()
    const guide = page.getByTestId('shortcut-guide')
    await expect(guide).toBeVisible()
    await expect(guide.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible()
    await expect(guide).toContainText('New bill — counter billing')
    await expect(guide).toContainText('Collapse or expand the navigation sidebar')
    await expect(guide).toContainText('Post the sale')
    for (let index = 0; index < 6; index++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="shortcut-guide"]')))).toBe(true)
    }
    await page.keyboard.press('Escape')
    await expect(guide).toHaveCount(0)
    await expect(guideButton).toBeFocused()

    // `?` opens the guide when not typing; Escape closes it. Alt+Shift+K does the same.
    await page.keyboard.press('Shift+/')
    await expect(guide).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(guide).toHaveCount(0)
    await page.keyboard.press('Alt+Shift+K')
    await expect(guide).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(guide).toHaveCount(0)

    // Global navigation shortcuts: Alt+Shift+B opens counter billing; Alt+Shift+O returns to the overview.
    await page.keyboard.press('Alt+Shift+B')
    await expect(page).toHaveURL(/\/billing$/)
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await page.keyboard.press('Alt+Shift+O')
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
  })

  test('owner overview is compact and actionable above the fold at 1024 and the 125% equivalent, and cards drill to their sources', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.waitForSelector('[data-testid="ov-card-sales"]')

    for (const [width, height] of [[1024, 768], [1093, 614]] as const) {
      await page.setViewportSize({ width, height })
      await page.goto('/')
      await page.waitForSelector('[data-testid="ov-card-sales"]')
      // The oversized readiness banner / cards are gone.
      await expect(page.getByText('Workspace readiness')).toHaveCount(0)
      await expect(page.locator('.overview-banner')).toHaveCount(0)
      await expect(page.getByText('is running on this PC.')).toHaveCount(0)

      const boxes = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('.ov-card')).map((element) => ({
          id: element.dataset.testid ?? '',
          bottom: Math.round(element.getBoundingClientRect().bottom),
        })),
      )
      expect(boxes).toHaveLength(8)
      for (const box of boxes) expect(box.bottom, `${box.id} bottom at ${width}x${height}`).toBeLessThanOrEqual(height)
      const newBill = await page.getByTestId('ov-quick-billing').boundingBox()
      expect(newBill!.y + newBill!.height).toBeLessThanOrEqual(height)
      expect(await noHorizontalOverflow(page)).toBe(true)
    }

    await page.setViewportSize({ width: 1366, height: 768 })

    // Card drill-downs land on the filtered source, not on a generic page.
    await page.goto('/')
    await page.getByTestId('ov-card-expiring').click()
    await expect(page).toHaveURL(/\/expiry\?window=30$/)
    await expect(page.getByRole('heading', { name: 'Expiry & supplier returns' })).toBeVisible()
    await expect(page.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true')

    await page.goto('/')
    await page.getByTestId('ov-card-sales').click()
    await expect(page).toHaveURL(/\/reports\?tab=sales$/)
    await page.waitForSelector('[data-testid="report-sales"]')
    await expect(page.getByRole('tab', { name: /Sales summary/ })).toHaveAttribute('aria-selected', 'true')

    await page.goto('/')
    await page.getByTestId('ov-card-shortages').click()
    await expect(page).toHaveURL(/\/reorder$/)
    await expect(page.getByRole('heading', { name: 'Short book & purchase orders' })).toBeVisible()

    await page.goto('/')
    await page.getByTestId('ov-card-open-shift').click()
    await expect(page).toHaveURL(/\/closing$/)
    await expect(page.getByRole('heading', { name: 'Daily close', exact: true })).toBeVisible()
  })

  test('cashier lands in counter billing; cashier/pharmacist overviews stay redacted; stock clerk overview is role-restricted', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeVisible()

    await page.goto('/')
    await page.waitForSelector('.ov-card')
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
    await expect(page.getByText('Redacted view for your role')).toBeVisible()
    await expect(page.getByText('Financial figures are hidden for your role')).toBeVisible()
    await expect(page.locator('.ov-card')).toHaveCount(6)
    await expect(page.getByTestId('ov-card-sales')).toHaveCount(0)
    await expect(page.getByTestId('ov-card-supplier-dues')).toHaveCount(0)
    await expect(page.getByTestId('ov-card-collections')).toBeVisible()
    await expect(page.getByTestId('ov-card-claims')).toBeVisible()
    await signOut(page)

    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    await page.waitForSelector('.ov-card')
    await expect(page.getByText('Redacted view for your role')).toBeVisible()
    await expect(page.locator('.ov-card')).toHaveCount(6)
    await expect(page.getByTestId('ov-card-sales')).toHaveCount(0)
    await signOut(page)

    await signIn(page, 'stockclerk', 'Stock#2026')
    await expect(page.getByText('Your role does not include the owner dashboard.')).toBeVisible()
    await expect(page.locator('.ov-card')).toHaveCount(0)
    await expect(page.getByTestId('ov-quick-receiving')).toBeVisible()
    await expect(page.getByTestId('ov-quick-billing')).toHaveCount(0)
    await expect(page.getByTestId('ov-quick-closing')).toHaveCount(0)
  })
})

test.describe('Chemist UX follow-up — keyboard journeys', () => {
  test('keyboard-only medicine lookup and checkout: / focuses search, arrows choose a result, Enter adds it, Ctrl+Enter posts exactly one sale', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await ensureOpenShift(page)
    await page.goto('/billing')

    const search = page.getByLabel('Search products')
    await expect(search).toBeFocused()
    const before = await apiCall<{ total: number }>(page, `/sales?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}&limit=1`)

    // Lookup with the keyboard only (no mouse, no fill helpers).
    await page.keyboard.type('Demo Vitamin C')
    const result = page.getByTestId('product-result').filter({ hasText: 'Demo Vitamin C' }).first()
    await expect(result).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await expect(result).toHaveAttribute('data-active', 'true')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')

    // Enter added the highlighted variant, cleared the search and moved focus to its quantity field.
    await expect(page.getByTestId('cart-line').filter({ hasText: 'Demo Vitamin C' })).toBeVisible()
    await expect(search).toHaveValue('')
    await expect(page.getByLabel('Quantity for Demo Vitamin C')).toBeFocused()
    await expect(page.getByTestId('bill-total')).toHaveText('₹42.00')

    // Enter in the quantity field confirms the displayed FEFO lot allocation and returns focus to search.
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('lots-confirmed')).toContainText('VC-A')
    await expect(search).toBeFocused()

    // Confirmed lots + controlled cash auto-fill make Ctrl+Enter post. Press it twice quickly: the in-flight guard allows one sale.
    await page.keyboard.press('Control+Enter')
    await page.keyboard.press('Control+Enter')
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    await expect(success.getByRole('heading', { name: 'Sale posted' })).toBeVisible()

    const after = await apiCall<{ total: number }>(page, `/sales?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}&limit=1`)
    expect(after.total).toBe(before.total + 1)

    // Let any (incorrect) duplicate in-flight request settle before asserting the count again.
    await page.waitForTimeout(500)
    const settled = await apiCall<{ total: number }>(page, `/sales?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}&limit=1`)
    expect(settled.total).toBe(before.total + 1)
  })

  test('keyboard-only daily close: counted cash autofocus, Enter closes, and a stale expected amount refreshes with counted cash + reason kept', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    const shift = await ensureOpenShift(page)
    await page.goto('/closing')
    await page.waitForSelector('[data-testid="current-shift"]')

    const counted = page.getByLabel(/Counted cash/)
    await expect(counted).toBeFocused()
    await expect(page.getByTestId('close-expected')).toHaveText(formatPaise(shift.expectedCashPaise))
    // The variance-reason field is always visible (PR105 finding: it used to appear only when the locally computed variance was non-zero).
    await expect(page.getByLabel(/Variance reason/)).toBeVisible()

    // The drawer changes after this page loaded: another operator records a ₹100 expense.
    await apiCall(page, '/expenses', {
      method: 'POST',
      body: { category: 'Cleaning', amountPaise: 10000, note: 'Recorded while the close page was open', idempotencyKey: `ux-race-expense-${Date.now()}` },
    })
    const freshExpected = shift.expectedCashPaise - 10000
    const staleCounted = (shift.expectedCashPaise / 100).toFixed(2)

    // Type the OLD expected amount as counted cash and press Enter.
    await page.keyboard.type(staleCounted)
    await page.keyboard.press('Enter')

    // The server refuses without a reason; the UI refreshes expected, keeps the counted value and moves focus to the reason field.
    await expect(page.getByTestId('close-expected')).toHaveText(formatPaise(freshExpected))
    await expect(page.getByTestId('variance-preview')).toHaveText(formatVariance(10000))
    await expect(counted).toHaveValue(staleCounted)
    await expect(page.getByLabel(/Variance reason/)).toBeFocused()
    await expect(page.getByText(/The drawer changed since this page loaded/).first()).toBeVisible()

    await page.keyboard.type('₹100 excess from a late cash sale')
    await page.keyboard.press('Enter')
    await expect(page.getByText('Shift closed with a recorded variance')).toBeVisible()
    const detail = page.locator('[data-testid="shift-detail"]')
    await expect(detail).toContainText('₹100 excess from a late cash sale')
    await expect(detail).toContainText('+₹100.00')
    await expect(detail).toContainText('₹100.00')

    // PR109 follow-up: the notice states where the summary really is (below the Recent shifts list, not
    // directly below the banner), repeats the recorded reason inline, and offers a jump to the summary.
    await expect(page.getByText('full summary is shown below')).toHaveCount(0)
    await expect(page.getByText(/Its closed summary is open below the Recent shifts list/)).toBeVisible()
    await expect(page.getByText(/Reason: “₹100 excess from a late cash sale”/)).toBeVisible()
    const viewClosed = page.getByRole('button', { name: /View closed-shift summary/ })
    await expect(viewClosed).toBeVisible()

    // After the close the opening-cash field is focused; opening the next shift is also keyboard-only.
    const opening = page.getByLabel(/Opening cash/)
    await expect(opening).toBeFocused()
    // The explicit jump scrolls the closed summary into view and focuses its section.
    await viewClosed.click()
    await expect(detail.getByRole('heading', { name: /Shift opened/ })).toBeInViewport()
    await expect(detail).toBeFocused()
    // …and the opening form is still reachable for the next shift by keyboard.
    await opening.focus()
    await page.keyboard.type('1000')
    await page.keyboard.press('Enter')
    await expect(page.getByText('Shift opened', { exact: true })).toBeVisible()
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.getByTestId('close-expected')).toHaveText('₹1,000.00')
  })

  test('a shift already closed elsewhere is refreshed honestly when the stale close is attempted, then reopened by keyboard', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    const shift = await ensureOpenShift(page)
    await page.goto('/closing')
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.getByLabel(/Counted cash/)).toBeFocused()

    // Another operator closes the shift while this page still shows the open drawer.
    await apiCall(page, `/shifts/${shift.id}/close`, {
      method: 'POST',
      body: { countedCashPaise: shift.expectedCashPaise, idempotencyKey: `ux-ext-close-${Date.now()}` },
    })
    await page.keyboard.type((shift.expectedCashPaise / 100).toFixed(2))
    await page.keyboard.press('Enter')

    // SHIFT_ALREADY_CLOSED → the stale close form is withdrawn and the drawer is refreshed from the server.
    await expect(page.getByText('The shift was already closed by another action')).toBeVisible()
    await expect(page.locator('[data-testid="current-shift"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="open-shift-panel"]')).toBeVisible()
    await expect(page.getByLabel(/Counted cash/)).toHaveCount(0)

    // Reopen with the keyboard so the demo is left with an open drawer.
    const opening = page.getByLabel(/Opening cash/)
    await expect(opening).toBeFocused()
    await page.keyboard.type('2000')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[data-testid="current-shift"]')
    await expect(page.getByTestId('close-expected')).toHaveText('₹2,000.00')
  })

  test('keyboard-selectable catalogue rows, expiry window buttons and shortage entry (no pointer clicks)', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')

    // --- Lookup: `/` focuses the primary search, Enter searches, ArrowDown moves into the result rows, Enter opens the record.
    await page.goto('/catalogue')
    const catalogueSearch = page.getByRole('searchbox', { name: 'Search medicines' })
    await expect(catalogueSearch).toBeFocused()
    await page.keyboard.type('Demo Para')
    await page.keyboard.press('Enter')
    const firstView = page.getByRole('button', { name: /View .* record/ }).first()
    await expect(firstView).toBeVisible()
    // Wait for the query to settle before moving focus into the result rows.
    await expect(page.getByText(/Showing 2 of 2 medicines/)).toBeVisible()
    const activeLabel = async (): Promise<string> => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
    await page.keyboard.press('ArrowDown')
    await expect(firstView).toBeFocused()
    const firstLabel = await activeLabel()
    expect(firstLabel).toMatch(/^View .* record$/)
    await page.keyboard.press('ArrowDown')
    await expect.poll(activeLabel).not.toBe(firstLabel)
    const secondLabel = await activeLabel()
    expect(secondLabel).toMatch(/^View .* record$/)
    expect(secondLabel).not.toBe(firstLabel)
    await page.keyboard.press('ArrowUp')
    await expect(firstView).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('[aria-label="Medicine record"]')).toBeVisible()
    // Escape clears the search box (focus stays on it after tabbing back is not asserted).
    await catalogueSearch.focus()
    await page.keyboard.type('zzz-no-such-medicine')
    await page.keyboard.press('Escape')
    await expect(catalogueSearch).toHaveValue('')

    // --- Expiry: deep link selects the 30-day window, and the window chips are keyboard toggles.
    await page.goto('/expiry?window=30')
    await expect(page.getByRole('heading', { name: 'Expiry & supplier returns' })).toBeVisible()
    const thirty = page.getByRole('button', { name: '30 days' })
    await expect(thirty).toHaveAttribute('aria-pressed', 'true')
    const ninety = page.getByRole('button', { name: '90 days' })
    await ninety.focus()
    await page.keyboard.press('Enter')
    await expect(ninety).toHaveAttribute('aria-pressed', 'true')
    await expect(thirty).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByText(/90 days · \d+ shown/)).toBeVisible()

    // --- Reorder: open the shortage form by keyboard, the medicine select is autofocused, fill by keyboard and submit with Enter.
    await page.goto('/reorder')
    await expect(page.getByRole('heading', { name: 'Short book & purchase orders' })).toBeVisible()
    const addShortage = page.getByRole('button', { name: /Add shortage/ }).first()
    await addShortage.focus()
    await page.keyboard.press('Enter')
    const medicine = page.locator('select[name="shortageProduct"]')
    await expect(medicine).toBeFocused()
    await expect(medicine.locator('option').nth(1)).toBeAttached()
    // Native select type-ahead selects the medicine by its visible label (no pointer, no selectOption helper).
    await page.keyboard.type('Demo Azith 250')
    await expect(medicine).toHaveValue(/./)
    await page.keyboard.press('Tab')
    const quantity = page.locator('input[name="shortageQty"]')
    await expect(quantity).toBeFocused()
    await page.keyboard.type('3')
    await page.keyboard.press('Tab')
    await expect(page.locator('input[name="shortageReason"]')).toBeFocused()
    await page.keyboard.type('Keyboard journey — customer waiting')
    await page.keyboard.press('Tab') // Cancel
    await page.keyboard.press('Tab') // Add to shortage book
    await expect(page.getByRole('button', { name: /Add to shortage book/ })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByText(/added to the book\./)).toBeVisible()
  })

  test('a late SearchForm autofocus timer cannot steal focus from a keyboard-selected catalogue row (SYS-02 regression)', async ({ page }) => {
    // Deterministic late-timer race: delay only the catalogue's 40 ms SearchForm
    // autofocus (the other 40 ms timers, if any, are untouched and non-catalogue
    // pages are not delayed). The old unconditional focus()+select() fired here —
    // after ArrowDown had moved focus to the first result button — stole focus
    // back to the search box (screenshot showed "Demo Para" selected) and made
    // the following Enter reopen the search instead of the Medicine record.
    await page.addInitScript(() => {
      const nativeSetTimeout = window.setTimeout.bind(window)
      window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        const next = timeout === 40 && window.location.pathname === '/catalogue' ? 900 : timeout
        return nativeSetTimeout(handler, next, ...args)
      }) as typeof window.setTimeout
    })
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/catalogue')
    const catalogueSearch = page.getByRole('searchbox', { name: 'Search medicines' })
    await expect(catalogueSearch).toBeFocused()
    await page.keyboard.type('Demo Para')
    await page.keyboard.press('Enter')
    const firstView = page.getByRole('button', { name: /View .* record/ }).first()
    await expect(firstView).toBeVisible()
    await expect(page.getByText(/Showing 2 of 2 medicines/)).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await expect(firstView).toBeFocused()
    // Wait past the delayed autofocus timer: it must leave the result button focused
    // and must not select the search query text.
    await page.waitForTimeout(1150)
    await expect(firstView).toBeFocused()
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.tagName ?? '')).toBe('BUTTON')
    await page.keyboard.press('Enter')
    await expect(page.locator('[aria-label="Medicine record"]')).toBeVisible()
  })
})

test.describe('Chemist UX follow-up — purchase entry start by keyboard', () => {
  test('opening a purchase draft by keyboard focuses the supplier and Tab reaches the invoice number; a keyboard-typed value is kept', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/receiving')
    await expect(page.getByRole('heading', { name: 'Receive stock', exact: true })).toBeVisible()

    const newDraft = page.getByRole('button', { name: /New purchase draft/ }).first()
    await newDraft.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'New purchase draft' })).toBeVisible()

    const supplier = page.locator('#purchase-supplier')
    await expect(supplier).toBeFocused()
    await expect(supplier.locator('option').nth(1)).toBeAttached()
    await page.keyboard.type('Demo Distributors')
    await expect(supplier).toHaveValue(/./)

    await page.keyboard.press('Tab')
    const invoiceNo = page.locator('input[name="purchaseInvoiceNo"]')
    await expect(invoiceNo).toBeFocused()
    await page.keyboard.type('UX-KEY-PUR-001')
    await expect(invoiceNo).toHaveValue('UX-KEY-PUR-001')

    // Line lookup is reachable from the same form; typing filters the catalogue results (selection can be finished by keyboard).
    const lineSearch = page.locator('input[name="line-0-search"]')
    await lineSearch.focus()
    await page.keyboard.type('Demo Para 500')
    await expect(page.locator('.supply-product-result').filter({ hasText: 'Demo Para 500' }).first()).toBeVisible()

    // The draft is not submitted by this partial keyboard journey: no accidental posting from stray keys.
    const list = await apiCall<{ total: number }>(page, '/purchases?q=UX-KEY-PUR-001')
    expect(list.total).toBe(0)
  })
})

test.describe('Chemist UX polish regressions — PR109 follow-up (task-61)', () => {
  test('catalogue at 1024 and 125% keeps Medicine + SKU on screen, does not auto-scroll the table, folds pack/classification into the sticky cell, and clearly styles the focused row', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    for (const [width, height] of [[1024, 768], [1093, 614]] as const) {
      await page.setViewportSize({ width, height })
      await page.goto('/catalogue')
      const search = page.getByRole('searchbox', { name: 'Search medicines' })
      await expect(search).toBeFocused()
      await page.keyboard.type('Demo Para')
      await page.keyboard.press('Enter')
      const focusedButton = page.getByRole('button', { name: 'View Demo Para 500 record' })
      await focusedButton.waitFor()
      // Wait for the filtered result set (the unfiltered list also contains this View button).
      await expect(page.getByText(/Showing 2 of 2 medicines/)).toBeVisible()
      await expect(search).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await expect(focusedButton).toBeFocused()

      const state = await page.evaluate(() => {
        const row = Array.from(document.querySelectorAll('tbody tr')).find((candidate) => candidate.textContent?.includes('Demo Para 500'))
        const otherRow = Array.from(document.querySelectorAll('tbody tr')).find((candidate) => candidate !== row)
        const wrap = row?.closest('.table-wrap') as HTMLElement | null
        const name = row?.querySelector('td:first-child strong')
        const sku = row?.querySelector('td:nth-child(2)')
        const focusedCell = row?.querySelector('td')
        const otherCell = otherRow?.querySelector('td')
        return {
          scrollLeft: wrap?.scrollLeft ?? -1,
          scrollWidth: wrap?.scrollWidth ?? -1,
          clientWidth: wrap?.clientWidth ?? -1,
          nameLeft: name?.getBoundingClientRect().left ?? -1,
          nameRight: name?.getBoundingClientRect().right ?? -1,
          skuLeft: sku?.getBoundingClientRect().left ?? -1,
          skuRight: sku?.getBoundingClientRect().right ?? -1,
          focused: row?.matches(':focus-within') ?? false,
          focusedBg: focusedCell ? getComputedStyle(focusedCell).backgroundColor : '',
          otherBg: otherCell ? getComputedStyle(otherCell).backgroundColor : '',
        }
      })
      // No horizontal auto-scroll when ArrowDown focuses the far-right View button.
      expect(state.scrollLeft, `table scrollLeft at ${width}`).toBe(0)
      expect(state.scrollWidth, `table scrollWidth at ${width}`).toBeLessThanOrEqual(state.clientWidth + 1)
      // Medicine + SKU are squarely inside the viewport.
      expect(state.nameLeft, `medicine name left at ${width}`).toBeGreaterThanOrEqual(0)
      expect(state.nameRight, `medicine name right at ${width}`).toBeLessThanOrEqual(width)
      expect(state.skuLeft, `SKU left at ${width}`).toBeGreaterThanOrEqual(0)
      expect(state.skuRight, `SKU right at ${width}`).toBeLessThanOrEqual(width)
      // The focused row is unmistakable: full-strength mint tint + accent rule, unlike the other row.
      expect(state.focused).toBe(true)
      expect(state.focusedBg).toBe('rgb(217, 240, 232)')
      expect(state.focusedBg).not.toBe(state.otherBg)
      // Pack + classification folded into the sticky medicine cell at narrow widths.
      await expect(page.locator('tbody tr').filter({ hasText: 'Demo Para 500' }).first()).toContainText('Strip of 10 tablets · OTC')
    }
  })

  test('the topbar keeps the full store name at 1024, the 125% equivalent (1093×614) and in between', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    for (const [width, height] of [[1024, 768], [1093, 614], [1100, 768], [1120, 768], [1121, 768], [1180, 768], [1366, 768]] as const) {
      await page.setViewportSize({ width, height })
      await page.goto('/')
      await page.waitForSelector('.ov-card')
      const store = await page.evaluate(() => {
        const element = document.querySelector('.topbar-store-name')
        return element ? { text: element.textContent, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth } : null
      })
      expect(store?.text, `store name text at ${width}`).toBe('Demo Chemist & Wellness')
      expect(store!.scrollWidth, `store name truncated at ${width}`).toBeLessThanOrEqual(store!.clientWidth + 1)
      expect(await noHorizontalOverflow(page), `page overflow at ${width}`).toBe(true)
    }
  })
})

test.describe('Chemist UX follow-up — 1024 and 125% equivalent layouts', () => {
  test('key screens hold 1024×768 and 1093×614 without page-level horizontal overflow; the close bar and billing search stay reachable', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)
    const routes: Array<{ path: string; heading: RegExp; ready?: string }> = [
      { path: '/', heading: /Good (morning|afternoon|evening), Demo\./, ready: '[data-testid="ov-card-sales"]' },
      { path: '/billing', heading: /Counter billing/, ready: 'input[aria-label="Search products"]' },
      { path: '/catalogue', heading: /Medicine catalogue/, ready: 'input[type="search"]' },
      { path: '/inventory', heading: /Inventory & lots/, ready: 'input[type="search"]' },
      { path: '/receiving', heading: /Receive stock/ },
      { path: '/reorder', heading: /Short book & purchase orders/ },
      { path: '/expiry', heading: /Expiry & supplier returns/ },
      { path: '/closing', heading: /Daily close/, ready: '[data-testid="current-shift"]' },
      { path: '/reports?tab=dashboard', heading: /Reports & exports/, ready: '[data-testid="report-dashboard"]' },
      { path: '/invoices', heading: /Invoices & returns/ },
      { path: '/customers', heading: /Customers & requests/ },
    ]

    for (const [width, height] of [[1024, 768], [1093, 614]] as const) {
      await page.setViewportSize({ width, height })
      for (const route of routes) {
        await page.goto(route.path)
        await expect(page.getByRole('heading', { level: 1, name: route.heading })).toBeVisible()
        if (route.ready) await page.waitForSelector(route.ready)
        expect(await noHorizontalOverflow(page), `${route.path} at ${width}x${height}`).toBe(true)
      }

      // Closing: the guided close bar (expected, counted, reason, primary action) is above the fold at both sizes.
      await page.goto('/closing')
      await page.waitForSelector('[data-testid="close-shift-bar"]')
      const closeBar = await page.getByTestId('close-shift-bar').boundingBox()
      expect((closeBar?.y ?? 999) + (closeBar?.height ?? 999), `close bar bottom at ${width}x${height}`).toBeLessThanOrEqual(height)
      await expect(page.getByRole('button', { name: /Close shift & reconcile/ })).toBeInViewport()

      // Billing: the primary search is focused and the medicine lookup stays usable at the 125% equivalent.
      await page.goto('/billing')
      await expect(page.getByLabel('Search products')).toBeFocused()
      expect(await noHorizontalOverflow(page)).toBe(true)
    }
  })
})
