#!/usr/bin/env node
// Capture real screenshots for INV-08 (#17): cold-storage locations, temperature log,
// excursion quarantine and pharmacist review on the /cold-chain screen.
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-coldchain-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-cold-chain.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// The script sets up (through the real local API as the seeded stock clerk): a cold
// location 2–8°C with an assigned demo lot, an in-range 5.2°C reading corrected to
// 6.1°C (original retained as superseded) and a 12.4°C out-of-range reading that
// quarantines the lot and opens a review. It signs in as the seeded pharmacist in
// the browser, assigns the action owner, adds a note, releases the lot to saleable
// and closes the review, then captures the overview, locations/assign, pending and
// resolved excursion cards, and the dated log with its correction history.
import { chromium, request } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4321').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-cold-chain.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_DATA_DIR=.data-coldchain-screens server at capture head; synthetic demo data, setup via real local API, review through the browser UI)`

const screens = []

async function apiCall(ctx, method, path, csrf, data) {
  const headers = csrf ? { 'X-CSRF-Token': csrf } : {}
  const res = method === 'GET' ? await ctx.get(path, { headers }) : await ctx.fetch(path, { method, headers, data })
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { raw: text }
  }
  if (!res.ok()) throw new Error(`${method} ${path} -> ${res.status()}: ${text}`)
  return body
}

async function apiLogin(username, password) {
  const ctx = await request.newContext({ baseURL: base })
  const res = await ctx.post('/api/auth/login', { data: { username, password } })
  if (!res.ok()) throw new Error(`API login failed for ${username}: ${res.status()} ${await res.text()}`)
  const body = await res.json()
  return { ctx, csrf: body.csrfToken }
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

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
  await page.locator('.app-shell').waitFor({ timeout: 15000 })
}

async function openColdChain() {
  await page.goto(`${base}/cold-chain`)
  await page.getByRole('heading', { name: 'Cold chain & temperature', level: 1 }).waitFor({ timeout: 15000 })
  await page.locator('[data-testid="excursion-card"]').first().waitFor({ timeout: 15000 })
}

async function scrollToSelector(selector, offset = -110) {
  await page.waitForTimeout(450)
  await page.evaluate(
    ([sel, off]) => {
      const element = document.querySelector(sel)
      if (!element) return
      element.scrollIntoView({ block: 'start', inline: 'nearest' })
      window.scrollBy(0, off)
    },
    [selector, offset],
  )
  await page.waitForTimeout(300)
}

