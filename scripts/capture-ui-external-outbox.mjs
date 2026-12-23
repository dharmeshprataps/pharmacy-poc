#!/usr/bin/env node
// Capture real SYS-16 external-service status / outbox screens (Settings → External services).
//
// Fresh seeded synthetic demo build; default (unconfigured) external gateway:
//   PHARMACY_PORT=4561 PHARMACY_DATA_DIR=.data-external-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-external-outbox.mjs --base-url http://127.0.0.1:4561 --out docs/agent-ops/screens/pr-<N>
//
// The script drives the real API (same local server, same session) to create:
//  - a pending-UPI sale (digital_payment_verification outbox row) that dispatch marks unavailable;
//  - a pending-card sale whose tender is failed at the counter (outbox failed TENDER_FAILED);
//  - a placed purchase order (supplier_order outbox row) confirmed manually by phone;
//  - an outbound message request that dispatch marks unavailable.
// Then it captures the owner view (capabilities + outbox + inline manual-confirm form),
// the 1024 layout, the cashier view and the pharmacist read-only view. No provider is configured,
// so every capability is honestly unavailable and nothing is faked as sent.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4561').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-external-outbox.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server with the default unconfigured external gateway, built at the capture head)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
page.on('console', (message) => {
  if (message.type() === 'error') console.error('CONSOLE', message.text())
})

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(350)
  const image = `${id}.png`
  await page.screenshot({ path: join(outDir, image), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', image)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor({ timeout: 20000 })
}

async function signOut() {
  await page.locator('.user-chip').click()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor({ timeout: 15000 })
}

async function openIntegrations() {
  await page.goto(`${base}/settings`)
  await page.locator('.settings-tabs').waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: /External services/i }).click()
  await page.waitForSelector('[data-testid="external-service-digital_payment_verification"]', { timeout: 15000 })
  await page.waitForTimeout(300)
}

async function scrollTo(selector, offset = -96) {
  await page.waitForTimeout(250)
  const target = page.locator(selector).first()
  if ((await target.count()) > 0) {
    await target.evaluate((element, off) => {
      element.scrollIntoView({ block: 'start', inline: 'nearest' })
      window.scrollBy(0, off)
    }, offset)
  }
  await page.waitForTimeout(250)
}

