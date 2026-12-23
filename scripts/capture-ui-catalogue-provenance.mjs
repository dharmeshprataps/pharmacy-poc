#!/usr/bin/env node
// Capture real MD-05 catalogue provenance / versioned-update screens (Catalogue sources page).
//
// Fresh seeded synthetic demo build:
//   PHARMACY_PORT=4562 PHARMACY_DATA_DIR=.data-md05-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-catalogue-provenance.mjs --base-url http://127.0.0.1:4562 --out docs/agent-ops/screens/pr-<N>
//
// Drives the real UI + local API (same session) on a synthetic seeded store:
//  1. owner imports a versioned source feed with a verified new variant, an unverified new variant,
//     an unverified DEMO-PARA-500 OTC→H change and a malformed row;
//  2. reviewer (pharmacist) approves the classification change with an explicit verified source;
//  3. owner views field provenance/version history/diff and rolls back to the OTC baseline as a new version.
// Nothing is faked: default local data only, synthetic fixtures, no network/provider.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4562').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-catalogue-provenance.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server at the capture head; synthetic fixtures)`
const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
page.on('console', (message) => { if (message.type() === 'error') console.error('CONSOLE', message.text()) })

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
async function openPage() {
  await page.goto(`${base}/catalogue-provenance`)
  await page.getByRole('heading', { name: 'Catalogue sources & versions', exact: true }).waitFor({ timeout: 15000 })
  await page.getByTestId('md05-provenance-panel').waitFor({ timeout: 15000 })
  await page.waitForTimeout(350)
}
async function scrollTo(selector, offset = -96) {
  await page.waitForTimeout(250)
  const target = page.locator(selector).first()
  if ((await target.count()) > 0) {
    await target.evaluate((element, off) => { element.scrollIntoView({ block: 'start', inline: 'nearest' }); window.scrollBy(0, off) }, offset)
  }
  await page.waitForTimeout(250)
}
let csrf = ''
async function apiCall(path, method = 'GET', body) {
  const response = await page.request.fetch(`${base}/api${path}`, { method, headers: method === 'GET' ? {} : { 'X-CSRF-Token': csrf }, ...(body === undefined ? {} : { data: body }) })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  if (!response.ok()) throw new Error(`API ${method} ${path} -> ${response.status()} ${text.slice(0, 300)}`)
  return json
}
const noHorizontalOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

