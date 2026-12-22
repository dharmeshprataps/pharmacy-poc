import { test, expect, type Page } from '@playwright/test'

/**
 * UI phase 2a — connected operational screens.
 *
 * These journeys run against the seeded demo server (see playwright.config.ts)
 * and assert real data from the local APIs: catalogue, inventory, customers and
 * requests, shortage book, reorder proposals, purchase orders, expiry queue,
 * supplier returns and suppliers. They also cover create persistence, role
 * permissions, honest empty states and a retryable API error.
 *
 * Tests run in order and share the seeded store; each test uses its own
 * synthetic fixture names so it does not depend on the seed data surviving a
 * failed earlier journey.
 */

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ })).toBeVisible()
}

const noHorizontalOverflow = async (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

const OWNER = { username: 'owner', password: 'Owner#2026' }
const CASHIER = { username: 'cashier', password: 'Cashier#2026' }
const ACCOUNTANT = { username: 'accountant', password: 'Accountant#2026' }

test.describe('UI phase 2a — operational screens on real APIs', () => {
  test('catalogue lists real stock context, searches, opens a record, validates server errors and creates a medicine that persists', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/catalogue')
    await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()

    const catalogue = page.getByRole('table', { name: 'Medicine catalogue' })
    await expect(catalogue).toBeVisible()
    await expect(catalogue.getByRole('row', { name: /Demo Para 500/ })).toContainText('220 tablets saleable')
    await expect(catalogue.getByRole('row', { name: /Demo Para 500/ })).toContainText('nearest expiry 28 Feb 2027')
    await expect(page.getByText('1 medicine still needs classification review.')).toBeVisible()

    // Search hits the local API, not a client-side mock.
    await page.getByRole('searchbox', { name: 'Search medicines' }).fill('Azith')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.getByText(/Showing 2 of 2 medicines/)).toBeVisible()
    await expect(catalogue.getByRole('row', { name: /Demo Azith 250/ })).toBeVisible()
    await expect(catalogue.getByRole('row', { name: /Demo Azith 500/ })).toBeVisible()
    await expect(catalogue.getByRole('row', { name: /Demo Para 500/ })).toHaveCount(0)

    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(page.getByText(/Showing 10 of 10 medicines/)).toBeVisible()

    // Product record: classification and per-lot stock straight from /products/:id.
    await page.getByRole('button', { name: 'View Demo Para 500 record' }).click()
    const record = page.getByRole('region', { name: 'Medicine record' })
    await expect(record.getByRole('heading', { name: 'Demo Para 500', exact: true })).toBeVisible()
    await expect(record).toContainText('DEMO-PARA-500')
    await expect(record).toContainText('DP500-A')
    await expect(record).toContainText('DP500-B')
    await expect(record).toContainText('220 tablets')
    await expect(record).toContainText('30049099')
    await expect(record).toContainText('Verified')
    await record.getByRole('button', { name: 'Close record' }).click()
    await expect(record).toHaveCount(0)

    // Create flow: client validation, server duplicate-SKU error, then success.
    await page.getByRole('button', { name: 'Add medicine', exact: true }).click()
    await page.getByRole('button', { name: 'Create medicine', exact: true }).click()
    await expect(page.getByText('SKU must be 2–40 characters: letters, digits, dot, underscore or hyphen.')).toBeVisible()
    await expect(page.getByText('Product name must be 2–200 characters.')).toBeVisible()

    await page.locator('input[name="skuCode"]').fill('DEMO-PARA-500')
    await page.locator('input[name="name"]').fill('Synthetic Duplicate Medicine')
    await page.locator('input[name="packLabel"]').fill('Strip of 10 tablets')
    await page.locator('input[name="hsn"]').fill('30049099')
    await page.getByRole('button', { name: 'Create medicine', exact: true }).click()
    await expect(page.getByText('The medicine was not created')).toBeVisible()
    await expect(page.getByText(/SKU DEMO-PARA-500 is already assigned to another product/)).toBeVisible()

    await page.locator('input[name="skuCode"]').fill('SYN-UI-500')
    await page.locator('input[name="name"]').fill('Synthetic UI Paracetamol')
    await page.locator('input[name="strength"]').fill('500 mg')
    await page.locator('input[name="dosageForm"]').fill('Tablet')
    await page.locator('input[name="defaultRack"]').fill('Z-01')
    await page.getByRole('button', { name: 'Create medicine', exact: true }).click()
    await expect(page.getByText(/Medicine “Synthetic UI Paracetamol” added to the catalogue\./)).toBeVisible()

    const createdRow = catalogue.getByRole('row', { name: /Synthetic UI Paracetamol/ })
    await expect(createdRow).toBeVisible()
    await expect(createdRow).toContainText('SYN-UI-500')
    await expect(createdRow).toContainText('0 tablets saleable')

    // Persisted: reload and find it through the API-backed search.
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()
    await page.getByRole('searchbox', { name: 'Search medicines' }).fill('SYN-UI-500')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.getByText(/Showing 1 of 1 medicine/)).toBeVisible()
    await expect(catalogue.getByRole('row', { name: /Synthetic UI Paracetamol/ })).toContainText('500 mg · Tablet')
  })

  test('inventory shows ledger totals and lot balances, filters by search, state and medicine, and shows an honest empty state', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/inventory')
    await expect(page.getByRole('heading', { name: 'Inventory & lots', exact: true })).toBeVisible()

    const saleableCard = page.locator('.stat-card').filter({ hasText: 'Saleable stock' })
    await expect(saleableCard).toContainText('699')
    await expect(page.locator('.stat-card').filter({ hasText: 'Saleable value' })).toContainText('₹19.92')

    const lots = page.getByRole('table', { name: 'Stock lots' })
    await expect(lots).toBeVisible()
    const rows = lots.locator('tbody tr')
    await expect(rows).toHaveCount(11)

    // Search by batch:
    await page.getByRole('searchbox', { name: 'Search lots' }).fill('EXP-30')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText('Demo Short Expiry 30')
    await expect(rows.first()).toContainText('EXP-30')
    await expect(rows.first()).toContainText('in 30 days')
    await expect(rows.first()).toContainText('Saleable 25')

    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(rows).toHaveCount(11)

    // No quarantined stock exists in the seed: the state filter must say so, not invent rows.
    await page.getByRole('button', { name: 'Quarantined', exact: true }).click()
    await expect(page.getByText('No lots match these filters.')).toBeVisible()
    await expect(rows).toHaveCount(0)

    await page.getByRole('button', { name: 'All lots', exact: true }).click()
    await expect(rows).toHaveCount(11)

    // Product stock view: filter to one medicine and see both of its lots.
    await page.locator('select[name="productId"]').selectOption({ label: 'Demo Para 500 — DEMO-PARA-500' })
    await expect(rows).toHaveCount(2)
    await expect(lots.getByRole('row', { name: /DP500-A/ })).toContainText('120 tablets')
    await expect(lots.getByRole('row', { name: /DP500-B/ })).toContainText('100 tablets')
    await expect(page.getByText(/Showing 2 of 2 lots for Demo Para 500/)).toBeVisible()
  })

  test('customers: search, add a customer and record a linked request that persists after reload', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/customers')
    await expect(page.getByRole('heading', { name: 'Customers & requests', exact: true })).toBeVisible()

    const customers = page.getByRole('table', { name: 'Customers' })
    await expect(customers).toBeVisible()
    await expect(customers.getByRole('row', { name: /Demo Customer/ })).toContainText('9000000101')
    await expect(customers.getByRole('row', { name: /Demo Clinic \(Synthetic\)/ })).toContainText('27AAACD1234E1Z5')

    await page.getByRole('searchbox', { name: 'Search customers' }).fill('Clinic')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.getByText(/Showing 1 of 1 customer/)).toBeVisible()
    await expect(customers.getByRole('row', { name: /Demo Clinic/ })).toBeVisible()
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(page.getByText(/Showing 2 of 2 customers/)).toBeVisible()

    // Add customer: inline validation then success.
    await page.getByRole('button', { name: 'Add customer', exact: true }).click()
    await page.getByRole('button', { name: 'Save customer', exact: true }).click()
    await expect(page.getByText('Customer name is required.')).toBeVisible()
    await page.locator('input[name="customerName"]').fill('Synthetic UI Customer')
    await page.locator('input[name="customerPhone"]').fill('9000000999')
    await page.locator('input[name="creditLimit"]').fill('2500')
    await page.locator('input[name="customerAddress"]').fill('9 Synthetic Test Road')
    await page.getByRole('button', { name: 'Save customer', exact: true }).click()
    await expect(page.getByText(/Customer “Synthetic UI Customer” added to the local customer book\./)).toBeVisible()
    const customerRow = customers.getByRole('row', { name: /Synthetic UI Customer/ })
    await expect(customerRow).toContainText('9000000999')
    await expect(customerRow).toContainText('₹2,500.00')

    await page.reload()
    await expect(page.getByRole('heading', { name: 'Customers & requests', exact: true })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Customers' }).getByRole('row', { name: /Synthetic UI Customer/ })).toContainText('9000000999')

    // Requests tab: empty seed state, then add a request linked to the customer and shortage book.
    await page.getByRole('tab', { name: /Customer requests/ }).click()
    await expect(page.getByText('No customer requests yet.')).toBeVisible()
    await page.getByRole('button', { name: 'Add request', exact: true }).click()
    await page.getByRole('button', { name: 'Record request', exact: true }).click()
    await expect(page.getByText('Choose the medicine the customer is asking for.')).toBeVisible()

    await page.locator('select[name="requestCustomer"]').selectOption({ label: 'Synthetic UI Customer' })
    await page.locator('select[name="requestProduct"]').selectOption({ label: 'Demo Para 500 — DEMO-PARA-500' })
    await page.locator('input[name="requestQty"]').fill('10')
    await page.locator('textarea[name="requestNotes"]').fill('Synthetic UI request — caller will collect')
    await page.getByRole('button', { name: 'Record request', exact: true }).click()
    await expect(page.getByText(/Request for “Demo Para 500” recorded as waiting\./)).toBeVisible()

    const requests = page.getByRole('table', { name: 'Customer requests' })
    const requestRow = requests.getByRole('row', { name: /Synthetic UI Customer/ })
    await expect(requestRow).toBeVisible()
    await expect(requestRow).toContainText('Demo Para 500')
    await expect(requestRow).toContainText('10 tablets')
    await expect(requestRow).toContainText('Waiting')
    await expect(requestRow).toContainText('220 tablets')
    await expect(page.getByRole('tab', { name: /Customer requests/ })).toContainText('1')

    await page.reload()
    await page.getByRole('tab', { name: /Customer requests/ }).click()
    await expect(page.getByRole('table', { name: 'Customer requests' }).getByRole('row', { name: /Synthetic UI Customer/ })).toContainText('Waiting')
  })

  test('reorder: shortage book shows linked customer demand, adds a shortage, and reads proposals and empty purchase orders', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/reorder')
    await expect(page.getByRole('heading', { name: 'Short book & purchase orders', exact: true })).toBeVisible()

    // The customer request from the previous journey created a linked shortage in the same transaction.
    const entries = page.getByRole('table', { name: 'Shortage entries' })
    const linkedRow = entries.getByRole('row', { name: /Demo Para 500/ })
    await expect(linkedRow).toContainText('10 tablets')
    await expect(linkedRow).toContainText('Synthetic UI Customer')
    await expect(linkedRow).toContainText('Customer request')
    await expect(linkedRow).toContainText('Open')
    const grouped = page.getByRole('table', { name: 'Shortage demand grouped by medicine' })
    await expect(grouped.getByRole('row', { name: /Demo Para 500/ })).toContainText('10 tablets')

    // Add a manual shortage: inline validation, then success.
    await page.getByRole('button', { name: 'Add shortage', exact: true }).click()
    await page.getByRole('button', { name: 'Add to shortage book', exact: true }).click()
    await expect(page.getByText('Choose the medicine that is short.')).toBeVisible()
    await page.locator('select[name="shortageProduct"]').selectOption({ label: 'Demo Azith 500 — DEMO-AZITH-500' })
    await page.locator('input[name="shortageQty"]').fill('3')
    await page.locator('input[name="shortageReason"]').fill('Synthetic UI shelf gap')
    await page.getByRole('button', { name: 'Add to shortage book', exact: true }).click()
    await expect(page.getByText(/Shortage of 3 tablets for “Demo Azith 500” added to the book\./)).toBeVisible()

    const azithRow = entries.getByRole('row', { name: /Demo Azith 500/ })
    await expect(azithRow).toContainText('3 tablets')
    await expect(azithRow).toContainText('Synthetic UI shelf gap')
    await expect(azithRow).toContainText('Manual')
    await expect(grouped.getByRole('row', { name: /Demo Azith 500/ })).toContainText('3 tablets')

    await page.reload()
    await expect(page.getByRole('table', { name: 'Shortage entries' }).getByRole('row', { name: /Demo Azith 500/ })).toContainText('Synthetic UI shelf gap')

    // Reorder proposals: real calculation over seeded stock + the shortages just created.
    await page.getByRole('tab', { name: 'Reorder proposals' }).click()
    await expect(page.getByRole('heading', { name: 'Transparent replenishment proposals' })).toBeVisible()
    const proposals = page.getByRole('table', { name: 'Reorder proposals' })
    await expect(proposals).toBeVisible()
    // The medicine created in the catalogue journey is included too (no stock policy → covered).
    await expect(proposals.getByRole('row', { name: /Synthetic UI Paracetamol/ })).toContainText('Covered')
    const syrupRow = proposals.getByRole('row', { name: /Demo Cough Syrup/ })
    await expect(syrupRow).toContainText('Order')
    await expect(syrupRow).toContainText('₹1.12')
    const azithProposal = proposals.getByRole('row', { name: /Demo Azith 500/ })
    await expect(azithProposal).toContainText('Review')
    await expect(azithProposal).toContainText('3 tablets')
    await expect(azithProposal).toContainText('Open shortage demand')

    // The formula provenance is shown, not hidden in code.
    await page.getByText('How these proposals are calculated').click()
    await expect(page.getByText(/Last 30 calendar days ending on the store business date, inclusive\./)).toBeVisible()
    await expect(page.getByText(/max\(0, target - position\) rounded UP to the default purchase-unit pack multiple\./)).toBeVisible()

    // Purchase orders are read-only and empty at this point.
    await page.getByRole('tab', { name: 'Purchase orders' }).click()
    await expect(page.getByText('No purchase orders yet.')).toBeVisible()
    await expect(page.getByText('Purchase orders are shown read-only in this slice.')).toBeVisible()
  })

  test('reorder: a draft purchase order created through the local API appears in the read-only list and its detail view', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/reorder')
    await expect(page.getByRole('heading', { name: 'Short book & purchase orders', exact: true })).toBeVisible()

    // No purchase-order UI is in scope for this slice, so create a synthetic draft
    // through the real local API (same session + CSRF token) and assert the read side.
    const order = await page.evaluate(async () => {
      const session = await (await fetch('/api/auth/session')).json()
      const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken as string }
      const suppliers = await (await fetch('/api/suppliers?active=true&q=Demo%20Distributors')).json()
      const products = await (await fetch('/api/products?q=DEMO-SYRUP-100')).json()
      const response = await fetch('/api/purchase-orders', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          supplierId: suppliers.items[0].id,
          expectedDate: '2027-01-10',
          notes: 'Synthetic UI purchase order',
          lines: [{ productId: products.items[0].id, qtyBase: 24, unitCostPaise: 650 }],
        }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(`PO create failed: ${JSON.stringify(body)}`)
      return { orderNo: body.orderNo as string, status: body.status as string }
    })
    expect(order.status).toBe('draft')

    await page.getByRole('tab', { name: 'Purchase orders' }).click()
    const orders = page.getByRole('table', { name: 'Purchase orders' })
    await expect(orders).toBeVisible()
    const row = orders.getByRole('row', { name: new RegExp(order.orderNo) })
    await expect(row).toContainText('Demo Distributors')
    await expect(row).toContainText('Draft')
    await expect(row).toContainText('10 Jan 2027')
    await expect(row).toContainText('₹156.00')

    await page.getByRole('button', { name: `View purchase order ${order.orderNo}` }).click()
    const detail = page.getByRole('region', { name: 'Purchase order detail' })
    await expect(detail.getByRole('heading', { name: order.orderNo, exact: true })).toBeVisible()
    await expect(detail).toContainText('Demo Cough Syrup')
    await expect(detail).toContainText('24 bottles')
    await expect(detail).toContainText('₹6.50')
    await expect(detail).toContainText('₹156.00')
    await expect(detail).toContainText('Synthetic UI purchase order')

    // Still there after a reload (read from the API, not local component state).
    await page.reload()
    await page.getByRole('tab', { name: 'Purchase orders' }).click()
    await expect(page.getByRole('table', { name: 'Purchase orders' }).getByRole('row', { name: new RegExp(order.orderNo) })).toContainText('Draft')
  })

  test('expiry: window filter changes the real queue, buckets and values render, and supplier returns show an honest empty state', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/expiry')
    await expect(page.getByRole('heading', { name: 'Expiry & supplier returns', exact: true })).toBeVisible()

    const queue = page.getByRole('table', { name: 'Expiry action queue' })
    await expect(queue).toBeVisible()
    await expect(queue.locator('tbody tr')).toHaveCount(2)
    await expect(page.locator('.stat-card').filter({ hasText: 'Lots in window' })).toContainText('2')
    await expect(page.locator('.stat-card').filter({ hasText: 'Value at risk' })).toContainText('₹2.54')
    await expect(page.locator('.ops-bucket')).toHaveCount(5)
    await expect(page.locator('.ops-bucket').filter({ hasText: '≤30 days' })).toContainText('1 lot')
    await expect(page.locator('.ops-bucket').filter({ hasText: '≤90 days' })).toContainText('₹2.16 at risk')

    const expiring = queue.getByRole('row', { name: /Demo Short Expiry 30/ })
    await expect(expiring).toContainText('EXP-30')
    await expect(expiring).toContainText('in 30 days')
    await expect(expiring).toContainText('Return deadline passed')
    await expect(expiring).toContainText('₹0.38')
    const para = queue.getByRole('row', { name: /Demo Para 500/ })
    await expect(para).toContainText('DP500-A')
    await expect(para).toContainText('Return due')
    await expect(para).toContainText('Return by 14 Jan 2027')
    await expect(para).toContainText('₹2.16')

    // 30-day window excludes the 68-day Para 500 lot but keeps the 30-day lot.
    await page.getByRole('button', { name: '30 days', exact: true }).click()
    await expect(queue.locator('tbody tr')).toHaveCount(1)
    await expect(queue.getByRole('row', { name: /Demo Short Expiry 30/ })).toBeVisible()
    await expect(queue.getByRole('row', { name: /Demo Para 500/ })).toHaveCount(0)
    await expect(page.locator('.stat-card').filter({ hasText: 'Lots in window' })).toContainText('1')

    // "All lots" reveals the long-dated shelf as well.
    await page.getByRole('button', { name: 'All lots', exact: true }).click()
    await expect(queue.locator('tbody tr')).toHaveCount(11)
    await expect(queue.getByRole('row', { name: /Demo Azith 250/ })).toContainText('in 99 days')

    // Supplier returns & claims: read-only and honestly empty in the seed.
    await page.getByRole('tab', { name: /Supplier returns & claims/ }).click()
    await expect(page.getByText('No supplier returns yet.')).toBeVisible()
    await expect(page.getByText('Supplier returns and claim events are shown read-only in this slice.')).toBeVisible()
  })

  test('suppliers list renders terms and search, and cashier sees read-only catalogue and a shortened reorder view', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)
    await page.goto('/suppliers')
    await expect(page.getByRole('heading', { name: 'Suppliers & payables', exact: true })).toBeVisible()
    const suppliers = page.getByRole('table', { name: 'Suppliers' })
    await expect(suppliers).toBeVisible()
    await expect(suppliers.locator('tbody tr')).toHaveCount(3)
    await expect(suppliers.getByRole('row', { name: /Demo Distributors/ })).toContainText('Lead time 2 days · return window 45 days')
    await expect(suppliers.getByRole('row', { name: /Unverified Terms Trader/ })).toContainText('Return terms unverified')
    await page.getByRole('searchbox', { name: 'Search suppliers' }).fill('Sample Pharma')
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(suppliers.locator('tbody tr')).toHaveCount(1)
    await expect(page.getByText(/Showing 1 of 1 supplier/)).toBeVisible()

    // Cashier: catalogue and inventory are readable, writes and reorder tabs are gated.
    await page.locator('.user-chip').click()
    await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
    await signIn(page, CASHIER.username, CASHIER.password)

    await page.goto('/catalogue')
    await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Medicine catalogue' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Add medicine/ })).toHaveCount(0)
    await expect(page.getByText('Your role can search and view the catalogue. Adding medicines requires catalogue management access.')).toBeVisible()

    await page.goto('/inventory')
    await expect(page.getByRole('table', { name: 'Stock lots' })).toBeVisible()

    await page.goto('/reorder')
    await expect(page.getByRole('heading', { name: 'Short book & purchase orders', exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Shortage book' })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Reorder proposals/ })).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /Purchase orders/ })).toHaveCount(0)
    await expect(page.getByText('Your role can work the shortage book. Reorder proposals and purchase orders need reorder or purchasing access.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add shortage', exact: true })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Shortage entries' })).toContainText('Synthetic UI shelf gap')

    await page.goto('/customers')
    await expect(page.getByRole('heading', { name: 'Customers & requests', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add customer', exact: true })).toBeVisible()
    await page.getByRole('tab', { name: /Customer requests/ }).click()
    await expect(page.getByRole('button', { name: 'Add request', exact: true })).toBeVisible()

    await page.goto('/expiry')
    await expect(page.getByRole('heading', { name: 'Expiry & supplier returns', exact: true })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Expiry action queue' })).toBeVisible()

    await page.goto('/suppliers')
    await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()
  })

  test('accountant is read-only on catalogue and customers and cannot open reorder', async ({ page }) => {
    await signIn(page, ACCOUNTANT.username, ACCOUNTANT.password)

    await page.goto('/catalogue')
    await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Medicine catalogue' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Add medicine/ })).toHaveCount(0)
    await expect(page.getByText('Read-only for your role')).toBeVisible()

    await page.goto('/customers')
    await expect(page.getByRole('heading', { name: 'Customers & requests', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add customer', exact: true })).toHaveCount(0)
    await page.getByRole('tab', { name: /Customer requests/ }).click()
    await expect(page.getByRole('button', { name: 'Add request', exact: true })).toHaveCount(0)
    await expect(page.getByText('Your role can view customer requests. Adding a request needs customer or shortage access.')).toBeVisible()

    await page.goto('/reorder')
    await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()

    // Accountant has no expiry.read → the route guard is honest about it.
    await page.goto('/expiry')
    await expect(page.getByRole('heading', { name: 'This area is not available for your role' })).toBeVisible()

    await page.goto('/suppliers')
    await expect(page.getByRole('heading', { name: 'Suppliers & payables', exact: true })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Suppliers' })).toBeVisible()
  })

  test('an API error on a new screen is shown honestly and the retry recovers', async ({ page }) => {
    await signIn(page, OWNER.username, OWNER.password)

    let failOnce = true
    await page.route(/\/api\/products\?/, async (route) => {
      if (failOnce) {
        failOnce = false
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'SYNTHETIC_UI_FAILURE', message: 'The local catalogue service is temporarily unavailable.' } }),
        })
      } else {
        await route.continue()
      }
    })

    await page.goto('/catalogue')
    await expect(page.getByRole('heading', { name: 'Medicine catalogue', exact: true })).toBeVisible()
    await expect(page.getByText('This data could not be loaded from the local server')).toBeVisible()
    await expect(page.getByText('The local catalogue service is temporarily unavailable.')).toBeVisible()
    await expect(page.getByRole('table', { name: 'Medicine catalogue' })).toHaveCount(0)

    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByRole('table', { name: 'Medicine catalogue' })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Medicine catalogue' }).getByRole('row', { name: /Demo Para 500/ })).toContainText('220 tablets saleable')
    await page.unroute(/\/api\/products\?/)
  })

  test('all new operational screens stay inside a 1024×768 viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await signIn(page, OWNER.username, OWNER.password)

    const routes: Array<[string, string]> = [
      ['/catalogue', 'Medicine catalogue'],
      ['/inventory', 'Inventory & lots'],
      ['/customers', 'Customers & requests'],
      ['/reorder', 'Short book & purchase orders'],
      ['/expiry', 'Expiry & supplier returns'],
      ['/suppliers', 'Suppliers & payables'],
    ]
    for (const [route, heading] of routes) {
      await page.goto(route)
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
      await expect(page.locator('.panel, .ops-empty, .ops-loading').first()).toBeVisible()
      await page.waitForLoadState('networkidle')
      expect(await noHorizontalOverflow(page), `${route} must not overflow at 1024px`).toBe(true)
    }

    // Reorder tabs and expiry buckets must also fit.
    await page.goto('/reorder')
    await page.getByRole('tab', { name: 'Reorder proposals' }).click()
    await expect(page.getByRole('table', { name: 'Reorder proposals' })).toBeVisible()
    expect(await noHorizontalOverflow(page)).toBe(true)

    await page.goto('/expiry')
    await expect(page.locator('.ops-bucket')).toHaveCount(5)
    expect(await noHorizontalOverflow(page)).toBe(true)
  })
})
