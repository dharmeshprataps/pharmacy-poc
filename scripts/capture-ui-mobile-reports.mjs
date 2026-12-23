#!/usr/bin/env node
// Capture real screenshots for task-127 (SYS-07 optional mobile owner reports & sync status).
//
// Usage:
//   node scripts/capture-ui-mobile-reports.mjs --base-url http://127.0.0.1:4365 \
//     --out docs/agent-ops/screens/pr-<N> [--dest "/Volumes/One Touch/PharmacyMobileReportsEvidence"]
//
// Needs a freshly seeded demo workspace (PHARMACY_SEED_DEMO=1). It configures the
// SYS-14 backup + applies a small SYS-15 configuration package via the local API
// so the sync card shows real "last successful backup"/"last applied update",
// posts one real cash sale so sales/collections are non-zero, then drives the
// real owner Settings → Mobile reports panel and the standalone /m phone view
// (390×844 context, no desktop session) through pairing, snapshot, offline
// stale cache, reconnect, revocation and non-owner refusal.
import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4365').replace(/\/$/, '')
const outDir = arg('out', process.env.UI_SCREENSHOT_OUT ?? 'docs/agent-ops/screens/pr-0')
const dest = arg('dest', process.env.MOBILE_BACKUP_DEST ?? '/Volumes/One Touch/PharmacyMobileReportsEvidence')
const PASS = 'Capture-Mobile-Backup-Passphrase-2026'
const PRIVATE_KEY = join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem')
const evidence = `node scripts/capture-ui-mobile-reports.mjs --base-url ${base} --out ${outDir} --dest "${dest}"`

mkdirSync(outDir, { recursive: true })
mkdirSync(dest, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'pharmacy-capture-mobile-'))
const screens = []
const log = (message) => console.log(message)

const synthetic =
  'Synthetic demo seed + synthetic vendor key only; local SQLite + real local API; no internet/cloud. Phone screens are a separate 390×844 browser context (no desktop session) talking to the shop PC at the loopback/LAN URL — the real /m read-only snapshot. Discount/sale fixtures are synthetic; pre-update backup is written to the attached external “One Touch” volume (PharmacyMobileReportsEvidence). No real patient/product data.'

async function api(path, { method = 'GET', cookie = '', csrf = '', body } = {}) {
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  return { status: res.status, body: data, setCookie: res.headers.getSetCookie?.() ?? [], raw: text }
}

async function apiLogin(username, password) {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password } })
  if (res.status !== 200) throw new Error(`API login ${username} failed: ${res.status} ${res.raw}`)
  const cookie = (res.setCookie[0] ?? '').split(';')[0]
  return { cookie, csrf: res.body.csrfToken, store: res.body.store, user: res.body.user }
}

async function shot(page, { id, title, route, notes, viewport = '1366x768', fullPage = false }) {
  await page.waitForTimeout(350)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage, animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes: `${synthetic} ${notes}` })
  log(`captured ${id}.png`)
}

