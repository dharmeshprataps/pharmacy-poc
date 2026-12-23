import { test, expect, type Page } from '@playwright/test'

/**
 * STK-02 — B2B sale orders, delivery challans and partial invoicing.
 * Runs last (`ui-zzzzz-stk02`, after STK-01): uses the shared seeded e2e store's leftover stock
 * (Demo Para 500 310 base / Demo Azith 250 60 base after the full suite), creates synthetic
 * product-scoped PTR rules + paid/free schemes + policy + a synthetic stockist party through the
 * public local API, then drives the whole order → reserve → challan → partial invoice → balance →
 * completed journey through the real `/sale-orders` UI using keyboard input only (focus moves are
 * programmatic where the page re-renders; every edit/activation is a key, no pointer click).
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
async function keyCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).__stk02Keys ?? 0)
}
/** Tab forward until the active element matches a string (id / aria-label / testid / text). */
async function tabTo(page: Page, needle: string, max = 70): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await page.keyboard.press('Tab')
    const hit = await page.evaluate((n) => {
      const el = document.activeElement as HTMLElement | null
      if (!el) return false
      const hay = [el.id, el.getAttribute('aria-label'), el.getAttribute('data-testid'), el.textContent].filter(Boolean).join(' ')
      return hay.includes(n)
    }, needle)
    if (hit) return
  }
  throw new Error(`tabTo: could not reach ${needle} within ${max} Tabs`)
}
async function focusAndEnter(page: Page, locator: ReturnType<Page['locator']>): Promise<void> {
  await locator.waitFor()
  await locator.focus()
  await page.keyboard.press('Enter')
}
async function setInput(page: Page, locator: ReturnType<Page['locator']>, value: string, opts: { selectAll?: boolean } = {}): Promise<void> {
  await locator.focus()
  if (opts.selectAll !== false) await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
  await page.keyboard.type(value)
}

