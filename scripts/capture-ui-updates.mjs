#!/usr/bin/env node
// Capture real screenshots for task-90 (SYS-15 signed offline updates).
//
// Usage:
//   node scripts/capture-ui-updates.mjs --base-url http://127.0.0.1:4341 \
//     --out docs/agent-ops/screens/pr-<N> [--dest "/Volumes/One Touch/PharmacyUpdateEvidence"]
//
// Needs a freshly seeded demo workspace (PHARMACY_SEED_DEMO=1) with no update
// applied yet (schema v10). Packages are built and signed with the synthetic POC
// vendor key (tests/fixtures/updates/synthetic-vendor-private-key.pem) via
// scripts/build-update-package.mjs; the app trusts the matching public anchor.
import { chromium } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4341').replace(/\/$/, '')
const outDir = arg('out', process.env.UI_SCREENSHOT_OUT ?? 'docs/agent-ops/screens/pr-0')
const dest = arg('dest', process.env.UPDATE_BACKUP_DEST ?? '/Volumes/One Touch/PharmacyUpdateEvidence')
const evidence = `node scripts/capture-ui-updates.mjs --base-url ${base} --out ${outDir} --dest "${dest}"`
const PASS = 'Capture-Update-Backup-Passphrase-2026'
const PRIVATE_KEY = join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem')

mkdirSync(outDir, { recursive: true })
mkdirSync(dest, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'pharmacy-capture-updates-'))
const screens = []
const log = (message) => console.log(message)