try {
  // -------- Setup through the real API as the seeded stock clerk --------
  const stock = await apiLogin('stockclerk', 'Stock#2026')
  const loc = await apiCall(stock.ctx, 'POST', '/api/storage-locations', stock.csrf, {
    code: 'COLD-01',
    name: 'Vaccine & insulin fridge',
    storageClass: 'cold',
    minTempMilliC: 2000,
    maxTempMilliC: 8000,
    rack: 'C-01',
    notes: 'Approved 2–8°C; checked every morning and evening',
  })
  await apiCall(stock.ctx, 'POST', '/api/storage-locations', stock.csrf, {
    code: 'ROOM-01',
    name: 'Dispensary ambient shelf',
    storageClass: 'room',
    minTempMilliC: 15000,
    maxTempMilliC: 25000,
    rack: 'A-01',
    notes: 'Approved below 25°C, dry',
  })
  const lots = await apiCall(stock.ctx, 'GET', '/api/inventory/lots?limit=100&includeZero=false')
  const lot = lots.items.find((item) => item.product.skuCode === 'DEMO-AZITH-250' && item.saleableBase >= 20) ?? lots.items.find((item) => item.saleableBase >= 20) ?? lots.items[0]
  if (!lot) throw new Error('No saleable demo lot found for the cold-chain capture')
  await apiCall(stock.ctx, 'PATCH', `/api/inventory/lots/${lot.id}/storage-location`, stock.csrf, { storageLocationId: loc.id })

  const now = Date.now()
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString()
  const initial = await apiCall(stock.ctx, 'POST', '/api/temperature-logs', stock.csrf, {
    locationId: loc.id,
    observedAt: at(190),
    tempMilliC: 5200,
    source: 'manual',
    sensorId: 'FRIDGE-01-THERMO',
    notes: 'Morning round; door seal checked',
  })
  const correction = await apiCall(stock.ctx, 'POST', `/api/temperature-logs/${initial.log.id}/correct`, stock.csrf, {
    tempMilliC: 6100,
    reason: 'Thermometer display read 6.1°C; 5.2°C was a transcription slip',
  })
  const excursionResult = await apiCall(stock.ctx, 'POST', '/api/temperature-logs', stock.csrf, {
    locationId: loc.id,
    observedAt: at(25),
    tempMilliC: 12400,
    source: 'manual',
    sensorId: 'FRIDGE-01-THERMO',
    notes: 'Door left ajar between 07:10 and 07:25',
  })
  if (!excursionResult.excursion) throw new Error('Out-of-range reading did not create an excursion')
  console.log(`setup: lot ${lot.product.name} / ${lot.batchNo} (${lot.saleableBase} saleable); excursion ${excursionResult.excursion.id}; correction ${correction.log.id}`)

  // -------- Pharmacist review through the real UI --------
  await signIn('pharmacist', 'Pharmacist#2026')
  await openColdChain()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)

  await shot(
    'cold-chain-overview-1366',
    'Cold chain — overview stats and record-reading form (pharmacist, one excursion pending)',
    '/cold-chain',
    '1366x768',
    'Pharmacist view after the stock clerk recorded a 5.2°C reading (corrected to 6.1°C) and a 12.4°C out-of-range reading at COLD-01 (approved 2.0–8.0°C). One excursion is pending pharmacist review; the assigned demo lot is quarantined (60 base units). The record-reading form shows location/limits, observed time, temperature, required sensor ID and source.',
  )

  await scrollToSelector('[data-testid="storage-locations-panel"]', -100)
  await page.locator('select[name="assignLocation"]').selectOption({ label: 'COLD-01 · Vaccine & insulin fridge' })
  await page.locator('select[name="assignLot"]').selectOption({ index: 1 })
  await shot(
    'cold-chain-locations-assign-1366',
    'Cold chain — configured storage locations, approved limits and lot assignment',
    '/cold-chain',
    '1366x768',
    'Two configured locations (COLD-01 cold 2.0–8.0°C; ROOM-01 room 15.0–25.0°C) with their affected saleable lots. At capture time COLD-01 previews 0 affected saleable lots because the only assigned lot is quarantined under the pending review; the assign-lot form has that demo lot selected as the assign target. The form links a lot explicitly to a location without changing stock; lots without an explicit assignment fall back to the product storage-class rule.',
  )

  await page.evaluate(() => window.scrollTo(0, 0))
  await page.locator('[data-testid="excursion-card"]').first().scrollIntoViewIfNeeded()
  const card = page.locator('[data-testid="excursion-card"]').first()
  await card.scrollIntoViewIfNeeded()
  await card.getByLabel(/Review reason/).fill('Fridge door ajar; pharmacist assessing the affected lot against the cold-chain limits')
  await card.locator('select[name^="owner-"]').selectOption({ label: 'Demo Pharmacist' })
  await card.getByTestId('assign-owner').click()
  await card.getByText(/Action owner set to Demo Pharmacist/).first().waitFor()
  await card.locator('input[name^="note-"]').fill('Door-seal check completed; fridge recovered to 5.4°C; lot held in quarantine pending assessment')
  await card.getByTestId('add-note').click()
  await card.getByText(/Dated review note added/).waitFor()
  await card.getByTestId('review-history').locator('summary').click()
  await card.getByTestId('review-history').locator('li').first().waitFor()
  await scrollToSelector('[data-testid="excursion-card"]', -100)
  await shot(
    'cold-chain-excursion-pending-1366',
    'Cold chain — pending excursion: quarantined lot, action owner, review reason and disposition actions',
    '/cold-chain',
    '1366x768',
    'Pharmacist review of the 12.4°C reading at COLD-01: the assigned lot is quarantined (saleable 0, quarantined 60) and pending disposition. The pharmacist claimed the action owner, added a dated note and entered the review reason. Release to saleable / Dispose / Supplier return are visible; the append-only history lists detection, quarantine, assignment and note. The cashier/stock-clerk roles cannot see these actions.',
  )

  // Release to saleable and close the review with the same reason.
  await card.getByRole('button', { name: 'Release to saleable' }).click()
  await card.getByText(/released to saleable/).first().waitFor()
  await card.getByTestId('resolve-excursion').click()
  await card.getByText('Resolved', { exact: true }).first().waitFor()
  await card.getByText(/Review resolved and recorded in the excursion history/).waitFor()
  await card.getByTestId('review-history').locator('li').last().waitFor()
  await page.waitForTimeout(400)
  await scrollToSelector('[data-testid="excursion-card"]', -100)
  await shot(
    'cold-chain-excursion-resolved-1366',
    'Cold chain — resolved excursion with released lot and dated disposition/reason history',
    '/cold-chain',
    '1366x768',
    'After pharmacist assessment the lot was released back to saleable through the INV-02 state transition (quarantined 0, saleable restored) and the review was closed with a reason. The card shows the resolution disposition/reason, reviewing pharmacist and timestamp; the full history records detection, quarantine, action-owner assignment, note, lot disposition and resolution. The action controls are replaced by the resolved state; an identical retry is idempotent.',
  )

  await scrollToSelector('[data-testid="temperature-logs-panel"]', -100)
  await shot(
    'cold-chain-log-corrections-1366',
    'Cold chain — dated temperature log with in-range, excursion and correction history',
    '/cold-chain',
    '1366x768',
    'The dated log shows all three readings for COLD-01: 5.2°C superseded by a 6.1°C correction (both rows retained; correction reason shown), and the 12.4°C excursion that opened the now-resolved review. Every row keeps location, approved-range snapshot, sensor ID, source, operator and recorded time; correcting a reading never auto-releases quarantine.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
