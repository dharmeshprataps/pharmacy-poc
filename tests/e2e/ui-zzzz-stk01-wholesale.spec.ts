import { test, expect, type Page } from '@playwright/test'

/**
 * STK-01 — wholesale PTR/party/company pricing + paid/free trade schemes.
 * Runs last (ui-zzzz-stk01) in the shared seeded e2e store: it creates synthetic
 * rules/scheme/policy, posts one cash wholesale invoice (10 paid + 1 free VITC packs)
 * and consumes shared stock, so it must not affect earlier specs.
 */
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
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}
async function apiCall<T = any>(page: Page, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  return page.evaluate(
    async ({ path, init }) => {
      const session = await fetch('/api/auth/session').then((r) => r.json())
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (init.body !== undefined) headers['Content-Type'] = 'application/json'
      if (init.method && init.method !== 'GET') headers['X-CSRF-Token'] = session.csrfToken ?? ''
      const res = await fetch(`/api${path}`, { method: init.method ?? 'GET', headers, credentials: 'same-origin', body: init.body === undefined ? undefined : JSON.stringify(init.body) })
      const text = await res.text()
      if (!res.ok) throw new Error(`API ${path} failed ${res.status}: ${text}`)
      return text ? JSON.parse(text) : null
    },
    { path, init },
  )
}