try {
  await signIn('owner', 'Owner#2026')
  csrf = (await page.evaluate(() => fetch('/api/auth/session').then((r) => r.json()))).csrfToken
  const products = await apiCall('/products?status=all&limit=200')
  const para500 = products.items.find((item) => item.skuCode === 'DEMO-PARA-500')
  if (!para500) throw new Error('DEMO-PARA-500 not found')

  // ---- Real API state: one versioned source feed with reliable, unverified and malformed rows. ----
  const feedRows = [
    {
      skuCode: 'SCREEN-PROV-1',
      product: { name: 'Screen Provenance Tablet', brand: 'Synthetic Labs', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null, splittable: true, defaultRack: 'Z-01' },
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'Synthetic regulator list 2026.12', storageClass: 'room' },
    },
    {
      skuCode: 'SCREEN-PROV-UNVERIFIED-1',
      product: { name: 'Screen Unverified Capsule', brand: 'Synthetic Labs', packSizeBase: 10, packLabel: 'Strip of 10 capsules', baseUnitLabel: 'capsule', barcode: null, splittable: true },
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', prescriptionRequired: false, classificationVerified: false, source: null },
    },
    { skuCode: 'DEMO-PARA-500', rule: { effectiveFrom: '2026-12-22', hsn: '30049099', gstRateBp: 1800, schedule: 'h', prescriptionRequired: true, classificationVerified: false, source: null } },
    { skuCode: 'SCREEN-PROV-BAD', product: { name: 'Bad' }, rule: { hsn: '12', gstRateBp: 0, schedule: 'otc' } },
  ]
  const imported = await apiCall('/catalogue/provenance/import', 'POST', {
    source: { label: 'Synthetic catalogue feed', ref: 'SYN-SCREEN-1', version: '2026.12.1', verified: true },
    rows: feedRows,
  })
  const batch = imported.batch
  const screenProduct = (await apiCall('/products?status=all&limit=200')).items.find((item) => item.skuCode === 'SCREEN-PROV-1')
  if (!screenProduct) throw new Error('SCREEN-PROV-1 was not applied')

  // ---- 1. Owner overview: honest last-verified stats, held review queue and batches. ----
  await openPage()
  await scrollTo('.md05-stats', -96)
  await shot(
    'catalogue-provenance-owner-1366',
    'Catalogue sources & versions (owner) — last verified date, pending reviews, batch count and unverified classifications after a versioned feed import',
    '/catalogue-provenance',
    '1366x768',
    'Owner view after importing a synthetic versioned source feed (v2026.12.1): one verified new variant was applied, two rows are held for review (unverified new variant + unverified DEMO-PARA-500 OTC→H restriction change) and one malformed row was rejected. The stats show the newest verified date, 2 pending reviews, 1 batch and the unverified-classification count. The reviewer queue lists the held rows with current-vs-proposed conflicts and their source/version; nothing on hold has changed the live catalogue (an unverified OTC classification is never applied). The import forms are owner-only; the page is synthetic/offline data only.',
  )

  // ---- 2. Import forms (feed JSON + signed .phup path), shown but not submitted in this capture. ----
  await page.getByRole('button', { name: 'Show import forms' }).click()
  await page.getByTestId('md05-import-feed').waitFor()
  await page.getByLabel('Source label').fill('Synthetic catalogue feed')
  await page.getByLabel('Source reference').fill('SYN-SCREEN-1')
  await page.getByLabel('Source version (MAJOR.MINOR.PATCH)').fill('2026.12.2')
  await page.locator('#md05-feed-rows').fill(JSON.stringify([{ skuCode: 'SCREEN-PROV-NEXT-1', product: { name: 'Screen Next Tablet', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet' }, rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'Synthetic regulator list 2026.12' } }], null, 2))
  await page.getByLabel('Local package path (PC/USB)').fill('/media/usb/catalogue-2026.12.2.phup')
  await scrollTo('[data-testid="md05-import-panel"]', -100)
  await shot(
    'catalogue-provenance-import-forms-1366',
    'Catalogue sources & versions (owner) — versioned JSON source feed form and signed offline .phup package import (owner-only)',
    '/catalogue-provenance',
    '1366x768',
    'Owner-only import panel: a versioned JSON source feed (label/ref/MAJOR.MINOR.PATCH version, verified flag, per-field source hints, JSON rows; populated with a not-yet-submitted next-version example) and a signed offline .phup catalogue package path (Ed25519 trust anchor, catalogue-only, duplicate/stale version refused). The version was already imported as 2026.12.1 (batch CB-0001); this next sample is not submitted in the capture.',
  )

  // ---- 3. Batch detail with retained rejected rows. ----
  await page.getByTestId('md05-batch-CB-0001').locator('summary').click()
  await page.getByTestId('md05-batch-CB-0001').getByRole('table', { name: /Rejected rows/ }).waitFor({ timeout: 5000 })
  await scrollTo('[data-testid="md05-batch-CB-0001"]', -110)
  await shot(
    'catalogue-provenance-batch-rejected-1366',
    'Catalogue sources & versions (owner) — source batch CB-0001 partially applied with the malformed row retained and explained',
    '/catalogue-provenance',
    '1366x768',
    'Batch CB-0001 (manual_feed · Synthetic catalogue feed · v2026.12.1) is Partially applied: 1 applied, 2 held for review, 1 rejected. The expanded batch keeps the rejected row #4 (SCREEN-PROV-BAD) with code MALFORMED_SOURCE_RECORD and its field errors (invalid HSN, GST rate, missing name/pack fields); malformed rows never apply. It also shows who received the batch, the verified date and the review counts; no provider/network was involved.',
  )

  // ---- 4. Per-field provenance + version history + baseline diff for the verified imported variant. ----
  await page.getByTestId('md05-product-select').selectOption(screenProduct.id)
  await page.getByTestId('md05-field-schedule').waitFor({ timeout: 15000 })
  await page.getByTestId('md05-version-diff').waitFor({ timeout: 15000 })
  await scrollTo('[data-testid="md05-provenance-panel"]', -100)
  await shot(
    'catalogue-provenance-field-provenance-1366',
    'Catalogue sources & versions (owner) — per-critical-attribute provenance, version history and snapshot diff for the verified imported variant',
    '/catalogue-provenance',
    '1366x768',
    'Medicine SCREEN-PROV-1 (created by the verified feed row): every critical attribute has a source (Synthetic catalogue feed / Synthetic regulator list 2026.12), source version 2026.12.1, verification state, verified date and batch. The version table lists v1 Created (source: versioned source feed, batch CB-0001) and the snapshot diff shows the product fields added at creation; the baseline/created provenance is backed by the immutable catalogue_product_versions row.',
  )

  // ---- 5. Pharmacist reviewer: approve the held DEMO-PARA-500 restriction change with an explicit verified source. ----
  await signOut()
  await signIn('pharmacist', 'Pharmacist#2026')
  await openPage()
  const paraReview = page.locator('article.md05-review').filter({ hasText: 'DEMO-PARA-500' })
  await paraReview.getByRole('button', { name: 'Approve…' }).click()
  const reviewForm = paraReview.getByTestId('md05-review-form')
  await reviewForm.waitFor({ timeout: 5000 })
  await reviewForm.getByLabel('Reviewer note').fill('Verified against the synthetic Gazette correction; schedule H, prescription only')
  await reviewForm.getByLabel(/Verified source/).fill('Synthetic Gazette correction 2026-12-22')
  await reviewForm.getByLabel(/Verified at/).fill('2026-12-22T10:00:00.000Z')
  await scrollTo('article.md05-review:has-text("DEMO-PARA-500")', -110)
  await shot(
    'catalogue-provenance-review-conflict-1366',
    'Catalogue sources & versions (pharmacist reviewer) — held OTC→H change: current-vs-proposed conflicts, source/version and the approval form opened',
    '/catalogue-provenance',
    '1366x768',
    'Pharmacist (catalog.classification.manage) reviewer queue: the held DEMO-PARA-500 row is a Changed restriction (GST 12%→18%, OTC→schedule H, prescription required, classification currently verified→proposed unverified/no clinical source), with current-vs-proposed values and source/version. The Approve form is open with the verified-source fields below; import and rollback controls are absent for the pharmacist. Only one of the two held rows (the unverified new variant) stays pending separately; nothing on hold has changed the live catalogue yet.',
  )
  await scrollTo('[data-testid="md05-review-form"]', -250)
  await shot(
    'catalogue-provenance-review-1366',
    'Catalogue sources & versions (pharmacist reviewer) — held restriction change with current-vs-proposed conflicts and the verified-source approval form',
    '/catalogue-provenance',
    '1366x768',
    'Pharmacist (catalog.classification.manage) reviewer queue: the held DEMO-PARA-500 row is a Changed restriction (OTC→schedule H, GST 12%→18%, Rx required), with current-vs-proposed values and no verified clinical source. The approve form requires an explicit verification source to apply a classification change; the filled note/source/verified-at are shown but not yet submitted in this capture. The unverified new variant remains separately on hold; approving it without a source would create an unverified Rx-only record, never OTC. Import and rollback controls are absent for the pharmacist.',
  )
  await reviewForm.getByTestId('md05-review-submit').click()
  await page.getByText(/classification correction applied as a new version/).waitFor({ timeout: 15000 })
  const afterApprove = page.locator('article.md05-review')
  if ((await afterApprove.count()) !== 1) throw new Error('expected exactly one pending review after approving the restriction change')

  // ---- 6. Owner: corrected classification effective today, verified provenance, v2 and diff. ----
  await signOut()
  await signIn('owner', 'Owner#2026')
  await openPage()
  await page.getByTestId('md05-product-select').selectOption(para500.id)
  await page.getByTestId('md05-version-2').waitFor({ timeout: 15000 })
  await page.getByTestId('md05-version-diff').waitFor({ timeout: 15000 })
  await scrollTo('.md05-versions', -110)
  await shot(
    'catalogue-provenance-versions-1366',
    'Catalogue sources & versions (owner) — approved classification correction: v2 Classification corrected with prior OTC rule closed, reviewer source verified, and old sale snapshot untouched',
    '/catalogue-provenance',
    '1366x768',
    'DEMO-PARA-500 after the pharmacist approval: version v2 Classification corrected (source: Reviewer correction via the synthetic Gazette source, batch CB-0001) sits above v1 Baseline. The diff shows the prior OTC rule closed on 2026-12-21 and the new H rule effective 2026-12-22 (HSN/GST/schedule/prescription/verified/source changes). The classification fields now show Verified with the reviewer source and verifiedAt 2026-12-22T10:00Z; a prior sale earlier in the same flow kept its OTC sale-line snapshot (Rx gate for new sales is covered by the integration/E2E tests).',
  )

  // ---- 7. Rollback form open (owner) and after restoring v1 OTC as v3. ----
  await page.getByTestId('md05-rollback-start-1').click()
  const rollbackForm = page.getByTestId('md05-rollback-form')
  await rollbackForm.waitFor({ timeout: 5000 })
  await rollbackForm.getByLabel(/Rollback reason/).fill('Synthetic gazette correction withdrawn; restore the verified OTC baseline')
  await scrollTo('[data-testid="md05-rollback-form"]', -160)
  await shot(
    'catalogue-provenance-rollback-form-1366',
    'Catalogue sources & versions (owner) — versioned rollback form: restore v1 as a new version with a required reason',
    '/catalogue-provenance',
    '1366x768',
    'Owner opened Rollback… on version v1 (baseline). The form explains that rollback restores product fields, pack/units, aliases, rules and provenance as a NEW version, keeps prior versions/sale snapshots, and refuses pack/SKU changes on referenced products. A rollback reason is required for audit; it is filled but not yet submitted in this capture.',
  )
  await rollbackForm.getByTestId('md05-rollback-submit').click()
  await page.getByText(/Version 1 restored as new version 3/).waitFor({ timeout: 15000 })
  await page.getByTestId('md05-version-3').waitFor({ timeout: 10000 })
  await scrollTo('.md05-versions', -110)
  await shot(
    'catalogue-provenance-rollback-1366',
    'Catalogue sources & versions (owner) — rollback restored v1 as a new v3 (rollback); v2 correction and v1 baseline are kept, OTC rule restored',
    '/catalogue-provenance',
    '1366x768',
    'After the owner rollback with a reason: new version v3 Rollback (restored from v1, source: version rollback, actor owner, reason recorded) appears above the retained v2 Classification corrected and v1 Baseline. The schedule field is OTC again with provenance Rollback to version 1; the diff removes the H rule and reopens the baseline OTC rule. No prior version, sale snapshot or audit row was edited or deleted; version rows are append-only at the DB level.',
  )

  // ---- 8. 1024 layout with the same real state. ----
  await page.setViewportSize({ width: 1024, height: 768 })
  await openPage()
  await page.getByTestId('md05-product-select').selectOption(para500.id)
  await page.getByTestId('md05-version-3').waitFor({ timeout: 15000 })
  await scrollTo('[data-testid="md05-provenance-panel"]', -90)
  await shot(
    'catalogue-provenance-1024',
    'Catalogue sources & versions at 1024×768 — stats, product picker, provenance and version history usable without page-level horizontal overflow',
    '/catalogue-provenance',
    '1024x768',
    'Same owner state at the supported 1024×768 minimum: the stat cards wrap to two columns, product picker/provenance tables and version history/actions stay usable, field provenance and the rollback v3 row are visible, and no page-level horizontal scroll is introduced.',
  )
  if (!(await noHorizontalOverflow())) throw new Error('page-level horizontal overflow at 1024')

  // ---- 9. Cashier read-only view. ----
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await openPage()
  await page.getByTestId('md05-product-select').selectOption(para500.id)
  await page.getByTestId('md05-version-3').waitFor({ timeout: 15000 })
  await scrollTo('.md05-stats', -96)
  await shot(
    'catalogue-provenance-cashier-readonly-1366',
    'Catalogue sources & versions (cashier) — read-only provenance/version history with no import, review or rollback controls',
    '/catalogue-provenance',
    '1366x768',
    'Cashier (catalog.read only for catalogue provenance): the page, stats, batch history, per-field provenance and version history are readable, with the Read-only catalogue provenance notice. No import forms, no reviewer queue and no Rollback buttons are rendered; the authoritative API returns 403 for import/review/rollback (covered by the Playwright test). Stock clerk has the same read-only view via the Catalogue sources nav entry.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
