import { test, expect, type Page } from '@playwright/test'

/**
 * POS owner-UX follow-up (task-53): keyboard-only three-line checkout, held
 * bills across reload, safe payment/receipt recovery, 1024/125% scaling and a
 * published shortcut guide. Synthetic demo data only; every test creates its
 * own records through the running UI.
 */

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function apiCall<T = any>(page: Page, path: string, init: { method?: 'GET' | 'POST'; body?: unknown } = {}): Promise<T> {
  return page.evaluate(
    async ({ path, init }) => {
      const session = await fetch('/api/auth/session').then((response) => response.json())
      const response = await fetch(`/api${path}`, {
        method: init.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': session.csrfToken ?? '' },
        credentials: 'same-origin',
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`API ${init.method ?? 'GET'} ${path} failed (${response.status}): ${text}`)
      return JSON.parse(text)
    },
    { path, init },
  )
}

function invoiceFromText(text: string): string {
  const match = /DEMO\d{4,}/.exec(text)
  if (!match) throw new Error(`No invoice number in: ${text.slice(0, 200)}`)
  return match[0]
}

/** Add a variant through search → Enter, then confirm its FEFO lots with Enter in the quantity field. */
async function addVariantByKeyboard(page: Page, search: string, name: string, qty?: string): Promise<void> {
  await expect(page.getByLabel('Search products')).toBeFocused()
  await page.keyboard.type(search)
  await expect(page.getByRole('button', { name: `Add ${name}` })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(page.getByLabel(`Quantity for ${name}`)).toBeFocused()
  if (qty) await page.keyboard.type(qty)
  await expect(page.locator('button.pos-confirm-lots')).toBeEnabled()
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Search products')).toBeFocused()
}

test.describe('POS owner UX — keyboard-first counter', () => {
  test('keyboard-only 3-line checkout: lookup → 3 lines → lot confirm → customer → payment → post → receipt', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()

    // 1) Search autofocuses; ↑/↓ moves the highlighted variant row; Enter adds only the highlighted row.
    await expect(page.getByLabel('Search products')).toBeFocused()
    await page.keyboard.type('Para')
    const results = page.getByTestId('product-result')
    // Earlier specs may have added synthetic 'Para…' products, so assert the two demo variants are present and in rank order.
    await expect(results.filter({ hasText: 'Demo Para' })).toHaveCount(2)
    await expect(results.nth(0)).toContainText('Demo Para 500')
    await expect(results.nth(0)).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowDown')
    await expect(results.nth(1)).toContainText('Demo Para 650')
    await expect(results.nth(1)).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('ArrowUp')
    await expect(results.nth(0)).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')

    // 2) Focus moves to the new line's quantity field (selected for overtype). Type 2, Enter confirms the shown FEFO lots.
    await expect(page.getByLabel('Quantity for Demo Para 500')).toBeFocused()
    await page.keyboard.type('2')
    await expect(page.getByTestId('bill-total')).toHaveText('₹60.00')
    await expect(page.getByTestId('lot-allocation')).toContainText('DP500-A')
    await expect(page.getByTestId('action-total')).toHaveText('₹60.00')
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('lots-confirmed')).toContainText('DP500-A × 20')
    await expect(page.getByLabel('Search products')).toBeFocused()

    // 3) Two more variants, keyboard-only: search → Enter → (qty focused) → Enter confirms lots and returns to search.
    await addVariantByKeyboard(page, 'Vitamin', 'Demo Vitamin C')
    await expect(page.getByTestId('lots-confirmed').filter({ hasText: 'VC-A' })).toBeVisible()
    await addVariantByKeyboard(page, 'Cough', 'Demo Cough Syrup')
    await expect(page.getByTestId('lots-confirmed')).toHaveCount(3)
    await expect(page.getByTestId('cart-line')).toHaveCount(3)
    await expect(page.getByTestId('action-total')).toHaveText('₹212.00')
    await expect(page.getByTestId('lots-confirmed').filter({ hasText: 'DP500-A × 20' })).toBeVisible()

    // 4) Optional customer via Alt+C + ArrowDown (no mouse).
    await page.keyboard.press('Alt+c')
    await expect(page.getByLabel('Customer (optional)')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByLabel('Customer (optional)')).not.toHaveValue('')
    await expect(page.getByTestId('action-total')).toHaveText('₹212.00')

    // 5) Payment: Alt+T focuses cash amount; Tab moves to Cash tendered; type 300 → change due ₹88.00.
    await page.keyboard.press('Alt+t')
    await expect(page.getByLabel('Cash amount')).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(page.getByLabel('Cash tendered')).toBeFocused()
    await page.keyboard.type('300')
    await expect(page.getByTestId('tender-summary')).toContainText('Change due ₹88.00')
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')

    // 6) Post → focus lands on Print thermal receipt; Enter prints the server receipt.
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success).toContainText('Demo Para 500')
    await expect(success).toContainText('Demo Vitamin C')
    await expect(success).toContainText('Demo Cough Syrup')
    await expect(success).toContainText('₹212.00')
    await expect(success.getByRole('button', { name: 'Print thermal receipt' })).toBeFocused()
    await page.keyboard.press('Enter')
    const frame = page.frameLocator('iframe[title="Printable receipt"]')
    await expect(frame.locator('body')).toContainText(invoiceNo)
    await expect(frame.locator('body')).toContainText('Demo Cough Syrup')

    // One keyboard-driven invoice, with no mouse clicks in the journey above.
    const list = await apiCall<{ total: number; items: Array<{ invoice_no: string }> }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
    expect(list.items[0].invoice_no).toBe(invoiceNo)
  })

  test('held bill persists across reload; keyboard resume restores lines, lots, customer, discount, round-off and tenders; posting uses the draft', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByLabel('Search products')).toBeFocused()

    await addVariantByKeyboard(page, 'Para 650', 'Demo Para 650')
    await addVariantByKeyboard(page, 'Vitamin', 'Demo Vitamin C')
    await expect(page.getByTestId('cart-line')).toHaveCount(2)

    // Customer, bill discount, round-off and a cash tender value before holding.
    await page.keyboard.press('Alt+c')
    await page.keyboard.press('ArrowDown')
    await expect(page.getByLabel('Customer (optional)')).not.toHaveValue('')
    await page.getByLabel('Bill discount (₹)').fill('2')
    await expect(page.getByTestId('action-total')).toHaveText('₹76.00')
    await page.getByLabel('Round off to nearest rupee').check()
    await expect(page.getByTestId('action-total')).toHaveText('₹76.00')
    await page.getByLabel('Cash tendered').fill('500')
    await expect(page.getByTestId('tender-summary')).toContainText('Change due ₹424.00')
    const beforeHold = await page.getByTestId('action-total').innerText()

    // F2 holds the bill (POST /api/sale-drafts) and clears the counter for the next customer.
    await page.keyboard.press('F2')
    await expect(page.getByText(/Bill held as/)).toBeVisible()
    await expect(page.getByTestId('cart-line')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Held bills (1)' })).toBeVisible()

    // Navigating away and back keeps the held bill (it is a DB sale draft, not route state).
    await page.goto('/invoices')
    await expect(page.getByRole('heading', { name: 'Invoices & returns', exact: true })).toBeVisible()
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await page.waitForTimeout(600)
    await page.keyboard.press('F3')
    await expect(page.getByTestId('held-bills')).toBeVisible()
    await expect(page.locator('.pos-held-resume').first()).toContainText('2 lines')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('held-bills')).toHaveCount(0)

    // Reload: the held bill lives in the sale-drafts table, not just React state.
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await page.waitForTimeout(500)
    await page.keyboard.press('F3')
    const heldPanel = page.getByTestId('held-bills')
    await expect(heldPanel).toBeVisible()
    const firstResume = page.locator('.pos-held-resume').first()
    await expect(firstResume).toBeFocused()
    await expect(firstResume).toContainText('2 lines')
    await expect(firstResume).toContainText('Demo Clinic')
    await page.keyboard.press('Enter')

    // Resume restores every entered value: lines, confirmed lots, customer, discount, round-off, tender.
    await expect(page.getByTestId('cart-line')).toHaveCount(2)
    await expect(page.getByTestId('resumed-bill')).toContainText('Held bill resumed')
    await expect(page.getByLabel('Search products')).toBeFocused()
    await expect(page.getByLabel('Customer (optional)')).not.toHaveValue('')
    await expect(page.getByLabel('Bill discount (₹)')).toHaveValue('2.00')
    await expect(page.getByLabel('Round off to nearest rupee')).toBeChecked()
    await expect(page.getByLabel('Cash tendered')).toHaveValue('500.00')
    await expect(page.getByTestId('lots-confirmed')).toHaveCount(2)
    await expect(page.getByTestId('action-total')).toHaveText(beforeHold)
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()

    // Posting the resumed bill goes through POST /api/sale-drafts/:id/post; the draft becomes posted.
    await page.keyboard.press('Control+Enter')
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success).toContainText('Demo Clinic (Synthetic)')
    await expect(success).toContainText('₹76.00')

    const held = await apiCall<{ items: Array<{ status: string }> }>(page, '/sale-drafts?status=held')
    expect(held.items.filter((draft) => draft.status === 'held')).toHaveLength(0)
    const list = await apiCall<{ total: number; items: Array<{ invoice_no: string; source_draft_id: string | null }> }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
    expect(list.items[0].source_draft_id).toBeTruthy()
  })

  test('a lost post response keeps the cart; retrying reuses the idempotency key, recovers the same invoice and never duplicates the sale', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await addVariantByKeyboard(page, 'Para 500', 'Demo Para 500')
    await expect(page.getByTestId('action-total')).toHaveText('₹30.00')

    const keys: string[] = []
    let posts = 0
    await page.route('**/api/sales', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      posts += 1
      keys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
      if (posts === 1) {
        // The server commits the sale, but the response never reaches the browser.
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        await route.abort('failed')
        return
      }
      await route.continue()
    })

    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')
    const retry = page.getByTestId('retry-post')
    await expect(retry).toBeVisible()
    await expect(page.getByText('Sale not confirmed — safe to retry', { exact: true })).toBeVisible()
    await expect(page.getByText(/Retrying reuses the same idempotency key/)).toBeVisible()
    // No cart loss and no silent reset: the line, its confirmed lots and the total are still on screen.
    await expect(page.getByTestId('cart-line')).toHaveCount(1)
    await expect(page.getByTestId('cart-line')).toContainText('Demo Para 500')
    await expect(page.getByTestId('lots-confirmed')).toContainText('DP500-A')
    await expect(page.getByTestId('action-total')).toHaveText('₹30.00')
    await expect(page.getByTestId('sale-success')).toHaveCount(0)

    await retry.click()
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success).toContainText('Recovered after a retry')
    await expect(success).toContainText('posted once')

    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    // Exactly one invoice with this number exists: the retry replayed the committed sale instead of creating another.
    const list = await apiCall<{ total: number }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
  })

  test('after a lost response, editing the cart and retrying recovers the committed invoice instead of posting a second sale', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await addVariantByKeyboard(page, 'Para 500', 'Demo Para 500')
    await expect(page.getByTestId('action-total')).toHaveText('₹30.00')

    const keys: string[] = []
    let posts = 0
    await page.route('**/api/sales', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      posts += 1
      keys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
      if (posts === 1) {
        // Committed server-side, response lost. The cart is then edited before retrying.
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        await route.abort('failed')
        return
      }
      await route.continue()
    })

    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')
    await expect(page.getByTestId('retry-post')).toBeVisible()
    await expect(page.getByTestId('cart-line')).toHaveCount(1)

    // The first attempt committed: one sale exists under this key before any retry.
    const before = await apiCall<{ total: number; items: Array<{ idempotency_key: string }> }>(page, '/sales?limit=100')
    expect(before.items.filter((sale) => sale.idempotency_key === keys[0])).toHaveLength(1)
    const totalBefore = before.total

    // Edit the cart after the ambiguous failure: qty 1 → 2 and re-confirm the new FEFO allocation.
    await page.getByLabel('Quantity for Demo Para 500').fill('2')
    await expect(page.getByTestId('action-total')).toHaveText('₹60.00')
    await expect(page.getByTestId('lots-confirmed')).toHaveCount(0)
    await page.getByRole('button', { name: 'Confirm lots for Demo Para 500' }).click()
    await expect(page.getByTestId('lots-confirmed')).toContainText('DP500-A × 20')
    await expect(page.getByTestId('lots-confirmed').filter({ hasText: '× 20' })).toBeVisible()
    // The ambiguous state (and its error) survives editing; Post becomes a same-key retry.
    await expect(page.getByTestId('retry-post')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')

    // Same key + changed payload → 409 IDEMPOTENCY_CONFLICT. That proves the earlier attempt posted, so the UI must
    // recover that committed invoice (₹30, qty 1) and must not claim "no sale was posted" or post a second sale.
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    await expect(success).toContainText('Recovered after a retry')
    await expect(success).toContainText('had already posted invoice')
    await expect(success).toContainText('edits made after the failed attempt were not posted')
    await expect(success).toContainText('₹30.00')
    await expect(success).not.toContainText('₹60.00')
    const invoiceNo = invoiceFromText(await success.innerText())
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    await expect(page.getByTestId('cart-line')).toHaveCount(0)

    const after = await apiCall<{ total: number; items: Array<{ idempotency_key: string; invoice_no: string }> }>(page, '/sales?limit=100')
    expect(after.total).toBe(totalBefore) // no second sale
    expect(after.items.filter((sale) => sale.idempotency_key === keys[0])).toHaveLength(1)
    expect(after.items[0].invoice_no).toBe(invoiceNo)
  })

  test('an unconfirmed post pauses Hold and held bills; the same-key retry resolves without a held draft or duplicate sale', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await addVariantByKeyboard(page, 'Para 500', 'Demo Para 500')
    await expect(page.getByTestId('action-total')).toHaveText('₹30.00')

    const keys: string[] = []
    let posts = 0
    await page.route('**/api/sales', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      posts += 1
      keys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
      if (posts === 1) {
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        await route.abort('failed')
        return
      }
      await route.continue()
    })

    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')
    await expect(page.getByTestId('retry-post')).toBeVisible()

    const heldBefore = await apiCall<{ items: Array<{ id: string }> }>(page, '/sale-drafts?status=held')

    // Holding and opening held bills are paused: the key must not be abandoned while the attempt is unresolved.
    await expect(page.getByRole('button', { name: 'Hold bill' })).toBeDisabled()
    await expect(page.getByRole('button', { name: /Held bills \(/ })).toBeDisabled()
    await page.keyboard.press('F2')
    await expect(page.getByText(/Retry the unconfirmed post first/)).toBeVisible()
    await page.keyboard.press('F3')
    await expect(page.getByTestId('held-bills')).toHaveCount(0)
    await expect(page.getByText(/Retry the unconfirmed post first/)).toBeVisible()
    // No draft was created and the cart is untouched.
    const heldAfter = await apiCall<{ items: Array<{ id: string }> }>(page, '/sale-drafts?status=held')
    expect(heldAfter.items.length).toBe(heldBefore.items.length)
    await expect(page.getByTestId('cart-line')).toHaveCount(1)
    await expect(page.getByTestId('lots-confirmed')).toBeVisible()

    // Resolving via the same-key retry replays the committed sale; still no extra invoice and no held draft.
    await page.getByTestId('retry-post').click()
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    await expect(success).toContainText('Recovered after a retry')
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
    const invoiceNo = invoiceFromText(await success.innerText())
    const list = await apiCall<{ total: number }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
    const heldEnd = await apiCall<{ items: Array<{ id: string }> }>(page, '/sale-drafts?status=held')
    expect(heldEnd.items.length).toBe(heldBefore.items.length)
  })

  test('if the committed invoice cannot be located, the conflict blocks Post/Hold honestly and "Check again" recovers it once found', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await addVariantByKeyboard(page, 'Para 500', 'Demo Para 500')
    await expect(page.getByTestId('action-total')).toHaveText('₹30.00')

    const keys: string[] = []
    let posts = 0
    await page.route('**/api/sales', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      posts += 1
      keys.push(JSON.parse(route.request().postData() ?? '{}').idempotencyKey)
      if (posts === 1) {
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        await route.abort('failed')
        return
      }
      await route.continue()
    })
    // Simulate a lookup that cannot see the committed sale just yet (e.g. a stale list), so the UI must show the
    // honest blocking state instead of guessing.
    let hideLookup = true
    await page.route(/\/api\/sales\?limit=100$/, async (route) => {
      if (hideLookup && route.request().method() === 'GET') {
        hideLookup = false
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], total: 0, limit: 100, offset: 0 }) })
        return
      }
      await route.continue()
    })

    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')
    await expect(page.getByTestId('retry-post')).toBeVisible()
    const before = await apiCall<{ total: number }>(page, '/sales?limit=1')
    expect(keys).toHaveLength(1)

    // Change the cart so the retry conflicts with the already-committed sale.
    await page.getByLabel('Quantity for Demo Para 500').fill('2')
    await expect(page.getByTestId('action-total')).toHaveText('₹60.00')
    await page.getByRole('button', { name: 'Confirm lots for Demo Para 500' }).click()
    await expect(page.getByTestId('lots-confirmed')).toContainText('DP500-A × 20')
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')

    await expect(page.getByText('Post already attempted — check Invoices before posting again', { exact: true })).toBeVisible()
    // Blocking state: Post and Hold are disabled, the cart is kept, and extra Ctrl+Enter sends nothing.
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Hold bill' })).toBeDisabled()
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(250)
    expect(posts).toBe(2)
    await expect(page.getByTestId('cart-line')).toHaveCount(1)
    expect(keys[0]).toBe(keys[1])
    // No sale was posted by the changed retry (it was a conflict).
    const during = await apiCall<{ total: number }>(page, '/sales?limit=1')
    expect(during.total).toBe(before.total)

    // "Check again" finds the committed original invoice; the changed cart is not posted and no second sale appears.
    await page.getByTestId('recheck-committed-sale').click()
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    await expect(success).toContainText('Recovered after a retry')
    await expect(success).toContainText('had already posted invoice')
    await expect(success).toContainText('₹30.00')
    await expect(success).not.toContainText('₹60.00')
    const invoiceNo = invoiceFromText(await success.innerText())
    const after = await apiCall<{ total: number }>(page, '/sales?limit=1')
    expect(after.total).toBe(before.total)
    const list = await apiCall<{ total: number }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
  })

  test('failed receipt print is retried without re-posting; the posted sale and single print event are preserved', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await addVariantByKeyboard(page, 'Para 650', 'Demo Para 650')
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()

    await page.keyboard.press('Control+Enter')
    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    await expect(success.getByRole('button', { name: 'Print thermal receipt' })).toBeFocused()

    let receiptRequests = 0
    await page.route('**/api/sales/*/receipt*', async (route) => {
      receiptRequests += 1
      if (receiptRequests === 1) {
        await route.abort('failed')
        return
      }
      await route.continue()
    })

    await page.keyboard.press('Enter') // Print thermal receipt was focused after posting
    await expect(page.getByTestId('retry-print')).toBeVisible()
    await expect(page.getByText('Receipt not printed yet', { exact: true })).toBeVisible()
    await expect(page.getByText(/Invoice .* is posted and safe/)).toBeVisible()
    // The sale stays posted, nothing was re-posted and no cart came back.
    await expect(success).toContainText(invoiceNo)
    await expect(page.getByTestId('action-total')).toHaveCount(0)

    await page.getByTestId('retry-print').click()
    await expect(page.frameLocator('iframe[title="Printable receipt"]').locator('body')).toContainText(invoiceNo)
    await expect(success).toContainText('Receipt printed after a retry')
    expect(receiptRequests).toBe(2)

    // Exactly one sale and exactly one print event (the failed attempt did not log a print).
    const list = await apiCall<{ items: Array<{ id: string }>; total: number }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
    const detail = await apiCall<{ printEvents: Array<{ action: string; format: string }> }>(page, `/sales/${list.items[0].id}`)
    expect(detail.printEvents).toHaveLength(1)
    expect(detail.printEvents[0]).toMatchObject({ action: 'print', format: 'thermal' })
  })

  test('an unconfirmed UPI tender is posted as pending; a failed confirmation can be retried and the tender becomes confirmed', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    const reference = `UPI-UX-${Date.now()}`
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await page.keyboard.type('Para 650')
    await expect(page.getByRole('button', { name: 'Add Demo Para 650' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('Quantity for Demo Para 650')).toBeFocused()
    await expect(page.locator('button.pos-confirm-lots')).toBeEnabled()
    await page.keyboard.press('Enter')

    await page.getByLabel('Cash amount').fill('0')
    await page.getByLabel('UPI amount').fill('36.00')
    await page.getByLabel('UPI reference').fill(reference)
    await page.getByLabel('UPI payment confirmed').uncheck()
    await expect(page.getByTestId('tender-summary')).toContainText('₹36.00')
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')

    const success = page.getByTestId('sale-success')
    await expect(success).toBeVisible()
    const invoiceNo = invoiceFromText(await success.innerText())
    const pending = page.getByTestId('pending-payments')
    await expect(pending).toBeVisible()
    await expect(pending).toContainText('Payment pending')
    await expect(pending).toContainText('UPI')
    await expect(success).toContainText('Pending')

    let confirms = 0
    await page.route('**/api/tenders/*/confirm', async (route) => {
      confirms += 1
      if (confirms === 1) {
        await route.abort('failed')
        return
      }
      await route.continue()
    })

    await page.getByRole('button', { name: 'Confirm UPI payment' }).click()
    await expect(page.getByTestId('retry-confirm-tender')).toBeVisible()
    await expect(page.getByText(/The payment is still pending and the invoice is unchanged/)).toBeVisible()
    await expect(success).toContainText('Pending')

    await page.getByTestId('retry-confirm-tender').click()
    await expect(pending).toHaveCount(0)
    await expect(success).toContainText('Payment confirmed after a retry')
    await expect(success).toContainText('Confirmed')
    expect(confirms).toBe(2)

    // One sale, one invoice; the tender is confirmed on the persisted invoice.
    const list = await apiCall<{ items: Array<{ id: string }>; total: number }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
    const detail = await apiCall<{ tenders: Array<{ mode: string; status: string; reference: string | null }> }>(page, `/sales/${list.items[0].id}`)
    expect(detail.tenders).toHaveLength(1)
    expect(detail.tenders[0]).toMatchObject({ mode: 'upi', status: 'confirmed', reference })
  })

  test('1024 and 125% scaling keep total and Post sale visible; the shortcut guide matches handlers and returns focus', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()

    await page.keyboard.type('Para 500')
    await expect(page.getByRole('button', { name: 'Add Demo Para 500' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('Quantity for Demo Para 500')).toBeFocused()
    await page.keyboard.type('2')
    await expect(page.getByTestId('action-total')).toHaveText('₹60.00')
    await expect(page.locator('button.pos-confirm-lots')).toBeEnabled()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('lots-confirmed')).toBeVisible()

    const expectActionBarInView = async (width: number, height: number) => {
      await expect(page.getByTestId('billing-action-bar')).toBeVisible()
      const total = await page.getByTestId('action-total').boundingBox()
      const post = await page.getByRole('button', { name: 'Post sale' }).boundingBox()
      for (const box of [total, post]) {
        expect(box).not.toBeNull()
        expect(box!.x).toBeGreaterThanOrEqual(0)
        expect(box!.y).toBeGreaterThanOrEqual(0)
        expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1)
        expect(box!.y + box!.height).toBeLessThanOrEqual(height + 1)
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
      await expect(page.getByLabel('Search products')).toBeVisible()
    }

    await expectActionBarInView(1024, 768)
    await expect(page.getByTestId('action-total')).toHaveText('₹60.00')
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()

    // 125% scaling equivalent of a 1024×768 window is a 819×614 CSS viewport.
    await page.setViewportSize({ width: 819, height: 614 })
    await page.waitForTimeout(250)
    await expectActionBarInView(819, 614)
    await expect(page.getByTestId('action-total')).toHaveText('₹60.00')
    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()

    // Shortcut guide (the shell's one published guide, fed by the same POS metadata as the handlers):
    // F1 works from the search field, lists the documented keys; focus moves into the dialog, Esc closes
    // and returns focus to the search field.
    await page.getByLabel('Search products').focus()
    await page.keyboard.press('F1')
    const guide = page.getByTestId('shortcut-guide')
    await expect(guide).toBeVisible()
    await expect(guide).toBeFocused()
    await expect(guide).toContainText('Counter billing')
    for (const key of ['Ctrl+Enter', 'F2', 'F3', 'Alt+C', 'Alt+T', '↑ / ↓', 'Enter (in quantity)', 'F1 / ?']) {
      await expect(guide).toContainText(key)
    }
    await expect(guide).toContainText('Post the sale')
    await expect(guide).toContainText('Hold the current bill')
    await page.keyboard.press('Escape')
    await expect(guide).toHaveCount(0)
    await expect(page.getByLabel('Search products')).toBeFocused()
  })

  test('repeated Ctrl+Enter while a post is in flight posts exactly one sale', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing', exact: true })).toBeVisible()
    await expect(page.getByLabel('Search products')).toBeFocused()
    await page.keyboard.type('Para 500')
    await expect(page.getByRole('button', { name: 'Add Demo Para 500' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('Quantity for Demo Para 500')).toBeFocused()
    await expect(page.locator('button.pos-confirm-lots')).toBeEnabled()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('lots-confirmed')).toBeVisible()

    let posts = 0
    await page.route('**/api/sales', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      posts += 1
      await new Promise((resolve) => setTimeout(resolve, 600))
      await route.continue()
    })

    await expect(page.getByRole('button', { name: 'Post sale' })).toBeEnabled()
    await page.keyboard.press('Control+Enter')
    await page.keyboard.press('Control+Enter')
    await page.keyboard.press('Control+Enter')
    await expect(page.getByTestId('sale-success')).toBeVisible({ timeout: 15000 })
    await page.waitForTimeout(400)
    expect(posts).toBe(1)

    const invoiceNo = invoiceFromText(await page.getByTestId('sale-success').innerText())
    const list = await apiCall<{ total: number }>(page, `/sales?invoiceNo=${invoiceNo}`)
    expect(list.total).toBe(1)
  })
})