test.describe('STK-01 wholesale pricing, paid/free schemes and keyboard wholesale billing', () => {
  test('owner records a PTR rule, a 10+1 pack scheme and the synthetic scheme GST policy (unconfigured blocks free units first); accountant is read-only', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await page.goto('/wholesale')
    await expect(page.getByRole('heading', { name: 'Wholesale pricing & schemes' })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Price-basis rules/ })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('No wholesale price rules yet.')).toBeVisible()
    // Unconfigured policy is visible and explicit.
    await expect(page.getByRole('tab', { name: /Scheme GST policy/ })).toContainText('Unconfigured')

    // ── Price rule: PTR ₹330.00 per pack for Demo Vitamin C (any party) ──
    await page.getByRole('button', { name: 'New price rule' }).click()
    await expect(page.getByRole('heading', { name: 'Create a price rule', exact: true })).toBeVisible()
    await page.locator('input[name="wrCode"]').fill('E2E-WS-VITC')
    await page.locator('input[name="wrName"]').fill('E2E VITC PTR')
    await page.locator('select[name="wrBasis"]').selectOption('ptr')
    await page.locator('input[name="wrRate"]').fill('33.00')
    await page.locator('input[name="wrRateUnit"]').fill('pack')
    const productSelect = page.locator('select[name="wrProduct"]')
    await expect(productSelect.locator('option', { hasText: 'Demo Vitamin C' })).toHaveCount(1)
    await productSelect.selectOption({ label: 'Demo Vitamin C — DEMO-VITC-500' })
    await page.getByRole('button', { name: 'Create price rule' }).click()
    await expect(page.getByText(/Price rule E2E-WS-VITC created\./)).toBeVisible()
    const rulesTable = page.getByRole('table', { name: 'Wholesale price rules' })
    const ruleRow = rulesTable.getByRole('row', { name: /E2E VITC PTR/ })
    await expect(ruleRow).toContainText('E2E-WS-VITC')
    await expect(ruleRow).toContainText('PTR')
    await expect(ruleRow).toContainText('₹33.00/pack')
    await expect(ruleRow).toContainText('active')

    // ── Trade scheme: 10 paid + 1 free in pack for Demo Vitamin C ──
    await page.getByRole('tab', { name: /Paid \+ free trade schemes/ }).click()
    await expect(page.getByText('No paid + free trade schemes yet.')).toBeVisible()
    await page.getByRole('button', { name: 'New trade scheme' }).click()
    await expect(page.getByRole('heading', { name: 'Create a trade scheme', exact: true })).toBeVisible()
    await page.locator('input[name="wsCode"]').fill('E2E-PACK10+1')
    await page.locator('input[name="wsName"]').fill('E2E 10 paid + 1 free (pack)')
    await page.locator('select[name="wsProduct"]').selectOption({ label: 'Demo Vitamin C — DEMO-VITC-500' })
    await page.locator('input[name="wsPaid"]').fill('10')
    await page.locator('input[name="wsFree"]').fill('1')
    await page.getByRole('button', { name: 'Create trade scheme' }).click()
    await expect(page.getByText(/Trade scheme E2E-PACK10\+1 created\./)).toBeVisible()
    const schemeRow = page.getByRole('table', { name: 'Wholesale trade schemes' }).getByRole('row', { name: /E2E 10 paid \+ 1 free/ })
    await expect(schemeRow).toContainText('10 paid + 1 free')
    await expect(schemeRow).toContainText('per pack')
    await expect(schemeRow).toContainText('active')

    // ── Scheme GST policy: default unconfigured; enabling needs reference + synthetic attestation ──
    await page.getByRole('tab', { name: /Scheme GST policy/ }).click()
    await expect(page.getByText('Free trade-scheme units are blocked', { exact: true })).toBeVisible()
    await page.locator('select[name="wsPolicy"]').selectOption('zero_value_free_supply')
    await page.getByRole('button', { name: 'Record synthetic policy' }).click()
    await expect(page.getByText(/A policy reference .* is required when enabling the scheme GST policy/)).toBeVisible()
    await page.locator('input[name="wsPolicyRef"]').fill('SYNTH-E2E-2026-12-23')
    await page.getByRole('button', { name: 'Record synthetic policy' }).click()
    // Reference present but attestation missing → still refused.
    await expect(page.getByText(/Confirm the synthetic-policy attestation/)).toBeVisible()
    await page.getByLabel(/I attest this is a synthetic, configurable policy assumption/).check()
    await page.getByRole('button', { name: 'Record synthetic policy' }).click()
    await expect(page.getByText(/Scheme GST policy recorded/)).toBeVisible()
    await expect(page.getByRole('tab', { name: /Scheme GST policy/ })).toContainText('Configured')
    await expect(page.getByText('zero_value_free_supply')).toBeVisible()

    // Read-only role: accountant can view, cannot manage.
    await signOut(page)
    await signIn(page, 'accountant', 'Accountant#2026')
    await page.goto('/wholesale')
    await expect(page.getByText(/Wholesale price rules, trade schemes and the scheme GST policy are owner-authorized/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'New price rule' })).toHaveCount(0)
    await expect(page.getByRole('table', { name: 'Wholesale price rules' }).getByRole('row', { name: /E2E VITC PTR/ })).toBeVisible()
  })

  test('cashier posts a wholesale 10 paid + 1 free bill using only the keyboard (time/keystroke count recorded), with immutable snapshots; retail billing is unchanged', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/billing?mode=wholesale')
    await expect(page.getByRole('heading', { name: 'Wholesale counter' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Wholesale billing' })).toHaveAttribute('aria-selected', 'true')

    // ── Keyboard-only journey: every focus move is a Tab; every edit/action is a key ──
    let keys = 0
    const started = Date.now()
    const press = async (key: string) => {
      await page.keyboard.press(key)
      keys += 1
    }
    const type = async (text: string) => {
      await page.keyboard.type(text)
      keys += [...text].length
    }
    const activeLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '')
    const tabTo = async (label: string) => {
      for (let i = 0; i < 45; i++) {
        await press('Tab')
        if ((await activeLabel()) === label) return
      }
      throw new Error(`Could not Tab to "${label}" (active: ${await activeLabel()})`)
    }

    await tabTo('Search wholesale products')
    await type('Demo Vitamin C')
    await expect(page.getByRole('button', { name: 'Add Demo Vitamin C to wholesale bill' })).toBeVisible()
    await press('Enter') // Enter adds the first result
    await expect(page.getByTestId('wholesale-line-0')).toBeVisible()
    await expect(page.getByTestId('wholesale-total')).toHaveText('₹33.00') // 1 pack × PTR ₹33.00

    await tabTo('Paid qty for Demo Vitamin C')
    await press('Meta+a')
    await type('10')
    await expect(page.getByTestId('wholesale-total')).toHaveText('₹330.00') // 10 packs × ₹330.00; free still 0
    await expect(page.getByRole('option', { name: /E2E-PACK10\+1/ })).toHaveCount(1)

    await tabTo('Scheme for Demo Vitamin C')
    await type('E2E') // keyboard type-ahead selects E2E-PACK10+1 explicitly (never auto-applied)
    await expect(page.getByText(/Applied E2E-PACK10\+1: 10 paid \+ 1 free in pack/)).toBeVisible()
    await expect(page.getByTestId('wholesale-total')).toHaveText('₹330.00') // free units are zero-value; paid total unchanged
    const summary = page.getByRole('region', { name: 'Wholesale totals' })
    await expect(summary).toContainText('10') // billable qty
    await expect(summary).toContainText('110') // total physical base units (100 paid + 10 free)
    await expect(page.getByText('Zero-value free units — synthetic policy')).toBeVisible()

    // Tab: free override → discount → remove → round-off → payment mode → reference → Post.
    await tabTo('Post wholesale sale')
    await press('Enter')
    const success = page.getByTestId('wholesale-sale-success')
    await expect(success).toBeVisible({ timeout: 15000 })
    const elapsedMs = Date.now() - started
    console.log(`STK01_KEYBOARD_JOURNEY keys=${keys} elapsedMs=${elapsedMs}`)
    expect(keys).toBeLessThan(140) // 22 Tabs + ~40 typed chars + selection/action keys
    expect(elapsedMs).toBeLessThan(30000)

    await expect(success.getByRole('heading', { name: /Wholesale sale posted — DEMO\d+/ })).toBeVisible()
    await expect(success).toContainText('₹330.00')
    await expect(success).toContainText('10 paid + 1 free')
    await expect(success).toContainText('E2E-PACK10+1')
    await expect(success).toContainText('PTR')
    const invoiceNo = /DEMO\d+/.exec(await success.innerText())?.[0]
    expect(invoiceNo).toBeTruthy()

    // Verify the posted immutable snapshot through the real sales API.
    const list = await apiCall<{ items: Array<{ id: string; invoice_no: string }> }>(page, `/sales?invoiceNo=${encodeURIComponent(invoiceNo!)}`)
    const saleId = list.items.find((s) => s.invoice_no === invoiceNo)?.id
    expect(saleId).toBeTruthy()
    const detail = await apiCall<{
      sale: { total_paise: number; gross_paise: number; discount_paise: number; taxable_paise: number; sale_mode: string; wholesale_policy: string; wholesale_policy_reference: string; cogs_paise: number }
      wholesale: { saleMode: string; policy: string; policyReference: string }
      lines: Array<{ product_id: string; unit_code: string; qty_units: number; qty_base: number; paid_qty_units: number; free_qty_units: number; paid_qty_base: number; free_qty_base: number; unit_price_paise: number; gross_paise: number; price_basis: string; price_rule_code: string; price_rule_name: string; price_rule_rate_paise: number; price_rule_rate_unit: string; trade_scheme_code: string; scheme_gst_policy: string; lots: Array<{ batch_snapshot: string; qty_base: number }> }>
      offers: unknown[]
    }>(page, `/sales/${saleId}`)
    expect(detail.sale).toMatchObject({ total_paise: 33000, gross_paise: 33000, discount_paise: 0, sale_mode: 'wholesale', wholesale_policy: 'zero_value_free_supply', wholesale_policy_reference: 'SYNTH-E2E-2026-12-23' })
    expect(detail.wholesale).toEqual({ saleMode: 'wholesale', policy: 'zero_value_free_supply', policyReference: 'SYNTH-E2E-2026-12-23' })
    expect(detail.offers).toEqual([])
    expect(detail.lines[0]).toMatchObject({ unit_code: 'pack', qty_units: 10, qty_base: 110, paid_qty_units: 10, free_qty_units: 1, paid_qty_base: 100, free_qty_base: 10, unit_price_paise: 3300, price_basis: 'ptr', price_rule_code: 'E2E-WS-VITC', price_rule_name: 'E2E VITC PTR', price_rule_rate_paise: 3300, price_rule_rate_unit: 'pack', trade_scheme_code: 'E2E-PACK10+1', scheme_gst_policy: 'zero_value_free_supply' })
    // Shared e2e store may hold more than one VC-A lot by this point (earlier specs receive stock), so
    // assert the FEFO allocation total = full physical base 110 across only the seed batch VC-A.
    expect(detail.lines[0].lots.every((l) => l.batch_snapshot === 'VC-A')).toBe(true)
    expect(detail.lines[0].lots.reduce((sum, l) => sum + l.qty_base, 0)).toBe(110)

    // ── Invoice detail shows paid + free, paid/free/total base and basis/rule/scheme; returns UI has a paid/free split ──
    await page.goto(`/invoices?invoice=${encodeURIComponent(invoiceNo!)}`)
    await expect(page.getByTestId('returns-section')).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('10 pack + 1 free', { exact: true })).toBeVisible()
    await expect(page.getByText('100 paid + 10 free = 110 base total')).toBeVisible()
    await expect(page.getByText(/Rule E2E-WS-VITC/)).toBeVisible()
    await expect(page.getByText(/scheme E2E-PACK10\+1/)).toBeVisible()
    await expect(page.getByText(/free units ₹0 \(zero_value_free_supply\)/)).toBeVisible()
    // The historic "10 pack / 110 base" presented paid units as the total; invoice detail now separates paid/free/total.

    // Wholesale return form: split paid/free inputs with per-kind caps + ₹0-free note.
    await page.getByTestId('returns-section').scrollIntoViewIfNeeded()
    const freeInput = page.getByLabel('Free return quantity for Demo Vitamin C', { exact: true })
    const paidInput = page.getByLabel('Return quantity for Demo Vitamin C', { exact: true })
    await expect(freeInput).toBeVisible()
    await expect(paidInput).toBeVisible()
    await expect(page.getByText(/free-unit returns refund ₹0/)).toBeVisible()

    // Free-only return: refund ₹0, COGS reversed, stock quarantined, no cash movement.
    await freeInput.fill('10')
    await page.getByLabel('Return reason').fill('Synthetic free-unit return — no refund')
    await page.getByRole('button', { name: 'Create return' }).click()
    await expect(page.getByText(/created for free units · refund ₹0\.00/)).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Free units · refund ₹0').first()).toBeVisible()
    await expect(page.getByText(/₹0 — nothing was charged for free units/).first()).toBeVisible()
    await expect(page.getByText(/COGS reversed ₹0\.21/).first()).toBeVisible()

    // Paid return of 2 packs (20 base) then refunds the paid value proportionally (₹66.01) and reverses COGS.
    await expect(page.getByLabel('Free return quantity for Demo Vitamin C', { exact: true })).toBeDisabled() // free cap exhausted
    await page.getByLabel('Return quantity for Demo Vitamin C', { exact: true }).fill('20')
    await page.getByLabel('Return reason').fill('Synthetic paid return — 2 packs')
    await page.getByRole('button', { name: 'Create return' }).click()
    await expect(page.getByText(/refund ₹66\.01 by cash/)).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Paid units').first()).toBeVisible()
    await expect(page.getByText('₹66.01').first()).toBeVisible()
    await expect(page.getByText(/COGS reversed ₹0\.42/).first()).toBeVisible()

    // Retail billing is the unchanged default mode at /billing (no wholesale fields, retail cart + offers still there).
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: 'Counter billing' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Retail billing' })).toHaveAttribute('aria-selected', 'true')
    await page.getByLabel('Search products').fill('Demo Para 500')
    await expect(page.getByTestId('product-result').filter({ hasText: 'Demo Para 500' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add Demo Para 500' })).toBeVisible()
    await expect(page.getByLabel('Paid qty for Demo Para 500')).toHaveCount(0)
    await expect(page.getByRole('tab', { name: 'Wholesale billing' })).toBeVisible()
  })
})
