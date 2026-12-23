import { test, expect, type Page } from '@playwright/test'

/**
 * SYS-16 — Settings → External services (owner/cashier/pharmacist/stock clerk).
 *
 * Real UI against the default `unconfigured` external gateway: every capability
 * must be honestly Unavailable (no fabricated ack). The owner dispatches a
 * pending-UPI verification (it becomes Unavailable without a provider call),
 * records a manual confirmation with a bank/UPI reference, cancels an
 * outbound message with a reason, and retries a failed card verification whose
 * tender is no longer pending. A cashier can act on digital-payment
 * verification only; a pharmacist is read-only; a stock clerk has no tab.
 * The table fits at the 1024px target width with no page-level horizontal
 * scroll. Provider acknowledgements/timeouts/races are covered by the
 * integration suite (external-degradation.test.ts).
 *
 * This spec runs LAST (ui-zz-…): the shared seeded E2E store is used by every
 * spec, and this one creates real pending sales/outbox rows. Before each
 * scenario it cancels any still-open/failed outbox rows left by earlier specs
 * (a manual fallback action; it never deletes audit/outbox history) so its
 * backlog counts start from a known state and no earlier spec's rows are sent.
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

async function csrfHeaders(page: Page): Promise<Record<string, string>> {
  const session = (await (await page.request.get('/api/auth/session')).json()) as { csrfToken: string }
  return { 'X-CSRF-Token': session.csrfToken }
}

async function apiGet<T = any>(page: Page, target: string): Promise<T> {
  const response = await page.request.get(target)
  expect(response.status(), `${target} -> ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function apiPost(page: Page, target: string, data: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await page.request.post(target, { headers: await csrfHeaders(page), data })
  const text = await response.text()
  return { status: response.status(), body: text ? JSON.parse(text) : null }
}

async function ensureOpenShift(page: Page): Promise<void> {
  const current = await apiGet<{ shift: { id: string } | null }>(page, '/api/shifts/current')
  if (!current.shift) {
    const opened = await apiPost(page, '/api/shifts/open', { openingCashPaise: 200000, notes: 'E2E SYS-16 external services shift', idempotencyKey: `e2e-sys16-open-${Date.now()}` })
    expect(opened.status, JSON.stringify(opened.body)).toBe(200)
  }
}

async function productId(page: Page, sku: string): Promise<string> {
  const products = await apiGet<{ items: Array<{ id: string; skuCode: string }> }>(page, `/api/products?q=${encodeURIComponent(sku)}`)
  const found = products.items.find((item) => item.skuCode === sku)
  if (!found) throw new Error(`product ${sku} not found`)
  return found.id
}

async function createPendingSale(page: Page, input: { key: string; reference: string; sku: string; mode: 'upi' | 'card'; amountPaise: number; withCash?: boolean }): Promise<{ saleId: string; tenderId: string }> {
  const product = await productId(page, input.sku)
  const tenders =
    input.mode === 'upi'
      ? [
          { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
          { mode: 'upi', amountPaise: input.amountPaise, reference: input.reference },
        ]
      : [{ mode: 'card', amountPaise: input.amountPaise, reference: input.reference }]
  const created = await apiPost(page, '/api/sales', {
    idempotencyKey: input.key,
    items: [{ productId: product, unitCode: 'pack', qtyUnits: input.mode === 'upi' ? 2 : 1 }],
    tenders,
  })
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  const tender = created.body.tenders.find((row: { mode: string }) => row.mode === input.mode)
  return { saleId: created.body.sale.id as string, tenderId: tender.id as string }
}

async function openExternalServices(page: Page): Promise<void> {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /External services/ }).click()
  await expect(page.getByTestId('external-service-digital_payment_verification')).toBeVisible()
}

async function clearOpenOutbox(page: Page): Promise<void> {
  const existing = await apiGet<{ items: Array<Record<string, any>> }>(page, '/api/outbox?limit=200')
  for (const item of existing.items) {
    if (['queued', 'pending', 'unavailable', 'failed'].includes(item.status)) {
      const cancelled = await apiPost(page, `/api/outbox/${item.id}/cancel`, { reason: 'E2E SYS-16 setup: clear an earlier test operation before this scenario' })
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
    }
  }
}

const noHorizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

test.describe('SYS-16 Settings → External services', () => {
  test('owner: honest unavailable state, dispatch, manual confirm/cancel, retry of a failed verification, and the 1024 layout', async ({ page }) => {
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)
    await clearOpenOutbox(page)

    // ---- Real local state: a pending UPI sale (verification queued), a pending card sale whose tender is
    //      then failed at the counter (verification failed TENDER_FAILED), and an owner-created outbound message. ----
    const upi = await createPendingSale(page, { key: 'e2e-external-upi-1', reference: 'E2E-UPI-1', sku: 'DEMO-VITC-500', mode: 'upi', amountPaise: 5000 })
    const card = await createPendingSale(page, { key: 'e2e-external-card-1', reference: 'E2E-CARD-1', sku: 'DEMO-PARA-650', mode: 'card', amountPaise: 3600 })
    const failed = await apiPost(page, `/api/tenders/${card.tenderId}/fail`, { note: 'E2E: customer cancelled the card payment at the counter' })
    expect(failed.status, JSON.stringify(failed.body)).toBe(200)
    const message = await apiPost(page, '/api/outbox', { kind: 'outbound_message', idempotencyKey: 'e2e-external-msg-1', payload: { channel: 'sms', to: '9000000101', body: 'Your order is ready for pickup.' } })
    expect(message.status, JSON.stringify(message.body)).toBe(200)
    expect(message.body.item.status).toBe('queued')

    const all = await apiGet<{ items: Array<Record<string, any>> }>(page, '/api/outbox?limit=200')
    const upiItem = all.items.find((row) => row.sourceId === upi.tenderId)!
    const cardItem = all.items.find((row) => row.sourceId === card.tenderId)!
    const msgItem = all.items.find((row) => row.idempotencyKey === 'e2e-external-msg-1')!
    expect(upiItem).toMatchObject({ kind: 'digital_payment_verification', status: 'queued' })
    expect(cardItem).toMatchObject({ kind: 'digital_payment_verification', status: 'failed', lastErrorCode: 'TENDER_FAILED' })
    expect(msgItem).toMatchObject({ kind: 'outbound_message', status: 'queued' })

    await openExternalServices(page)

    // ---- Honest capability state: no provider is configured and nothing is claimed as sent. ----
    await expect(page.getByText('No external provider is configured — nothing is claimed as sent automatically')).toBeVisible()
    for (const kind of ['digital_payment_verification', 'supplier_order', 'outbound_message', 'network_integration']) {
      const service = page.getByTestId(`external-service-${kind}`)
      await expect(service).toBeVisible()
      await expect(service).toContainText('Unavailable')
      await expect(service).toContainText('No provider is configured for this capability')
    }

    const upiRow = page.getByTestId(`outbox-row-${upiItem.id}`)
    const cardRow = page.getByTestId(`outbox-row-${cardItem.id}`)
    const msgRow = page.getByTestId(`outbox-row-${msgItem.id}`)
    await expect(upiRow).toContainText('Queued')
    await expect(upiRow).toContainText('Attempts 0 / 3')
    await expect(cardRow).toContainText('Failed')
    await expect(cardRow).toContainText('TENDER_FAILED')
    await expect(msgRow).toContainText('Queued')
    // Nothing is acknowledged yet: no ack reference/provider/ack time is shown for our three operations.
    await expect(upiRow).toContainText('No acknowledgement yet')
    await expect(cardRow).toContainText('No acknowledgement yet')
    await expect(msgRow).toContainText('No acknowledgement yet')

    // ---- Attempt due now: the unconfigured capability is unavailable; no provider call, no attempt consumed. ----
    await page.getByRole('button', { name: /Attempt due now/ }).click()
    await expect(page.getByText(/Checked 2 due operation\(s\): 0 confirmed, 0 pending verification, 0 failed, 2 unavailable/)).toBeVisible()
    await expect(upiRow).toContainText('Unavailable')
    await expect(upiRow).toContainText('CAPABILITY_UNAVAILABLE')
    await expect(upiRow).toContainText('Attempts 0 / 3')
    // The already-failed card verification was not due and stays failed with the tender's reason.
    await expect(cardRow).toContainText('TENDER_FAILED')

    // ---- Manual fallback: record the bank/UPI reference observed out-of-band for the pending UPI tender. ----
    await upiRow.getByRole('button', { name: 'Confirm…' }).click()
    const confirmForm = upiRow.locator('.integrations-action-form')
    await expect(confirmForm).toBeVisible()
    await confirmForm.getByLabel('External reference (optional)').fill('E2E-UPI-MANUAL-1')
    await confirmForm.getByRole('button', { name: 'Record confirmation' }).click()
    await expect(upiRow).toContainText('Confirmed')
    await expect(upiRow).toContainText('E2E-UPI-MANUAL-1')
    await expect(upiRow).toContainText('manual_confirmed')
    await expect(page.getByText(/recorded as confirmed with reference E2E-UPI-MANUAL-1/)).toBeVisible()
    // Confirmed rows are terminal: no retry/confirm/cancel actions and no attempt was consumed.
    await expect(upiRow.getByRole('button', { name: 'Retry now' })).toHaveCount(0)
    await expect(upiRow.getByRole('button', { name: 'Confirm…' })).toHaveCount(0)
    await expect(upiRow).toContainText('Attempts 0 / 3')

    // The manual confirmation went through the authoritative tender workflow: one tender confirmation, no cash row.
    const upiSale = await apiGet<{ tenders: Array<Record<string, any>> }>(page, `/api/sales/${upi.saleId}`)
    expect(upiSale.tenders.find((row) => row.id === upi.tenderId)).toMatchObject({ status: 'confirmed', provider_status: 'manual_confirmed', reference: 'E2E-UPI-MANUAL-1' })
    const upiAfter = await apiGet<{ item: Record<string, any>; attempts: unknown[] }>(page, `/api/outbox/${upiItem.id}`)
    expect(upiAfter.item).toMatchObject({ status: 'confirmed', provider: 'manual', providerStatus: 'manual_confirmed', externalRef: 'E2E-UPI-MANUAL-1', attempts: 0 })
    expect(upiAfter.attempts).toEqual([])

    // ---- Cancel an outbound message with a reason: nothing is claimed as sent. ----
    await msgRow.getByRole('button', { name: 'Cancel…' }).click()
    const cancelForm = msgRow.locator('.integrations-action-form')
    await expect(cancelForm).toBeVisible()
    await cancelForm.getByLabel('Cancellation reason').fill('E2E: customer asked not to be messaged')
    await cancelForm.getByRole('button', { name: 'Cancel operation' }).click()
    await expect(msgRow).toContainText('Cancelled')
    await expect(msgRow).toContainText('CANCELLED_BY_OPERATOR')
    await expect(msgRow).toContainText('E2E: customer asked not to be messaged')
    await expect(msgRow.getByRole('button', { name: 'Confirm…' })).toHaveCount(0)
    const msgAfter = await apiGet<{ item: Record<string, any>; attempts: unknown[] }>(page, `/api/outbox/${msgItem.id}`)
    expect(msgAfter.item).toMatchObject({ status: 'cancelled', externalRef: null, provider: null, attempts: 0 })
    expect(msgAfter.attempts).toEqual([])

    // ---- Retry now on a failed verification: in this unconfigured deployment the capability is still
    //      unavailable, so the fresh bounded run (budget 3→6) makes no provider attempt and consumes no
    //      attempt number. The linked tender stays failed (source of truth); nothing is resent. ----
    await cardRow.getByRole('button', { name: 'Retry now' }).click()
    await expect(cardRow).toContainText('Unavailable')
    await expect(cardRow).toContainText('CAPABILITY_UNAVAILABLE')
    await expect(page.getByText(/Retry for Digital payment verification: Unavailable \(CAPABILITY_UNAVAILABLE\)/)).toBeVisible()
    await expect(cardRow).toContainText('Attempts 0 / 6') // failed→retry extended the bounded run; no provider attempt was made
    const cardAfter = await apiGet<{ item: Record<string, any>; attempts: unknown[] }>(page, `/api/outbox/${cardItem.id}`)
    expect(cardAfter.item).toMatchObject({ status: 'unavailable', lastErrorCode: 'CAPABILITY_UNAVAILABLE', attempts: 0, externalRef: null })
    expect(cardAfter.item.nextAttemptAt).toBeTruthy()
    expect(cardAfter.attempts).toEqual([])
    const cardSale = await apiGet<{ tenders: Array<Record<string, any>> }>(page, `/api/sales/${card.saleId}`)
    expect(cardSale.tenders.find((row) => row.id === card.tenderId)).toMatchObject({ status: 'failed' })

    // The message was never sent and the unconfigured capability was never called: no attempt history at all.
    const caps = await apiGet<Record<string, any>>(page, '/api/outbox/capabilities')
    expect(caps.provider).toBe('unconfigured')
    expect(caps.summary).toMatchObject({ openOperations: 1, failedOperations: 0, legacyOperations: 0 })
    const digitalCounts = caps.services.find((service: { kind: string }) => service.kind === 'digital_payment_verification').counts
    expect(digitalCounts).toMatchObject({ failed: 0, queued: 0, unavailable: 1 })
    expect(digitalCounts.confirmed).toBeGreaterThanOrEqual(1) // ours, plus any earlier manually confirmed payment
    expect(caps.services.find((service: { kind: string }) => service.kind === 'outbound_message').counts).toMatchObject({ queued: 0, unavailable: 0 })

    // ---- 1024×768: the panel/table/actions remain usable without page-level horizontal overflow. ----
    await page.setViewportSize({ width: 1024, height: 768 })
    await openExternalServices(page)
    const upiRow1024 = page.getByTestId(`outbox-row-${upiItem.id}`)
    await expect(upiRow1024).toBeVisible()
    await expect(upiRow1024).toContainText('E2E-UPI-MANUAL-1')
    await expect(page.getByTestId(`outbox-row-${msgItem.id}`)).toContainText('Cancelled')
    expect(await noHorizontalOverflow(page)).toBe(true)
    const tableFits = await page.evaluate(() => {
      const table = document.querySelector('.integrations-table')
      return table ? table.scrollWidth <= table.clientWidth + 1 : false
    })
    expect(tableFits).toBe(true)
  })

  test('cashier acts on digital-payment verification only; pharmacist is read-only; stock clerk has no tab', async ({ page }) => {
    // Owner prepares an outbound message (owner-only kind) and an open shift.
    await signIn(page, 'owner', 'Owner#2026')
    await ensureOpenShift(page)
    await clearOpenOutbox(page)
    const message = await apiPost(page, '/api/outbox', { kind: 'outbound_message', idempotencyKey: 'e2e-external-cashier-msg-1', payload: { channel: 'sms', to: '9000000102', body: 'Your order is ready for pickup.' } })
    expect(message.status, JSON.stringify(message.body)).toBe(200)
    const msgItem = message.body.item as Record<string, any>
    await signOut(page)

    // Cashier creates a pending card payment; its verification is the digital kind the cashier may manage.
    await signIn(page, 'cashier', 'Cashier#2026')
    const card = await createPendingSale(page, { key: 'e2e-external-cashier-card-1', reference: 'E2E-CASHIER-CARD-1', sku: 'DEMO-PARA-650', mode: 'card', amountPaise: 3600 })
    const items = await apiGet<{ items: Array<Record<string, any>> }>(page, '/api/outbox?limit=200')
    const cardItem = items.items.find((row) => row.sourceId === card.tenderId)!
    expect(cardItem).toMatchObject({ kind: 'digital_payment_verification', status: 'queued' })

    await openExternalServices(page)
    const cardRow = page.getByTestId(`outbox-row-${cardItem.id}`)
    const msgRow = page.getByTestId(`outbox-row-${msgItem.id}`)
    await expect(cardRow).toContainText('Queued')
    await expect(cardRow.getByRole('button', { name: 'Confirm…' })).toBeVisible()
    await expect(cardRow.getByRole('button', { name: 'Cancel…' })).toBeVisible()
    await expect(cardRow.getByRole('button', { name: 'Retry now' })).toBeVisible()

    // Supplier/message kinds are owner-only for the cashier: no action buttons, honest "Owner only" copy,
    // even though the cashier holds payment.manage.
    await expect(msgRow).toContainText('Queued')
    await expect(msgRow).toContainText('Owner only')
    await expect(msgRow.getByRole('button', { name: 'Confirm…' })).toHaveCount(0)
    await expect(msgRow.getByRole('button', { name: 'Cancel…' })).toHaveCount(0)
    await expect(msgRow.getByRole('button', { name: 'Retry now' })).toHaveCount(0)

    // Dispatch as cashier: only the digital-payment verification is considered; the owner-only message stays queued.
    await page.getByRole('button', { name: /Attempt due now/ }).click()
    await expect(page.getByText(/Checked 1 due operation\(s\): 0 confirmed, 0 pending verification, 0 failed, 1 unavailable/)).toBeVisible()
    await expect(cardRow).toContainText('CAPABILITY_UNAVAILABLE')
    await expect(msgRow).toContainText('Queued')
    await expect(msgRow).not.toContainText('Unavailable')

    // Cashier may cancel the digital-payment verification; the tender itself stays pending for the counter workflow.
    await cardRow.getByRole('button', { name: 'Cancel…' }).click()
    const cancelForm = cardRow.locator('.integrations-action-form')
    await cancelForm.getByLabel('Cancellation reason').fill('E2E cashier: customer left before paying')
    await cancelForm.getByRole('button', { name: 'Cancel operation' }).click()
    await expect(cardRow).toContainText('Cancelled')
    const cardAfter = await apiGet<{ item: Record<string, any> }>(page, `/api/outbox/${cardItem.id}`)
    expect(cardAfter.item).toMatchObject({ status: 'cancelled', lastErrorCode: 'CANCELLED_BY_OPERATOR' })
    const cardSale = await apiGet<{ tenders: Array<Record<string, any>> }>(page, `/api/sales/${card.saleId}`)
    expect(cardSale.tenders.find((row) => row.id === card.tenderId)).toMatchObject({ status: 'pending' })

    // The API enforces the same boundary: the cashier cannot enqueue or act on an owner-only kind.
    const forbiddenEnqueue = await apiPost(page, '/api/outbox', { kind: 'outbound_message', idempotencyKey: 'e2e-forbidden-msg', payload: { channel: 'sms', to: '9000000103', body: 'should be refused' } })
    expect(forbiddenEnqueue.status).toBe(403)
    const forbiddenConfirm = await apiPost(page, `/api/outbox/${msgItem.id}/confirm`, { externalRef: 'E2E-NOT-ALLOWED' })
    expect(forbiddenConfirm.status).toBe(403)
    const forbiddenCancel = await apiPost(page, `/api/outbox/${msgItem.id}/cancel`, { reason: 'E2E cashier should not be able to cancel this' })
    expect(forbiddenCancel.status).toBe(403)
    expect((await apiGet<{ item: Record<string, any> }>(page, `/api/outbox/${msgItem.id}`)).item).toMatchObject({ status: 'queued', externalRef: null })

    // ---- Pharmacist (report.dashboard only): the tab and honest state are visible, but it is read-only. ----
    await signOut(page)
    await signIn(page, 'pharmacist', 'Pharmacist#2026')
    await openExternalServices(page)
    await expect(page.getByText('Read-only view', { exact: true })).toBeVisible()
    await expect(page.getByText(/Your role can see external-operation status but cannot retry, confirm or cancel it/)).toBeVisible()
    await expect(page.getByRole('button', { name: /Attempt due now/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Confirm…' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Cancel…' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Retry now' })).toHaveCount(0)
    await expect(page.getByTestId(`outbox-row-${msgItem.id}`)).toContainText('Queued')
    await expect(page.getByTestId(`outbox-row-${cardItem.id}`)).toContainText('Cancelled')

    // ---- Stock clerk: no External services tab at all (no outbox/report/payment read permission). ----
    await signOut(page)
    await signIn(page, 'stockclerk', 'Stock#2026')
    await page.goto('/settings')
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /External services/ })).toHaveCount(0)
  })
})
