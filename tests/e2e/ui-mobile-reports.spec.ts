import { test, expect, type Page } from '@playwright/test'

/**
 * UI — SYS-07 optional mobile owner reports & sync status.
 *
 * Real flow: owner generates a single-use pairing code in Settings → Mobile
 * reports; a separate phone-sized browser context (no desktop session) opens
 * /m, pairs with the code and reads the read-only snapshot. Totals are compared
 * with the desktop reports API for the same store/date; the last-sync timestamp
 * is shown; dropping the phone's connection keeps the saved snapshot and marks
 * it stale (no invented numbers); reconnecting refreshes without duplicating
 * business records; owner revocation locks the phone out and clears its cache.
 * Non-owners never see the tab and are refused by the API.
 */

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function openMobileTab(page: Page): Promise<void> {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Mobile reports/ }).click()
  await expect(page.getByTestId('mobile-reports-panel')).toBeVisible()
}

function formatInr(paise: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(paise / 100)
}

test.describe('SYS-07 owner mobile reports & sync status UI', () => {
  test('owner pairs a phone from Settings; the phone shows correct totals + timestamp, stale/offline state on disconnect, refresh on reconnect with no duplicates, and revocation locks it out', async ({ page, browser }) => {
    await signIn(page, 'owner', 'Owner#2026')
    const session = (await (await page.request.get('/api/auth/session')).json()) as { store: { businessDate: string; name: string } }
    const businessDate = session.store.businessDate
    const dashboard = (await (await page.request.get(`/api/reports/dashboard?date=${businessDate}`)).json()) as {
      sales: { count: number; totalPaise: number; grossPaise: number }
      dues: { supplier: { totalPaise: number }; customer: { totalPaise: number } }
      pendingVarianceAcknowledgements: { count: number }
    }
    const inventory = (await (await page.request.get(`/api/reports/inventory?asOf=${businessDate}`)).json()) as {
      totals: { saleableValuePaise: number; saleableQtyBase: number; lots: number }
    }

    await openMobileTab(page)
    await expect(page.getByTestId('mobile-url')).toContainText('/m')
    await expect(page.getByTestId('mobile-devices')).toContainText('No phones paired yet')

    // Generate a single-use pairing code (shown on the desktop for 5 minutes).
    await page.getByTestId('mobile-generate-code').click()
    const codeCard = page.getByTestId('mobile-pairing-code')
    await expect(codeCard).toBeVisible()
    const code = (await codeCard.locator('.mobile-code-value').innerText()).trim()
    expect(code).toMatch(/^[A-Z0-9]{8}$/)
    await expect(codeCard).toContainText('Expires in')

    // ---- Phone: separate 390×844 context with no desktop session.
    const origin = new URL(page.url()).origin
    const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const phone = await phoneCtx.newPage()
    try {
      await phone.goto(`${origin}/m`)
      await expect(phone.getByTestId('mobile-pair-screen')).toBeVisible()
      await expect(phone.getByRole('heading', { name: 'Pair this phone' })).toBeVisible()
      // An invalid code is rejected with an explicit message; no snapshot appears.
      await phone.getByTestId('mobile-pair-code').fill('ZZZZ9999')
      await phone.getByTestId('mobile-pair-submit').click()
      await expect(phone.getByTestId('mobile-pair-error')).toContainText('MOBILE_PAIRING_INVALID')
      await expect(phone.getByTestId('mobile-snapshot')).toHaveCount(0)

      await phone.getByTestId('mobile-pair-code').fill(code)
      await phone.getByTestId('mobile-pair-label').fill('Owner E2E phone')
      await phone.getByTestId('mobile-pair-submit').click()
      const snap = phone.getByTestId('mobile-snapshot')
      await expect(snap).toBeVisible()
      await expect(phone.getByTestId('mobile-status-pill')).toContainText('Live snapshot')
      await expect(phone.getByTestId('mobile-sync-status')).toContainText('Last successful sync')
      // Correct totals for this store/date: identical to the authoritative desktop reports.
      await expect(phone.getByTestId('mobile-sales-total')).toHaveText(formatInr(dashboard.sales.totalPaise))
      await expect(phone.getByTestId('mobile-pending-acks')).toHaveText(String(dashboard.pendingVarianceAcknowledgements.count))
      await expect(phone.getByText(session.store.name).first()).toBeVisible()
      await expect(phone.getByText(`as of ${businessDate}`).first()).toBeVisible()
      await expect(phone.getByTestId('mobile-sync-card')).toContainText('Last successful backup')
      await expect(phone.getByTestId('mobile-sync-card')).toContainText('Last applied update')
      await expect(phone.getByTestId('mobile-sync-card')).toContainText('App 0.1.0')
      // Snapshot stock value reflects the authoritative inventory report (saleable lots from the seed + any earlier specs' sales).
      await expect(phone.getByTestId('mobile-snapshot')).toContainText(formatInr(inventory.totals.saleableValuePaise))
      // 390×844: no page-level horizontal overflow.
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)

      // ---- Desktop panel now shows the paired phone and its last successful sync.
      await page.getByTestId('mobile-reports-panel').getByRole('button', { name: 'Refresh' }).click()
      const row = page.getByTestId('mobile-devices').getByRole('row', { name: /Owner E2E phone/ })
      await expect(row).toBeVisible()
      await expect(row).toContainText('Active')
      await expect(row).not.toContainText('Never synced')
      await expect(page.getByTestId('mobile-reports-panel')).toContainText('Last phone sync')

      // ---- Disconnect the phone's link to the shop PC: cached snapshot stays, explicitly stale.
      const salesCountBefore = dashboard.sales.count
      const lastSyncedBefore = await phone.getByTestId('mobile-sync-status').locator('strong').first().innerText()
      await phone.route('**/api/mobile/reports/snapshot**', (route) => route.abort('failed'))
      await phone.getByTestId('mobile-refresh').click()
      await expect(phone.getByTestId('mobile-stale-banner')).toBeVisible()
      await expect(phone.getByTestId('mobile-stale-banner')).toContainText('Offline')
      await expect(phone.getByTestId('mobile-stale-banner')).toContainText('not live')
      await expect(phone.getByTestId('mobile-status-pill')).toContainText('Stale')
      // The saved snapshot is still the old one (timestamp unchanged), not fabricated current numbers.
      await expect(phone.getByTestId('mobile-sales-total')).toHaveText(formatInr(dashboard.sales.totalPaise))
      await expect(phone.getByTestId('mobile-sync-status').locator('strong').first()).toHaveText(lastSyncedBefore)
      await expect(phone.getByTestId('mobile-snapshot')).toBeVisible()
      // No business records were created by the offline/refresh attempts.
      const dashboardOffline = (await (await page.request.get(`/api/reports/dashboard?date=${businessDate}`)).json()) as { sales: { count: number } }
      expect(dashboardOffline.sales.count).toBe(salesCountBefore)

      // ---- Reconnect: refresh returns a live snapshot; totals unchanged, no duplicate records.
      await phone.unroute('**/api/mobile/reports/snapshot**')
      await phone.getByTestId('mobile-refresh').click()
      await expect(phone.getByTestId('mobile-status-pill')).toContainText('Live snapshot')
      await expect(phone.getByTestId('mobile-stale-banner')).toHaveCount(0)
      await expect(phone.getByTestId('mobile-sales-total')).toHaveText(formatInr(dashboard.sales.totalPaise))
      const dashboardAfter = (await (await page.request.get(`/api/reports/dashboard?date=${businessDate}`)).json()) as { sales: { count: number; totalPaise: number } }
      expect(dashboardAfter.sales.count).toBe(salesCountBefore)
      expect(dashboardAfter.sales.totalPaise).toBe(dashboard.sales.totalPaise)
      // A second refresh still shows the same count (read-only; no duplicated snapshot records).
      await phone.getByTestId('mobile-refresh').click()
      await expect(phone.getByTestId('mobile-status-pill')).toContainText('Live snapshot')
      await expect(phone.getByTestId('mobile-sales-total')).toHaveText(formatInr(dashboard.sales.totalPaise))

      // ---- Revoke the phone on the desktop: its next refresh is refused, cache cleared, no metrics shown.
      await row.getByRole('button', { name: 'Revoke' }).click()
      await expect(row).toContainText('Revoked')
      await phone.getByTestId('mobile-refresh').click()
      await expect(phone.getByTestId('mobile-access-ended')).toBeVisible()
      await expect(phone.getByTestId('mobile-access-ended')).toContainText('Mobile access is not available')
      await expect(phone.getByTestId('mobile-access-ended')).toContainText('MOBILE_ACCESS_REVOKED')
      await expect(phone.getByTestId('mobile-snapshot')).toHaveCount(0)
      await expect(phone.getByTestId('mobile-sales-total')).toHaveCount(0)
      expect(await phone.evaluate(() => localStorage.getItem('pharmacy.mobile.owner.v1'))).toBeNull()
    } finally {
      await phoneCtx.close()
    }
  })

  test('phone offline with no cached snapshot shows an honest unavailable state (no fabricated metrics); non-owner staff have no tab and are refused by /m and the API', async ({ page, browser }) => {
    // ---- Phone-shaped context with no saved snapshot and the snapshot endpoint unreachable.
    await page.goto('/login')
    const origin = new URL(page.url()).origin
    const offlineCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const offline = await offlineCtx.newPage()
    try {
      await offline.route('**/api/mobile/reports/snapshot**', (route) => route.abort('failed'))
      await offline.goto(`${origin}/m`)
      await expect(offline.getByTestId('mobile-unavailable')).toBeVisible()
      await expect(offline.getByTestId('mobile-unavailable')).toContainText('No saved snapshot')
      await expect(offline.getByTestId('mobile-sales-total')).toHaveCount(0)
      await expect(offline.getByTestId('mobile-snapshot')).toHaveCount(0)
      // Once reachable, an unpaired phone is taken to the pairing screen (still no metrics).
      await offline.unroute('**/api/mobile/reports/snapshot**')
      await offline.getByTestId('mobile-retry').click()
      await expect(offline.getByTestId('mobile-pair-screen')).toBeVisible()
      await expect(offline.getByTestId('mobile-snapshot')).toHaveCount(0)
    } finally {
      await offlineCtx.close()
    }

    // ---- Cashier: no Mobile reports tab; /m and APIs are refused; no metrics rendered.
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/settings')
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /Mobile reports/ })).toHaveCount(0)
    expect((await page.request.get('/api/mobile/reports/snapshot')).status()).toBe(403)
    expect((await page.request.post('/api/mobile/pairing', { data: {} })).status()).toBe(403)
    expect((await page.request.get('/api/mobile/devices')).status()).toBe(403)
    await page.goto('/m')
    await expect(page.getByTestId('mobile-access-ended')).toBeVisible()
    await expect(page.getByTestId('mobile-access-ended')).toContainText('Mobile access is not available')
    await expect(page.getByTestId('mobile-snapshot')).toHaveCount(0)
    await expect(page.getByTestId('mobile-sales-total')).toHaveCount(0)

    // ---- 1024×768 owner desktop panel: no horizontal overflow.
    await page.context().clearCookies()
    await signIn(page, 'owner', 'Owner#2026')
    await page.setViewportSize({ width: 1024, height: 768 })
    await openMobileTab(page)
    await expect(page.getByTestId('mobile-url')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  })
})