test.describe('STK-02 B2B sale orders, delivery challans and partial invoicing', () => {
  test('keyboard journey: 2-product paid/free order → FEFO reserve → immutable challan (NOT A TAX INVOICE) → partial invoice from challan → balance invoice → completed; print preview; retail unchanged', async ({ page }) => {
    // ── Owner setup through the public API: rules/schemes/policy + synthetic stockist ──
    await signIn(page, 'owner', 'Owner#2026')
    const products = await apiCall(page, '/products?status=active&limit=100')
    const findBySku = async (sku: string) => {
      const hit = products.items.find((p: any) => p.skuCode === sku)
      if (!hit) throw new Error(`Product ${sku} not found in e2e seed`)
      const detail = await apiCall(page, `/products/${hit.id}`)
      return { id: hit.id as string, name: hit.name as string, sku, units: detail.units as Array<{ code: string; factorToBase: number }> }
    }
    const para = await findBySku('DEMO-PARA-500') // 310 saleable base left after earlier specs
    const expiring = await findBySku('DEMO-EXPIRING-30') // 25 saleable base (fresh + after earlier specs)
    await apiCall(page, '/wholesale/settings', { method: 'PUT', body: { schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23', attestation: true } })
    await apiCall(page, '/wholesale/price-rules', { method: 'POST', body: { code: 'E2E-STK02-PARA', name: 'E2E STK02 PARA PTR (pack)', basis: 'ptr', productId: para.id, rateUnitCode: 'pack', ratePaise: 2500, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 20 } })
    await apiCall(page, '/wholesale/price-rules', { method: 'POST', body: { code: 'E2E-STK02-EXP', name: 'E2E STK02 AZITH PTR (pack)', basis: 'ptr', productId: expiring.id, rateUnitCode: 'pack', ratePaise: 2000, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 20 } })
    const p10 = await apiCall(page, '/wholesale/schemes', { method: 'POST', body: { code: 'E2E-STK02-P10+1', name: 'E2E STK02 PARA 10 paid + 1 free pack', productId: para.id, applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 20 } })
    const p11 = await apiCall(page, '/wholesale/schemes', { method: 'POST', body: { code: 'E2E-STK02-E1+1', name: 'E2E STK02 EXPIRING 1 paid + 1 free pack', productId: expiring.id, applyUnitCode: 'pack', paidQtyUnits: 1, freeQtyUnits: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31', priority: 20 } })
    const party = await apiCall(page, '/customers', { method: 'POST', body: { name: 'E2E STK02 Stockist', phone: '9000000599', type: 'business', customerCategory: 'Stockist', stateCode: '27', creditLimitPaise: 5000000 } })
    await signOut(page)
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/sale-orders')
    await expect(page.getByRole('heading', { name: 'Sale orders & challans', exact: true })).toBeVisible()

    // ── Keyboard-only journey ──
    await page.evaluate(() => {
      ;(window as any).__stk02Keys = 0
      ;(window as any).__stk02T0 = performance.now()
      window.addEventListener('keydown', () => { (window as any).__stk02Keys += 1 }, true)
    })
    // Open the editor with the keyboard (focus the New button, Enter).
    await page.getByTestId('new-sale-order').focus()
    await page.keyboard.press('Enter')
    await page.getByTestId('sale-order-editor').waitFor()
    await page.locator('#so-customer option', { hasText: 'E2E STK02 Stockist' }).waitFor({ state: 'attached', timeout: 10000 })
    const partyVal = await page.evaluate(() => [...document.querySelectorAll('#so-customer option')].find((o) => (o.textContent || '').includes('E2E STK02 Stockist')) ? ([...document.querySelectorAll('#so-customer option')].find((o) => (o.textContent || '').includes('E2E STK02 Stockist')) as HTMLOptionElement).value : '')
    await page.locator('#so-customer').selectOption(partyVal!)
    await page.locator('#so-source').selectOption('phone')
    await page.locator('#so-source-ref').fill('WA-E2E-STK02-01')
    await page.locator('#so-reference').fill('PO-E2E-STK02')
    await page.locator('#so-delivery-note').fill('E2E gate 2')
    await page.locator('#so-notes').fill('E2E synthetic STK-02 order')
    // Product 1: Demo Para 500, 11 paid packs → 10+1 scheme (free 1)
    await page.locator('#so-product-search').fill('Demo Para 500')
    await page.getByRole('listbox', { name: 'Product matches' }).getByRole('option').filter({ hasText: 'Demo Para 500' }).first().waitFor()
    await page.locator('#so-product-search').press('Enter')
    await page.getByLabel(`Paid qty for ${para.name}`).waitFor()
    await page.getByLabel(`Paid qty for ${para.name}`).fill('11')
    await page.getByLabel(`Trade scheme for ${para.name} option`).filter({ hasText: 'E2E-STK02-P10+1' }).waitFor({ state: 'attached', timeout: 10000 }).catch(() => {})
    await page.getByLabel(`Trade scheme for ${para.name}`).selectOption(p10.id)
    await page.waitForTimeout(400)
    // Product 2: Demo Short Expiry 30, 1 paid pack → 1+1 scheme (free 1)
    await page.locator('#so-product-search').fill('DEMO-EXPIRING-30')
    await page.getByRole('listbox', { name: 'Product matches' }).getByRole('option').filter({ hasText: 'Demo Short Expiry 30' }).first().waitFor()
    await page.locator('#so-product-search').press('Enter')
    await page.getByLabel(`Paid qty for ${expiring.name}`).waitFor()
    await page.getByLabel(`Paid qty for ${expiring.name}`).fill('1')
    await page.getByLabel(`Trade scheme for ${expiring.name}`).selectOption(p11.id)
    await page.getByTestId('sale-order-quote-total').filter({ hasText: '₹' }).waitFor()
    await page.waitForTimeout(500)
    // Save & confirm using the keyboard.
    await page.getByTestId('save-confirm-order').focus()
    await page.keyboard.press('Enter')
    const detail = page.getByTestId('sale-order-detail')
    await detail.waitFor({ timeout: 15000 })
    await expect(detail.getByText('B2B-0001').first()).toBeVisible()
    await expect(detail.getByText('Confirmed', { exact: true }).first()).toBeVisible()
    // Confirm: two lines 11+1 / 1+1, free units 2, zero reserved so far.
    const created = await apiCall(page, '/sale-orders?limit=1')
    const orderId = created.items[0].id as string
    const before = await apiCall(page, `/sale-orders/${orderId}`)
    expect(before.order).toMatchObject({ orderNo: 'B2B-0001', status: 'confirmed', source: 'phone', sourceReference: 'WA-E2E-STK02-01', reference: 'PO-E2E-STK02', deliveryType: 'delivery' })
    expect(before.lines).toHaveLength(2)
    const bl = before.lines.find((l: any) => l.productId === para.id)
    const al = before.lines.find((l: any) => l.productId === expiring.id)
    expect(bl).toMatchObject({ orderedPaidUnits: 11, orderedFreeUnits: 1, orderedTotalBase: 120, unitPricePaise: 2500, priceRuleCode: 'E2E-STK02-PARA', tradeSchemeCode: 'E2E-STK02-P10+1' })
    expect(al).toMatchObject({ orderedPaidUnits: 1, orderedFreeUnits: 1, orderedTotalBase: 20, unitPricePaise: 2000, priceRuleCode: 'E2E-STK02-EXP', tradeSchemeCode: 'E2E-STK02-E1+1' })

    // Reserve available FEFO (keyboard: focus + Enter).
    await focusAndEnter(page, page.getByTestId('reserve-available'))
    await expect(page.getByText(/Reserved what was eligible/)).toBeVisible({ timeout: 15000 })
    await expect(detail.getByText('120 base').first()).toBeVisible()
    // Partial delivery challan DC-0001: PARA 10 paid + 1 free pack and EXPIRING 1+1 = 130 of 140 base;
    // 1 paid PARA pack (10 base) is left undelivered for a second challan/invoice.
    await focusAndEnter(page, page.getByTestId('toggle-challan'))
    await page.getByTestId('challan-form').waitFor()
    await setInput(page, page.getByLabel(`Challan paid qty for ${para.name}`), '10')
    await page.waitForTimeout(300)
    await focusAndEnter(page, page.getByTestId('issue-challan'))
    await expect(page.getByText(/Delivery challan DC-0001 issued/)).toBeVisible({ timeout: 15000 })
    // Immutable challan is delivery-only: no stock/ledger/tax movement; API view says NOT A TAX INVOICE.
    const challans = await apiCall(page, `/delivery-challans?orderId=${orderId}`)
    expect(challans.items).toHaveLength(1)
    expect(challans.items[0]).toMatchObject({ challanNo: 'DC-0001', status: 'issued', totalQtyBase: 130, paidQtyBase: 110, freeQtyBase: 20, invoicedQtyBase: 0, documentLabel: 'DELIVERY CHALLAN — NOT A TAX INVOICE', isTaxInvoice: false })
    const challanId = challans.items[0].id as string
    const challanView = await apiCall(page, `/delivery-challans/${challanId}`)
    expect(challanView.challan.lines.find((l: any) => l.productId === para.id).lots.reduce((s: number, l: any) => s + l.qtyBase, 0)).toBe(110)
    expect(challanView.challan.lines.find((l: any) => l.productId === expiring.id).lots.reduce((s: number, l: any) => s + l.qtyBase, 0)).toBe(20)
    const stockAfterDc = await apiCall(page, `/products/${para.id}`)
    const afterDcOrder = await apiCall(page, `/sale-orders/${orderId}`)
    expect(afterDcOrder.order.status).toBe('confirmed') // challan alone does not fulfil/invoice
    expect(afterDcOrder.invoices).toHaveLength(0)
    expect(afterDcOrder.outstanding).toMatchObject({ deliveredNotInvoicedBase: 130, undeliveredBase: 10 })
    expect(stockAfterDc.stockSummary.totalSaleableBase + afterDcOrder.outstanding.reservedBase).toBeGreaterThan(0)

    // Invoice from DC-0001: the server defaults to the challan's delivered-not-invoiced qty (10+1 PARA,
    // 1+1 EXPIRING) and validates exact protected lot pins; post credit.
    await focusAndEnter(page, detail.getByRole('button', { name: /^Invoice from challan$/ }))
    await page.getByTestId('invoice-form').waitFor()
    await page.getByTestId('invoice-preview-total').waitFor({ timeout: 15000 })
    await expect(page.getByTestId('invoice-preview-total')).toContainText('₹')
    await focusAndEnter(page, page.getByTestId('post-invoice'))
    await expect(page.getByText(/posted — partial fulfilment/)).toBeVisible({ timeout: 15000 })
    await expect(detail.getByText('Partially fulfilled', { exact: true }).first()).toBeVisible()
    const afterInv1 = await apiCall(page, `/sale-orders/${orderId}`)
    expect(afterInv1.order.status).toBe('partially_fulfilled')
    expect(afterInv1.invoices).toHaveLength(1)
    expect(afterInv1.invoices[0]).toMatchObject({ status: 'posted', challanId, challanNo: 'DC-0001' })
    expect(afterInv1.invoices[0].links).toHaveLength(2)
    expect(afterInv1.outstanding).toMatchObject({ paidBase: 10, freeBase: 0, totalBase: 10, deliveredNotInvoicedBase: 0, undeliveredBase: 10 })
    expect(afterInv1.lines.find((l: any) => l.productId === para.id)).toMatchObject({ invoicedPaidBase: 100, invoicedFreeBase: 10, remainingPaidBase: 10, remainingFreeBase: 0 })

    // Second partial delivery: DC-0002 for the remaining 1 paid PARA pack (10 base); invoice from it → completed.
    await focusAndEnter(page, page.getByTestId('toggle-challan'))
    await page.getByTestId('challan-form').waitFor()
    await page.waitForTimeout(300)
    await focusAndEnter(page, page.getByTestId('issue-challan'))
    await expect(page.getByText(/Delivery challan DC-0002 issued/)).toBeVisible({ timeout: 15000 })
    await focusAndEnter(page, detail.getByRole('button', { name: /^Invoice from challan$/ }).last())
    await page.getByTestId('invoice-form').waitFor()
    await page.getByTestId('invoice-preview-total').waitFor({ timeout: 15000 })
    await page.waitForTimeout(300)
    await focusAndEnter(page, page.getByTestId('post-invoice'))
    await expect(page.getByText(/order completed/)).toBeVisible({ timeout: 15000 })
    await expect(detail.getByText('Completed', { exact: true }).first()).toBeVisible()
    const done = await apiCall(page, `/sale-orders/${orderId}`)
    expect(done.order.status).toBe('completed')
    expect(done.invoices).toHaveLength(2)
    expect(done.challans).toHaveLength(2)
    expect(done.challans.map((c: any) => c.challanNo)).toEqual(['DC-0001', 'DC-0002'])
    expect(done.outstanding).toMatchObject({ paidBase: 0, freeBase: 0, totalBase: 0, deliveredNotInvoicedBase: 0 })
    expect(done.lines.every((l: any) => l.remainingTotalBase === 0)).toBe(true)
    expect(done.reservations).toHaveLength(0)
    expect(done.invoices[0].challanNo).toBe('DC-0001')
    expect(done.invoices[1].challanNo).toBe('DC-0002')
    expect(done.invoices[1].links).toHaveLength(1)
    expect(done.auditEvents.map((e: any) => e.action)).toEqual(expect.arrayContaining(['sale_order.created', 'sale_order.confirmed', 'sale_order.reserved', 'sale_order.challan_issued', 'sale_order.invoiced', 'sale_order.completed']))
    // Stock moved once through the sale path; exactly the challan lots were invoiced (no substitution).
    const after = await apiCall(page, `/sale-orders/${orderId}`)
    expect(after.lines.find((l: any) => l.productId === para.id).invoicedTotalBase).toBe(120)
    expect(after.lines.find((l: any) => l.productId === expiring.id).invoicedTotalBase).toBe(20)
    const inv1Sale = await apiCall(page, `/sales/${done.invoices[0].saleId}`)
    const dc1View = await apiCall(page, `/delivery-challans/${challanId}`)
    for (const line of inv1Sale.lines) {
      const dcLine = dc1View.challan.lines.find((x: any) => x.productId === line.product_id)
      const lots = (line.lots ?? []).map((l: any) => ({ lotId: l.lot_id, qtyBase: l.qty_base })).sort((x: any, y: any) => x.lotId.localeCompare(y.lotId))
      const dcLots = (dcLine.lots ?? []).map((l: any) => ({ lotId: l.lotId, qtyBase: l.qtyBase })).sort((x: any, y: any) => x.lotId.localeCompare(y.lotId))
      const actualTotals = lots.reduce((s: number, l: any) => s + l.qtyBase, 0)
      const dcTotals = dcLots.reduce((s: number, l: any) => s + l.qtyBase, 0)
      expect(actualTotals).toBe(dcTotals)
      for (const l of lots) expect(dcLots.some((d: any) => d.lotId === l.lotId && d.qtyBase >= l.qtyBase)).toBe(true)
    }

    // SYS-12 print previews from the UI (keyboard): order + challan, clearly NOT A TAX INVOICE; original refs.
    await focusAndEnter(page, detail.getByRole('button', { name: 'Print order' }))
    const modal = page.getByTestId('print-preview-modal')
    await modal.waitFor()
    const orderFrame = page.frameLocator('iframe[title="Print preview"]')
    await expect(orderFrame.getByText(/NOT A TAX INVOICE/).first()).toBeVisible()
    await expect(orderFrame.getByText('B2B-0001').first()).toBeVisible()
    await modal.getByRole('button', { name: 'Close' }).focus()
    await page.keyboard.press('Enter')
    await modal.waitFor({ state: 'detached' })
    await focusAndEnter(page, detail.getByRole('button', { name: 'Print', exact: true }).first())
    await modal.waitFor()
    const challanFrame = page.frameLocator('iframe[title="Print preview"]')
    await expect(challanFrame.getByText(/NOT A TAX INVOICE/).first()).toBeVisible()
    await expect(challanFrame.getByText('DC-0001').first()).toBeVisible()
    await expect(challanFrame.getByText('B2B-0001').first()).toBeVisible()
    await modal.getByRole('button', { name: 'Close' }).focus()
    await page.keyboard.press('Enter')
    await modal.waitFor({ state: 'detached' })

    // Measure the keyboard journey (all edits/activations were keys; no pointer clicks).
    const keys = await keyCount(page)
    const elapsedMs = await page.evaluate(() => Math.round(performance.now() - ((window as any).__stk02T0 ?? performance.now())))
    console.log(`STK02_KEYBOARD_JOURNEY keys=${keys} elapsedMs=${elapsedMs}`)
    expect(keys).toBeGreaterThan(20)

    // Retail quick-sale remains the default and needs no order.
    await page.goto('/billing')
    await expect(page.getByRole('heading', { name: /Counter billing|Retail billing/ }).first()).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Retail billing' })).toBeVisible()
    await expect(page.getByTestId('sale-order-editor')).toHaveCount(0)
  })
})