let csrf = ''
async function apiCall(path, method = 'GET', body) {
  const response = await page.request.fetch(`${base}/api${path}`, {
    method,
    headers: method === 'GET' ? {} : { 'X-CSRF-Token': csrf },
    ...(body === undefined ? {} : { data: body }),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  if (!response.ok()) throw new Error(`API ${method} ${path} -> ${response.status()} ${text.slice(0, 300)}`)
  return json
}

try {
  // ---- Owner: fresh store, empty outbox, default unconfigured provider. ----
  await signIn('owner', 'Owner#2026')
  await openIntegrations()
  await shot(
    'external-services-empty-1366',
    'Settings → External services — default deployment: every capability unavailable (provider not configured), manual fallbacks, empty outbox',
    '/settings',
    '1366x768',
    'Fresh synthetic demo store, owner. Default gateway is `unconfigured`, so all four capabilities are honestly Unavailable with reason provider_not_configured and each shows its manual fallback (plain operator language, no API jargon). The retry/timeout policy strip (3 attempts/run, backoff cap, 2 s provider timeout, single-flight lease 7 s, batch 25) is visible; the six state definitions sit in the contract-reference section below the fold. No outbox operation exists yet: the empty table explains that a pending UPI/card tender or a placed purchase order creates one. No provider is called and nothing is claimed as sent.',
  )

  // ---- Create real state through the local API (same session/cookies/CSRF as the browser). ----
  csrf = (await page.evaluate(() => fetch('/api/auth/session').then((r) => r.json()))).csrfToken
  const products = await apiCall('/products?q=DEMO-')
  const bySku = (sku) => products.items.find((item) => item.skuCode === sku).id
  const vitcId = bySku('DEMO-VITC-500')
  const para650Id = bySku('DEMO-PARA-650')
  const para500Id = bySku('DEMO-PARA-500')
  const suppliers = await apiCall('/suppliers')
  const sup1 = suppliers.items.find((supplier) => supplier.code === 'SUP-01').id

  // 1. Pending-UPI sale: the counter commits locally; a verification outbox row is queued.
  const upiSale = await apiCall('/sales', 'POST', {
    idempotencyKey: 'screen-upi-1',
    items: [{ productId: vitcId, unitCode: 'pack', qtyUnits: 2 }],
    tenders: [
      { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
      { mode: 'upi', amountPaise: 5000, reference: 'UPI-SCREEN-1' },
    ],
  })
  if (upiSale.sale?.total_paise !== 8400) throw new Error('unexpected UPI sale total')

  // 2. Pending-card sale, then the cashier marks the tender failed → outbox failed TENDER_FAILED.
  const cardSale = await apiCall('/sales', 'POST', {
    idempotencyKey: 'screen-card-1',
    items: [{ productId: para650Id, unitCode: 'pack', qtyUnits: 1 }],
    tenders: [{ mode: 'card', amountPaise: 3600, reference: 'CARD-SCREEN-1' }],
  })
  const cardTenderId = cardSale.tenders.find((tender) => tender.mode === 'card').id
  await apiCall(`/tenders/${cardTenderId}/fail`, 'POST', { note: 'Customer cancelled the card payment at the counter' })

  // 3. A placed purchase order → supplier_order outbox row (queued, then unavailable on dispatch).
  const po = await apiCall('/purchase-orders', 'POST', {
    supplierId: sup1,
    expectedDate: '2026-12-24',
    notes: 'Synthetic screen-capture purchase order',
    lines: [{ productId: para500Id, qtyBase: 20, unitCode: 'pack', unitCostPaise: 3000 }],
  })
  await apiCall(`/purchase-orders/${po.id}/place`, 'POST', {})

  // 4. An outbound message request (authorized owner action) → queued.
  await apiCall('/outbox', 'POST', {
    kind: 'outbound_message',
    idempotencyKey: 'screen-msg-1',
    payload: { channel: 'sms', to: '9000000101', body: 'Your order is ready for pickup at the counter.' },
  })

  // Default unconfigured gateway: dispatch marks the queued items unavailable without any provider call.
  const dispatched = await apiCall('/outbox/dispatch', 'POST', {})
  if (dispatched.summary.unavailable !== 3) throw new Error(`expected 3 unavailable items, got ${JSON.stringify(dispatched.summary)}`)

  // Manual fallback for the supplier order: ordered by phone, distributor reference recorded.
  const supplierItems = await apiCall('/outbox?kind=supplier_order')
  const supplierItem = supplierItems.items.find((item) => item.sourceId === po.id)
  await apiCall(`/outbox/${supplierItem.id}/confirm`, 'POST', { externalRef: 'PHONE-ORDER-77', note: 'Ordered by phone; distributor confirmed the order number' })

  await openIntegrations()
  await page.waitForSelector('[data-testid^="outbox-row-"]', { timeout: 15000 })
  await scrollTo('.integrations-panel', -90)
  await shot(
    'external-services-owner-1366',
    'Settings → External services (owner) — unavailable capability cards with manual fallbacks, retry/timeout policy and the live backlog counts',
    '/settings',
    '1366x768',
    'Owner after real API activity on the seeded store: one pending-UPI verification, one failed card verification, one phone-confirmed supplier order and one outbound message. All four capabilities remain Unavailable (provider_not_configured) with their manual fallback text; the policy strip shows 3 attempts/run, 30 s → 60 s backoff (cap 15 min), 2 s provider timeout, single-flight lease 7 s (2 s timeout + 5 s grace) and batch 25. Capability cards show live Unavailable/Failed/Confirmed backlog counts (digital: Unavailable 1, Failed 1; supplier: Confirmed 1; message: Unavailable 1) and plain-language manual fallbacks. Counts update from the live outbox: confirmation and failure are shown separately; nothing claims a provider acknowledgement.',
  )

  const allItems = await apiCall('/outbox')
  const upiItem = allItems.items.find((item) => item.kind === 'digital_payment_verification' && item.payload.reference === 'UPI-SCREEN-1')
  const messageItem = allItems.items.find((item) => item.kind === 'outbound_message')
  const cardItem = allItems.items.find((item) => item.kind === 'digital_payment_verification' && item.payload.reference === 'CARD-SCREEN-1')

  await scrollTo('h3:has-text("External operations")', -110)
  await shot(
    'external-services-outbox-1366',
    'Settings → External services (owner) — durable outbox rows: unavailable pending-UPI verification, failed card verification, confirmed supplier order and unavailable outbound message',
    '/settings',
    '1366x768',
    'The outbox table shows the real rows created by the flows: Digital payment verification for UPI-SCREEN-1 (Unavailable after dispatch; 0/3 attempts; CAPABILITY_UNAVAILABLE), supplier order for the placed PO (Confirmed, phone reference PHONE-ORDER-77, provider manual), card verification for CARD-SCREEN-1 (Failed, TENDER_FAILED after the tender was failed at the counter) and the outbound message (Unavailable). Each row carries its idempotency key, attempt counter/next attempt where relevant, the acknowledgement/source and action columns with Retry now / Confirm… / Cancel… and the plain-language manual fallback under “What to do if it stays open”. No duplicate sale, tender, purchase order or message record exists; expected cash is unchanged by digital tenders.',
  )

  // Open the inline manual-confirm form on the pending-UPI verification row (no submit): shows the fallback action.
  const upiRow = page.locator(`[data-testid="outbox-row-${upiItem.id}"]`)
  await upiRow.scrollIntoViewIfNeeded()
  await upiRow.getByRole('button', { name: /Confirm…/ }).click()
  await upiRow.locator('.integrations-action-form').waitFor({ timeout: 5000 })
  await scrollTo(`[data-testid="outbox-row-${upiItem.id}"]`, -140)
  await shot(
    'external-services-confirm-form-1366',
    'Settings → External services (owner) — manual fallback form: record an out-of-band UPI/bank reference for the unavailable verification',
    '/settings',
    '1366x768',
    'The owner opened Confirm… on the unavailable pending-UPI verification. The inline form asks for an external reference the operator verified in the bank/UPI app (optional free text; hint: record only a reference you verified in the bank/UPI app, distributor confirmation or call log) and explains that recording it confirms the pending tender through the normal tender workflow. Nothing was submitted in this capture, so the row is still Unavailable. This is the local manual workflow: it never calls a provider and never creates a second payment or cash movement.',
  )
  await page.locator('.integrations-action-form').getByRole('button', { name: 'Close' }).click()

  // ---- 1024 layout of the same real state. ----
  await page.setViewportSize({ width: 1024, height: 768 })
  await openIntegrations()
  await page.waitForSelector('[data-testid^="outbox-row-"]', { timeout: 15000 })
  await scrollTo('h3:has-text("External operations")', -100)
  await shot(
    'external-services-outbox-1024',
    'Settings → External services at 1024×768 — the outbox table and manual workflow actions remain usable without horizontal page overflow',
    '/settings',
    '1024x768',
    'Same owner session and outbox state at 1024×768 (the supported minimum display). The capability cards stack to one column and the outbox table keeps its actions inside the available width at 1024 (shorter Status / attempts, Ack / source and Action headers; long idempotency keys wrap inside their cell); no page-level horizontal scroll is introduced by the new panel.',
  )

  // ---- Cashier view: payment.manage can act on digital-payment verification only. ----
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await page.setViewportSize({ width: 1366, height: 768 })
  await openIntegrations()
  await page.waitForSelector('[data-testid^="outbox-row-"]', { timeout: 15000 })
  await scrollTo('h3:has-text("External operations")', -110)
  await shot(
    'external-services-cashier-1366',
    'Settings → External services (cashier) — payment.manage can retry/confirm digital-payment verification; supplier/message rows stay owner-only',
    '/settings',
    '1366x768',
    'Cashier (payment.manage, report.dashboard; no outbox.manage): the External services tab is visible for reconciliation. The pending-UPI verification row offers Retry/Confirm/Cancel because digital-payment verification is counter/finance work. The supplier-order and outbound-message rows show “Owner only” with no action buttons. Attempt due now is available and only processes the actor’s permitted kinds (the API enforces this). The page shows the honest provider-not-configured state; no fake acknowledgement or cash movement exists.',
  )

  // ---- Pharmacist read-only view. ----
  await signOut()
  await signIn('pharmacist', 'Pharmacist#2026')
  await openIntegrations()
  await page.waitForSelector('[data-testid^="outbox-row-"]', { timeout: 15000 })
  await scrollTo('.integrations-panel', -90)
  await shot(
    'external-services-readonly-1366',
    'Settings → External services (pharmacist) — read-only capability and backlog status with no manual actions',
    '/settings',
    '1366x768',
    'Pharmacist (report.dashboard only; no payment.manage or outbox.manage): the panel is read-only. The info alert states that the owner or a payment.manage role handles manual fallback; no Retry/Confirm/Cancel buttons or Attempt due now button are rendered. Capability cards and outbox rows still show the real unavailable/confirmed/failed state.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