const browser = await chromium.launch()
try {
  const setup = await (await fetch(`${base}/api/setup/status`)).json()
  if (setup.needsSetup) throw new Error('Capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh data dir.')

  // ---- Prepare real sync evidence via the APIs: backup verified + one config update applied + one cash sale.
  const ownerApi = await apiLogin('owner', 'Owner#2026')
  const pass = await api('/api/backups/passphrase', { method: 'POST', cookie: ownerApi.cookie, csrf: ownerApi.csrf, body: { passphrase: PASS } })
  if (pass.status !== 200) throw new Error(`backup passphrase failed: ${pass.status} ${pass.raw}`)
  const bs = await api('/api/backups/settings', { method: 'PUT', cookie: ownerApi.cookie, csrf: ownerApi.csrf, body: { destinationDir: dest, retainCount: 10, dailyEnabled: false, hourlyEnabled: false } })
  if (bs.status !== 200) throw new Error(`backup settings failed: ${bs.status} ${bs.raw}`)
  const backup = await api('/api/backups', { method: 'POST', cookie: ownerApi.cookie, csrf: ownerApi.csrf, body: {} })
  if (backup.status !== 200) throw new Error(`manual backup failed: ${backup.status} ${backup.raw}`)

  const pkgSpec = join(work, 'mobile-sync-config.spec.json')
  const pkgOut = join(work, 'mobile-sync-config.phup')
  writeFileSync(
    pkgSpec,
    JSON.stringify({
      packageId: 'poc-2026-12-mobile-sync-config',
      version: '1.0.0',
      kind: 'configuration',
      vendor: 'Pharmacy POC Synthetic Vendor',
      createdAt: '2026-12-22T08:00:00.000Z',
      releaseNotes: 'Synthetic configuration package used to show the last applied update in the mobile sync card.',
      compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 20, targetSchemaVersion: 20 },
      migrations: [],
      catalogue: { products: [], rules: [] },
      configuration: { settings: [{ key: 'rx.retentionMonths', value: 24 }] },
    }),
  )
  execFileSync(process.execPath, ['scripts/build-update-package.mjs', '--spec', pkgSpec, '--key', PRIVATE_KEY, '--out', pkgOut], { cwd: process.cwd(), encoding: 'utf8' })
  const pf = await api('/api/updates/preflight', { method: 'POST', cookie: ownerApi.cookie, csrf: ownerApi.csrf, body: { packagePath: pkgOut } })
  if (pf.status !== 200) throw new Error(`update preflight failed: ${pf.status} ${pf.raw}`)
  const applied = await api('/api/updates/apply', { method: 'POST', cookie: ownerApi.cookie, csrf: ownerApi.csrf, body: { packagePath: pkgOut, preflightToken: pf.body.token, confirmation: 'UPDATE' } })
  if (applied.status !== 200) throw new Error(`update apply failed: ${applied.status} ${applied.raw}`)

  const cashierApi = await apiLogin('cashier', 'Cashier#2026')
  const search = await api('/api/products?q=DEMO-PARA-500&status=active', { cookie: cashierApi.cookie })
  const found = (search.body?.items ?? []).find((item) => item.skuCode === 'DEMO-PARA-500') ?? search.body?.items?.[0]
  if (!found) throw new Error('Could not find a seeded product for the capture sale')
  const detail = await api(`/api/products/${found.id}`, { cookie: cashierApi.cookie })
  const units = detail.body?.units ?? []
  const unit = units.find((u) => u.canSell && u.isDefaultSale) ?? units.find((u) => u.canSell) ?? units[0]
  if (!unit?.code) throw new Error(`No sellable unit found for ${found.id}: ${JSON.stringify(detail.body?.units)}`)
  const quote = await api('/api/sales/quote', { method: 'POST', cookie: cashierApi.cookie, csrf: cashierApi.csrf, body: { items: [{ productId: found.id, unitCode: unit.code, qtyUnits: 1 }] } })
  if (quote.status !== 200) throw new Error(`quote failed: ${quote.status} ${quote.raw}`)
  const total = quote.body.totals.totalPaise
  const sale = await api('/api/sales', {
    method: 'POST',
    cookie: cashierApi.cookie,
    csrf: cashierApi.csrf,
    body: { idempotencyKey: 'capture-mobile-owner-sale', items: [{ productId: found.id, unitCode: unit.code, qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }] },
  })
  if (sale.status !== 200) throw new Error(`sale failed: ${sale.status} ${sale.raw}`)
  log(`prepared: backup verified, update applied, sale ${sale.body?.sale?.invoiceNo ?? ''} total ${total}`)

  // ---- Owner desktop: Settings → Mobile reports.
  const ownerCtx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const owner = await ownerCtx.newPage()
  await owner.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await owner.locator('input[name="username"]').fill('owner')
  await owner.locator('input[name="password"]').fill('Owner#2026')
  await owner.getByRole('button', { name: /Sign in to workspace/ }).click()
  await owner.locator('.app-shell').waitFor()
  await owner.goto(`${base}/settings`, { waitUntil: 'networkidle' })
  await owner.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
  await owner.getByRole('button', { name: /Mobile reports/ }).click()
  await owner.getByTestId('mobile-reports-panel').waitFor()
  await owner.evaluate(() => window.scrollTo(0, 0))
  await shot(owner, {
    id: 'mobile-settings-ready-1366',
    title: 'Settings → Mobile reports (owner) — optional read-only phone view explained: what the phone sees, access rules, local URL, no phones paired yet',
    route: '/settings',
    notes: ' Owner desktop side of SYS-07: what the phone can see (sales/collections/dues/stock/pending acknowledgements/sync), access & security (owner-only report.mobile, 5-minute single-use code, 12-hour read-only token, revocation, deactivation), local URL /m, and the empty paired-phones table. No cloud account or internet required.',
  })

  await owner.getByTestId('mobile-generate-code').click()
  const codeCard = owner.getByTestId('mobile-pairing-code')
  await codeCard.waitFor()
  const code = (await codeCard.locator('.mobile-code-value').innerText()).trim()
  await owner.evaluate(() => window.scrollTo(0, 0))
  await shot(owner, {
    id: 'mobile-settings-pairing-code-1366',
    title: 'Owner generates a pairing code — 8-character single-use code shown for 5 minutes, with the local-network URL to open on the phone',
    route: '/settings',
    notes: ' Clicking “Generate pairing code” creates a short-lived single-use code (stored only as a hash on the shop PC) and shows the phone URL. The code is visible for 5 minutes with a countdown; it works once.',
  })

  // ---- Phone: separate 390×844 context with no desktop session.
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const phone = await phoneCtx.newPage()
  await phone.goto(`${base}/m`, { waitUntil: 'networkidle' })
  await phone.getByTestId('mobile-pair-screen').waitFor()
  await shot(phone, {
    id: 'mobile-phone-pair-390',
    title: 'Phone /m before pairing — read-only owner snapshot requires the single-use pairing code generated on the shop PC (no desktop password typed on the phone)',
    route: '/m',
    viewport: '390x844',
    notes: ' Separate phone-sized browser context with no desktop session at /m. The phone pairs with the code + a device name; an unpaired/unknown visitor sees no snapshot or numbers. No internet or cloud account is used.',
  })
  await phone.getByTestId('mobile-pair-code').fill(code)
  await phone.getByTestId('mobile-pair-label').fill('Owner phone')
  await phone.getByTestId('mobile-pair-submit').click()
  await phone.getByTestId('mobile-snapshot').waitFor()
  await phone.evaluate(() => window.scrollTo(0, 0))
  await shot(phone, {
    id: 'mobile-phone-snapshot-390',
    title: 'Phone snapshot (390×844) — Live snapshot: last successful sync, business date, sales/collections/dues/saleable stock and pending acknowledgements for the store',
    route: '/m',
    viewport: '390x844',
    notes: ' After pairing: read-only snapshot for the owner. Header shows the store + “Live snapshot” + last successful sync time; sales today equals the desktop dashboard for 22 Dec 2026 (synthetic sale), with collections, outstanding dues (customer+supplier), saleable stock and pending acknowledgements. The phone can only GET this snapshot; all writes stay on the shop PC. The layout is 390×844 with no horizontal overflow.',
  })
  await phone.getByTestId('mobile-sync-card').scrollIntoViewIfNeeded()
  await phone.waitForTimeout(250)
  await shot(phone, {
    id: 'mobile-phone-sync-390',
    title: 'Phone sync status — last successful backup (verified), last applied update, app/schema version, data-through time and pending restore/update warnings',
    route: '/m',
    viewport: '390x844',
    notes: ' Scrolled to the sync card: last successful backup (verified, external “One Touch” archive), last applied offline update (poc-2026-12-mobile-sync-config v1.0.0), app 0.1.0 / schema v20, latest local record time, backup readiness/warnings and restore/update pending flags. These reuse the SYS-14 backup status and SYS-15 update status — the same evidence as the desktop.',
  })

  // ---- Desktop shows the paired phone + last successful sync.
  await owner.getByTestId('mobile-reports-panel').getByRole('button', { name: 'Refresh' }).click()
  const deviceRow = owner.getByTestId('mobile-devices').getByRole('row', { name: /Owner phone/ })
  await deviceRow.waitFor()
  await owner.getByTestId('mobile-devices').scrollIntoViewIfNeeded()
  await owner.waitForTimeout(200)
  await shot(owner, {
    id: 'mobile-settings-paired-1366',
    title: 'Settings → Mobile reports after pairing — paired phone listed as Active with its last successful sync; revoke control available; last phone sync shown',
    route: '/settings',
    notes: ' Back on the owner desktop after the phone fetched its snapshot: the paired phone “Owner phone” is Active with a real last-sync time (and token expiry), the panel shows the last phone sync, and the Revoke action is available. The panel also shows the local URL and the remaining limits.',
  })

  // ---- 1024×768 owner desktop layout.
  await owner.setViewportSize({ width: 1024, height: 768 })
  await owner.evaluate(() => window.scrollTo(0, 0))
  await owner.waitForTimeout(200)
  await shot(owner, {
    id: 'mobile-settings-paired-1024',
    title: 'Mobile reports panel at 1024×768 — how-to/security cards, URL, paired phone row and limits without page-level horizontal overflow',
    route: '/settings',
    viewport: '1024x768',
    notes: ' The owner panel at the 1024×768 target viewport: both explanation cards, local URL, paired phone row and limits fit with no horizontal overflow.',
  })
  await owner.setViewportSize({ width: 1366, height: 768 })

  // ---- Disconnect the phone: cached snapshot stays, clearly stale; no fabricated current metrics.
  await phone.route('**/api/mobile/reports/snapshot**', (route) => route.abort('failed'))
  await phone.getByTestId('mobile-refresh').click()
  await phone.getByTestId('mobile-stale-banner').waitFor()
  await phone.evaluate(() => window.scrollTo(0, 0))
  await shot(phone, {
    id: 'mobile-phone-offline-stale-390',
    title: 'Phone offline — saved snapshot marked stale/offline: last successful sync and warning banner, “not live” notice; no invented current numbers',
    route: '/m',
    viewport: '390x844',
    notes: ' The phone could not reach the shop PC on refresh: the last saved snapshot is shown with an explicit amber “Offline — showing the last saved snapshot, which may be stale” banner, the unchanged last-sync timestamp and a “Stale · offline” pill; no new/fabricated “current” metrics are shown. Reconnect + Refresh returns to Live with the same totals and no duplicate business records.',
  })
  await phone.unroute('**/api/mobile/reports/snapshot**')
  await phone.getByTestId('mobile-refresh').click()
  await phone.getByTestId('mobile-status-pill').filter({ hasText: 'Live snapshot' }).waitFor()

  // ---- Phone with no cache + unreachable server: honest unavailable state (no numbers).
  const unavailableCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const unavailable = await unavailableCtx.newPage()
  await unavailable.route('**/api/mobile/reports/snapshot**', (route) => route.abort('failed'))
  await unavailable.goto(`${base}/m`, { waitUntil: 'networkidle' })
  await unavailable.getByTestId('mobile-unavailable').waitFor()
  await shot(unavailable, {
    id: 'mobile-phone-unavailable-390',
    title: 'Phone with no saved snapshot and the shop PC unreachable — honest “No saved snapshot / Unavailable offline” state, no numbers shown',
    route: '/m',
    viewport: '390x844',
    notes: ' A fresh phone browser with no saved snapshot while the snapshot endpoint is unreachable: the page shows “Unavailable offline / No saved snapshot on this phone” with a retry button and explicitly no metrics — no fabricated current numbers. Once reachable, the unpaired phone is taken to the pairing screen.',
  })
  await unavailableCtx.close()

  // ---- Revoke from the desktop; the phone loses access and clears its cached snapshot.
  await deviceRow.getByRole('button', { name: 'Revoke' }).click()
  await deviceRow.getByText('Revoked').waitFor()
  await phone.getByTestId('mobile-refresh').click()
  await phone.getByTestId('mobile-access-ended').waitFor()
  await shot(phone, {
    id: 'mobile-phone-revoked-390',
    title: 'Phone after owner revocation — access ended (MOBILE_ACCESS_REVOKED), cached snapshot cleared, no metrics; “Pair again” available',
    route: '/m',
    viewport: '390x844',
    notes: ' After the owner taps Revoke, the phone’s next refresh is refused with MOBILE_ACCESS_REVOKED and the app clears its saved token + cached snapshot (localStorage empty), showing only “Mobile access is not available — access ended” and a Pair again button. No business data was affected by pairing or revocation.',
  })

  // ---- Non-owner (cashier): no Mobile reports tab; /m refused with no metrics.
  const cashierCtx = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const cashier = await cashierCtx.newPage()
  await cashier.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await cashier.locator('input[name="username"]').fill('cashier')
  await cashier.locator('input[name="password"]').fill('Cashier#2026')
  await cashier.getByRole('button', { name: /Sign in to workspace/ }).click()
  await cashier.locator('.app-shell').waitFor()
  await cashier.goto(`${base}/settings`, { waitUntil: 'networkidle' })
  await cashier.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
  await shot(cashier, {
    id: 'mobile-cashier-settings-1366',
    title: 'Cashier Settings — no Mobile reports tab (owner-only report.mobile permission); pairing/snapshot APIs return 403 for staff',
    route: '/settings',
    notes: ' Signed in as the synthetic cashier: the Settings tab bar has no “Mobile reports” entry. The API enforces the same boundary (403 on pairing, device list and snapshot) — hiding the UI is not the security boundary.',
  })
  await cashier.goto(`${base}/m`, { waitUntil: 'networkidle' })
  await cashier.getByTestId('mobile-access-ended').waitFor()
  await shot(cashier, {
    id: 'mobile-phone-forbidden-390',
    title: 'Non-owner opening /m — “Mobile access is not available” (403, owner-only report.mobile); no snapshot, no cached metrics',
    route: '/m',
    viewport: '1366x768',
    notes: ' A signed-in cashier opening /m is refused: the page shows the access-ended card with the permission error code and no snapshot or sales/stock numbers. The same 403 is returned by GET /api/mobile/reports/snapshot, POST /api/mobile/pairing and GET /api/mobile/devices for all non-owner roles.',
  })
  await cashierCtx.close()
  await phoneCtx.close()
  await ownerCtx.close()
} finally {
  await browser.close()
  rmSync(work, { recursive: true, force: true })
}

writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