async function shot(page, { id, title, route, notes, viewport = '1366x768' }) {
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${id}.png`)
}

async function scrollToTestId(page, testId, offset = 84) {
  await page.evaluate(
    ({ id, off }) => {
      const el = document.querySelector(`[data-testid="${id}"]`)
      if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - off)
    },
    { id: testId, off: offset },
  )
  await page.waitForTimeout(250)
}

function buildPackage(name, payload) {
  const spec = join(work, `${name}.spec.json`)
  const out = join(work, `${name}.phup`)
  writeFileSync(spec, JSON.stringify(payload, null, 2))
  execFileSync(process.execPath, ['scripts/build-update-package.mjs', '--spec', spec, '--key', PRIVATE_KEY, '--out', out], { cwd: process.cwd(), encoding: 'utf8' })
  return out
}

function tamperPackage(source, target, mutate) {
  const envelope = JSON.parse(readFileSync(source, 'utf8'))
  mutate(envelope.payload)
  const out = join(work, target)
  writeFileSync(out, JSON.stringify(envelope))
  return out
}

function basePayload(overrides = {}) {
  return {
    packageId: 'poc-2026-12-catalogue',
    version: '1.3.0',
    kind: 'combined',
    vendor: 'Pharmacy POC Synthetic Vendor',
    createdAt: '2026-12-22T08:00:00.000Z',
    releaseNotes:
      'Synthetic offline update: adds Demo Update Vitamin D to the catalogue, schedules a future 5% GST classification for Demo Para 500 effective 1 Jan 2027, sets Rx attachment retention to 24 months and below-cost blocking, and adds a v11 catalogue-notes table.',
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 11 },
    migrations: [
      {
        version: 11,
        name: 'update_catalogue_notes',
        sql: "CREATE TABLE catalogue_update_notes (id TEXT PRIMARY KEY, note TEXT NOT NULL, created_at TEXT NOT NULL);\nINSERT INTO catalogue_update_notes(id, note, created_at) VALUES ('un-1', 'Synthetic vendor catalogue update note', '2026-12-22T08:00:00.000Z');",
      },
    ],
    catalogue: {
      products: [
        {
          skuCode: 'UPD-VITD-500',
          name: 'Demo Update Vitamin D',
          brand: 'Demo Labs (synthetic)',
          genericName: 'Synthetic vitamin D',
          strength: '500 IU',
          dosageForm: 'Tablet',
          packSizeBase: 10,
          packLabel: 'Strip of 10 tablets',
          baseUnitLabel: 'tablet',
          category: 'Update demo',
          defaultRack: 'U-01',
          splittable: true,
          rule: { hsn: '30045090', gstRateBp: 1200, taxInclusive: true, schedule: 'otc', prescriptionRequired: false, classificationVerified: true, source: 'vendor update', effectiveFrom: '2026-12-22' },
        },
      ],
      rules: [
        {
          skuCode: 'DEMO-PARA-500',
          rule: { hsn: '30049099', gstRateBp: 500, taxInclusive: true, schedule: 'otc', prescriptionRequired: false, classificationVerified: true, source: 'vendor update', effectiveFrom: '2027-01-01' },
        },
      ],
    },
    configuration: {
      settings: [
        { key: 'rx.retentionMonths', value: 24 },
        { key: 'sales.blockBelowCost', value: true },
      ],
    },
    ...overrides,
  }
}

const syntheticNote =
  'Synthetic demo seed + synthetic vendor signing key only; local SQLite + real local API; no network download. Packets were built and Ed25519-signed with the synthetic POC vendor key (tests/fixtures/updates/synthetic-vendor-private-key.pem) whose public key is the compiled-in POC trust anchor. Pre-update backup destination: the attached external “One Touch” volume (/Volumes/One Touch/PharmacyUpdateEvidence). No real patient/product data; schema v10 → v11 is a synthetic vendor migration.'

const browser = await chromium.launch()
try {
  const status = await (await fetch(`${base}/api/setup/status`)).json()
  if (status.needsSetup) throw new Error('The capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh data dir.')
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
  await page.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
  await page.goto(`${base}/settings`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
  await page.getByRole('button', { name: /Offline updates/ }).click()
  await page.getByTestId('update-panel').waitFor()

  // 1. No backup configured yet: update health shows the blocking requirement.
  await page.getByTestId('update-blockers').waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, {
    id: 'updates-empty-1366',
    title: 'Settings → Offline updates — owner view before backup is configured: pre-update backup blocker, trust anchor, no update applied',
    route: '/settings',
    notes:
      syntheticNote +
      ' First view of the new SYS-15 panel: app 0.1.0 / database schema v10, the trusted Ed25519 signing key (poc-vendor-2026 fingerprint), no update applied yet, and the mandatory pre-update-backup blocker (no backup passphrase/destination). “Open Backup & restore” leads to the SYS-14 settings; nothing can be applied until backups are configured.',
  })

  // Configure a real backup passphrase + external destination through the SYS-14 API, then refresh.
  const session = await (await page.request.get(`${base}/api/auth/session`)).json()
  const headers = { 'X-CSRF-Token': session.csrfToken }
  const pass = await page.request.post(`${base}/api/backups/passphrase`, { headers, data: { passphrase: PASS } })
  if (pass.status() !== 200) throw new Error(`passphrase setup failed: ${pass.status()} ${await pass.text()}`)
  const bsettings = await page.request.put(`${base}/api/backups/settings`, { headers, data: { destinationDir: dest, retainCount: 10, dailyEnabled: false, hourlyEnabled: false } })
  if (bsettings.status() !== 200) throw new Error(`backup settings failed: ${bsettings.status()} ${await bsettings.text()}`)
  await page.getByTestId('update-status').getByRole('button', { name: /Refresh/ }).click()
  await page.getByTestId('update-status').getByText('Ready for a signed offline update').waitFor()
  await shot(page, {
    id: 'updates-ready-1366',
    title: 'Offline updates — ready state: pre-update backup configured, trusted vendor anchor shown, no update applied yet',
    route: '/settings',
    notes:
      syntheticNote +
      ' After setting the backup passphrase and external destination in Settings → Backup & restore, the blocker clears: “Backup ready” shows the encrypted pre-update backups will go to the external “One Touch” volume; app 0.1.0 / schema v10; no update applied.',
  })

  // 2. Tampered package → rejected with SIGNATURE_INVALID, recorded in history; live data unchanged.
  const configPkg = buildPackage('capture-config', basePayload({
    packageId: 'capture-config', version: '1.2.1', kind: 'configuration',
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 10, targetSchemaVersion: 10 },
    migrations: [], catalogue: { products: [], rules: [] },
    configuration: { settings: [{ key: 'rx.retentionMonths', value: 27 }] },
  }))
  const tampered = tamperPackage(configPkg, 'tampered-update.phup', (payload) => { payload.configuration.settings[0].value = 7 })
  await page.locator('input[name="updatePackagePath"]').fill(tampered)
  await page.getByTestId('update-validate').click()
  await page.getByText(/SIGNATURE_INVALID/).first().waitFor()
  await page.getByTestId('update-history').getByText('Rejected').first().waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, {
    id: 'updates-rejected-1366',
    title: 'Tampered package rejected — SIGNATURE_INVALID, nothing validated or applied; rejected attempt recorded in history',
    route: '/settings',
    notes:
      syntheticNote +
      ' A valid configuration package was modified after signing (rx.retentionMonths 27 → 7). Validation rejects it with SIGNATURE_INVALID before any dry-run or backup; no summary is shown, the schema/config are unchanged, and the rejected attempt is recorded in update history (package identity untrusted-package / unknown). This is the “reject corrupt or untrusted packages, continue prior installation” path.',
  })

  // 3. Valid combined package: validate on a snapshot (migration + catalogue + config), review, confirm, apply.
  const richPkg = buildPackage('poc-2026-12-catalogue', basePayload())
  await page.locator('input[name="updatePackagePath"]').fill(richPkg)
  await page.getByTestId('update-validate').click()
  const summary = page.getByTestId('update-preflight-summary')
  await summary.waitFor()
  await scrollToTestId(page, 'update-preflight-summary', 84)
  await shot(page, {
    id: 'updates-preflight-summary-1366',
    title: 'Signed package validated — signature, compatibility, declared changes and snapshot dry-run checks shown before any change',
    route: '/settings',
    notes:
      syntheticNote +
      ' A combined 1.3.0 package (Ed25519 signature verified against poc-vendor-2026) passed compatibility (app 0.1.0 ≥ 0.1.0; schema v10 → v11) and a full dry-run on a VACUUM INTO snapshot copy: migration v11 update_catalogue_notes, new product UPD-VITD-500, a future-dated 5% GST rule for DEMO-PARA-500 from 1 Jan 2027, and two allow-listed operational settings. Checks show SQLite integrity, foreign keys, non-negative stock, invoice totals, Rx attachment links, historic records unchanged and only declared changes applied. No live data was changed by validation.',
  })

  await page.locator('input[name="updateConfirmation"]').fill('UPDATE')
  await page.getByTestId('update-apply').scrollIntoViewIfNeeded()
  await page.waitForTimeout(150)
  await shot(page, {
    id: 'updates-confirm-1366',
    title: 'Explicit owner confirmation — typing UPDATE enables Apply; warning explains pre-update backup, one transaction and rollback',
    route: '/settings',
    notes:
      syntheticNote +
      ' After reviewing the summary, the owner types UPDATE to enable “Apply update”. The confirmation explains that a pre-update encrypted backup is written first, all changes are applied in one transaction and verified, any failure/interruption rolls back, and historic sales/stock/ledger/attachments are not rewritten. The button stays disabled until the typed confirmation matches.',
  })

  await page.getByTestId('update-apply').click()
  const applied = page.getByTestId('update-applied')
  await applied.waitFor()
  await scrollToTestId(page, 'update-applied', 84)
  await shot(page, {
    id: 'updates-applied-1366',
    title: 'Update applied — schema v10 → v11, pre-update encrypted backup path, verification checks and rollback guidance',
    route: '/settings',
    notes:
      syntheticNote +
      ' The update applied successfully: schema v10 → v11, migration + new product + future rule + settings committed in one transaction; pre-update encrypted backup written to the external “One Touch” volume; post-commit reconciliation checks (historic records, expected changes) shown; rollback guidance points to restoring the pre-update backup via Settings → Backup & restore. The old installation stays usable offline throughout; no restart is required for data-only/schema-compatible packages.',
  })

  await scrollToTestId(page, 'update-history', 120)
  await shot(page, {
    id: 'updates-history-1366',
    title: 'Update history — applied combined update with backup path, plus rejected tampered attempt and the validated preflight job',
    route: '/settings',
    notes:
      syntheticNote +
      ' The update history table lists every attempt with time, package id/version/kind, schema transition, status pill and evidence: the applied combined 1.3.0 update with the external pre-update backup path, the rejected tampered package (SIGNATURE_INVALID), and the validated (not applied) preflight job. The allow-list of configuration keys an update may change is shown below.',
  })

  // 4. 1024×768 layout.
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(200)
  await shot(page, {
    id: 'updates-applied-1024',
    title: 'Offline updates at 1024×768 after apply — status, trust anchor, last applied update and rollback guidance, no horizontal overflow',
    route: '/settings',
    viewport: '1024x768',
    notes: syntheticNote + ' The owner update panel at the 1024×768 target viewport: schema now v11, backup ready, last applied update with backup path, rollback guidance, and the validation form. No page-level horizontal overflow.',
  })
  await context.close()

  // 5. Non-owner: no Offline updates tab; store-profile card says Owner only.
  const cashierContext = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const cashierPage = await cashierContext.newPage()
  await cashierPage.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await cashierPage.locator('input[name="username"]').fill('cashier')
  await cashierPage.locator('input[name="password"]').fill('Cashier#2026')
  await cashierPage.getByRole('button', { name: /Sign in to workspace/ }).click()
  await cashierPage.locator('.app-shell').waitFor()
  await cashierPage.goto(`${base}/settings`, { waitUntil: 'networkidle' })
  await cashierPage.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
  const ownerCard = cashierPage.locator('.mini-coming-card').filter({ hasText: 'Signed offline updates' })
  await ownerCard.scrollIntoViewIfNeeded()
  await shot(cashierPage, {
    id: 'updates-cashier-owner-only-1366',
    title: 'Cashier view — no Offline updates tab; the signed-offline-updates card is marked Owner only',
    route: '/settings',
    notes: syntheticNote + ' Signed in as the synthetic cashier: the Offline updates tab is absent from the Settings tabs, the store-profile card reads “Owner only”, and the update API returns 403 (verified in tests/e2e/ui-updates.spec.ts and integration tests).',
  })
  await cashierContext.close()
} finally {
  await browser.close()
  rmSync(work, { recursive: true, force: true })
}

writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
