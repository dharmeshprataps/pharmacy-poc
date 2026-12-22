#!/usr/bin/env node
// Capture real screenshots for task-70 (SYS-14 encrypted backup + guided restore).
//
// Usage:
//   node scripts/capture-ui-backup.mjs --base-url http://127.0.0.1:4310 \
//     --fresh-base-url http://127.0.0.1:4311 --out docs/agent-ops/screens/pr-<N> \
//     [--dest "/Volumes/One Touch/PharmacyBackupEvidence"]
//
// Two servers are needed, both from the same build:
//   --base-url        seeded demo workspace (PHARMACY_SEED_DEMO=1, fresh data dir)
//   --fresh-base-url  empty workspace (no seed; Setup screen with restore entry)
//
// The script logs in through the real UI, creates a synthetic Rx attachment,
// configures the backup destination, first triggers a failed backup (blocked
// path) and then a verified backup on the external destination, walks the
// restore verification/confirmation/restart flow, and captures the first-run
// Setup → restore flow against the fresh server. All data is synthetic.
import { chromium } from 'playwright'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4310').replace(/\/$/, '')
const freshBase = (arg('fresh-base-url', process.env.FRESH_BASE_URL) ?? 'http://127.0.0.1:4311').replace(/\/$/, '')
const outDir = arg('out', process.env.UI_SCREENSHOT_OUT ?? 'docs/agent-ops/screens/pr-0')
const dest = arg('dest', process.env.BACKUP_DEST ?? '/Volumes/One Touch/PharmacyBackupEvidence')
const evidence = `node scripts/capture-ui-backup.mjs --base-url ${base} --fresh-base-url ${freshBase} --out ${outDir} --dest "${dest}"`

const PASS = 'Capture-Backup-Passphrase-2026'
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

mkdirSync(outDir, { recursive: true })
mkdirSync(dest, { recursive: true })

const screens = []
const log = (message) => console.log(message)

async function shot(page, { id, title, route, notes, viewport = '1366x768' }) {
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${id}.png`)
}

async function loginOwner(page, targetBase) {
  await page.goto(`${targetBase}/login`, { waitUntil: 'networkidle' })
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
}

async function openBackupTab(page, targetBase) {
  await page.goto(`${targetBase}/settings`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
  await page.getByRole('button', { name: /Backup & restore/ }).click()
  await page.getByTestId('backup-panel').waitFor()
  await page.waitForTimeout(250)
}

async function createRxAttachment(page, targetBase) {
  const session = await (await page.request.get(`${targetBase}/api/auth/session`)).json()
  const products = await (await page.request.get(`${targetBase}/api/products?status=active&q=AZITH`)).json()
  const product = products.items.find((item) => item.name.includes('Azith'))
  if (!product) throw new Error('Seeded Demo Azith product was not found; is the capture server seeded?')
  const created = await page.request.post(`${targetBase}/api/prescriptions`, {
    headers: { 'X-CSRF-Token': session.csrfToken },
    data: {
      patient: { name: 'Synthetic Backup Patient', age: 40, gender: 'F', phone: '9000000198', address: '1 Backup Lane' },
      prescriber: { name: 'Dr Backup', regNo: 'REG-CAP-1', address: '2 Backup Clinic Road' },
      rxDate: '2026-12-20',
      reference: 'RX-CAPTURE-BACKUP-001',
      notes: 'Synthetic capture fixture — Rx attachment for backup evidence',
      lines: [{ productId: product.id, authorizedQtyBase: 6, prescribedText: 'Azith — 1 strip' }],
      attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-backup-capture.png' },
    },
  })
  if (created.status() !== 200) throw new Error(`Rx attachment fixture failed: ${created.status()} ${await created.text()}`)
}

const syntheticNote =
  'Synthetic demo seed + synthetic Rx fixture only; local SQLite + real local API; no remote assets. Backup destination: the real external volume at /Volumes/One Touch/PharmacyBackupEvidence (separate device from the data directory). Passphrase is synthetic and only typed into the form for this capture; it is never stored by the app.'

const browser = await chromium.launch()
const blockerDir = mkdtempSync(join(tmpdir(), 'pharmacy-capture-blocker-'))
writeFileSync(join(blockerDir, 'not-a-folder'), 'a regular file blocks the backup destination path')
const badDest = join(blockerDir, 'not-a-folder', 'PharmacyBackups')

try {
  // ----- Seeded workspace: owner backup + restore flow ----------------------
  const seededStatus = await (await fetch(`${base}/api/setup/status`)).json()
  if (seededStatus.needsSetup) throw new Error('The seeded capture server needs a seeded workspace (PHARMACY_SEED_DEMO=1).')
  const freshStatus = await (await fetch(`${freshBase}/api/setup/status`)).json()
  if (!freshStatus.needsSetup) throw new Error('The fresh capture server is not an empty installation; start it with a clean data dir and no seed.')

  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
  await loginOwner(page, base)
  await createRxAttachment(page, base)
  await openBackupTab(page, base)

  await page.getByTestId('backup-warnings').waitFor()
  await shot(page, {
    id: 'backup-empty-1366',
    title: 'Settings → Backup & restore — initial owner state: no passphrase, no destination and no verified backup',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' First owner view of the new SYS-14 panel: health cards show “No verified backup yet” / “Passphrase not set” / schedule off, the warning list explains that no verified backup exists yet and what to do, and “Back up now” is disabled until a passphrase and destination are set. The back up / passphrase / schedule / restore sections follow below.',
  })

  // Set the passphrase through the UI.
  await page.locator('input[name="backupPassphrase"]').fill(PASS)
  await page.locator('input[name="backupPassphraseConfirm"]').fill(PASS)
  await page.getByRole('button', { name: 'Set backup passphrase' }).click()
  await page.getByText(/Backup passphrase set\./).waitFor()

  // Configure destination, retention, daily schedule at 23:59 (never due during the capture).
  await page.locator('input[name="backupDestination"]').fill(dest)
  await page.locator('input[name="backupRetainCount"]').fill('5')
  await page.locator('input[name="backupDailyEnabled"]').check()
  await page.locator('input[name="backupDailyTime"]').fill('23:59')
  await page.getByRole('button', { name: 'Save backup settings' }).click()
  await page.getByText('Backup schedule saved.').waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, {
    id: 'backup-configured-1366',
    title: 'Backup passphrase configured and external destination + daily 23:59 schedule saved (owner only)',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' After setting the passphrase, the derived-key state shows “Passphrase configured” and notes that a scrypt-derived key is kept locally for unattended backups while the passphrase itself is never stored. Destination is the external “One Touch” volume (different device from the data directory), keep 5 dated backups, daily at 23:59. The schedule card shows the next daily run; no backup has been taken yet.',
  })

  // 3. Failed destination: blocked path → actionable warning.
  await page.locator('input[name="backupDestination"]').fill(badDest)
  await page.getByRole('button', { name: 'Save backup settings' }).click()
  await page.getByText('Backup schedule saved.').waitFor()
  await page.getByTestId('backup-now').click()
  await page.getByText(/Backup action failed/).waitFor()
  await page.getByTestId('backup-warnings').getByText(/The last backup attempt failed/).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, {
    id: 'backup-failed-warning-1366',
    title: 'Failed backup to an unavailable destination — recorded failure, LAST_BACKUP_FAILED warning and actionable hint',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' The destination was pointed at a path blocked by a regular file (simulating an unavailable/read-only backup drive). “Back up now” fails safely with DESTINATION_UNAVAILABLE, no archive is written, the failed run is recorded, and the health area shows the error plus the warning “The last backup attempt failed …” with the recovery action (connect the drive or choose a writable folder). This is the UI display of last failure required by SYS-14. No data was lost or changed.',
  })

  // 4. Fix the destination and create the real encrypted backup.
  await page.locator('input[name="backupDestination"]').fill(dest)
  await page.getByRole('button', { name: 'Save backup settings' }).click()
  await page.getByText('Backup schedule saved.').waitFor()
  await page.getByTestId('backup-now').click()
  await page.getByText(/Backup verified: backup-pharmacy-manual-/).waitFor()
  await page.getByTestId('backup-status').getByText('Last successful backup').waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, {
    id: 'backup-success-1366',
    title: 'Verified encrypted backup succeeded — last success shown, health good, last failure still visible for audit',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' A manual backup was created to the external volume: SQLite VACUUM INTO snapshot + attachment key + encrypted Rx attachment + config, AES-256-GCM encrypted, written and verified by decrypting it again. Health now shows the last successful backup (manual, verified, dated filename), the passphrase is configured, the daily 23:59 schedule is active, and the earlier failed attempt remains visible as “Last failure” while the active warning list is clear. The archive path is under the external “One Touch” volume; the destination is on a different device from the data directory.',
  })

  // 5. Backup history table.
  const runsHeading = page.getByRole('heading', { name: 'Back up now' })
  await runsHeading.scrollIntoViewIfNeeded()
  await shot(page, {
    id: 'backup-runs-1366',
    title: 'Backup history — verified manual archive on the external drive plus the earlier failed run',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' The “Back up now” and run-history section: the verified run shows size, status pill and the full external archive path; the earlier refused destination is listed as Failed with its error code/message. Retention (keep 5) applies only to dated backup archives; unrelated files are never deleted.',
  })

  // 6. Restore: verify the archive.
  const statusAfterBackup = await (await page.request.get(`${base}/api/backups/status`)).json()
  const archivePath = statusAfterBackup.lastSuccess.archivePath
  const restorePath = page.locator('input[name="backupRestorePath"]')
  await restorePath.scrollIntoViewIfNeeded()
  await restorePath.fill(archivePath)
  await page.locator('input[name="backupRestorePassphrase"]').fill(PASS)
  await page.getByRole('button', { name: 'Verify backup' }).click()
  const summary = page.getByTestId('restore-summary')
  await summary.waitFor()
  await summary.scrollIntoViewIfNeeded()
  await shot(page, {
    id: 'backup-restore-summary-1366',
    title: 'Guided restore — archive verified and decrypted, reconciliation summary shown before anything is activated',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' After “Verify backup”, the archive is decrypted and checked: manifest counts/aggregates match the snapshot, SQLite integrity and foreign keys pass, stock is non-negative, invoice totals reconcile, the active owner exists and the 1 Rx attachment is decrypted & checksummed. The summary shows store, lots, posted invoices, invoice total, customer/supplier ledger balances, users and protected attachments, the disk-space precheck and the table-count delta against the current database. Nothing has been activated yet; this screen was taken after the archive was verified.',
  })

  await page.locator('input[name="backupRestoreConfirm"]').fill('RESTORE')
  await page.getByRole('button', { name: 'Stage restore and restart' }).scrollIntoViewIfNeeded()
  await page.waitForTimeout(150)
  await shot(page, {
    id: 'backup-restore-confirm-1366',
    title: 'Guided restore — explicit RESTORE confirmation enables staging; warning explains replacement and automatic rollback',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' The confirmation section: typing RESTORE enables “Stage restore and restart”. The warning explains that the current database, settings, users and Rx attachments will be replaced, that a pre-restore safety backup is created automatically, and that a failed startup restore rolls back to the previous data. The button stays disabled until the typed confirmation matches.',
  })

  await page.getByRole('button', { name: 'Stage restore and restart' }).click()
  const restart = page.getByTestId('restore-restart-required')
  await restart.waitFor()
  await page.getByTestId('backup-pending-restore').waitFor()
  await restart.scrollIntoViewIfNeeded()
  await shot(page, {
    id: 'backup-restart-required-1366',
    title: 'Restore staged (not yet applied) — restart guidance, restore ID and pre-restore safety backup path',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' Activation re-verified the archive, created an encrypted pre-restore safety backup on the data volume, staged the restored database + attachment key + files under the data directory and wrote restore-pending.json; the live database is untouched until the app restarts. The screen shows the staged restore ID, pre-restore safety backup path and restart guidance. The pending-restore banner above also shows the staged state and offers “Cancel staged restore”.',
  })

  // 7. Cancel before restart.
  await page.getByRole('button', { name: 'Cancel staged restore' }).click()
  await page.getByText(/Staged restore cancelled/).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.getByTestId('backup-pending-restore').waitFor({ state: 'detached' })
  await shot(page, {
    id: 'backup-restore-cancelled-1366',
    title: 'Staged restore cancelled before restart — current data unchanged, pending banner removed',
    route: '/settings (Backup & restore tab)',
    notes:
      syntheticNote +
      ' Owner cancelled the staged restore before restarting: restore-pending.json and the staging folder were removed, the pending banner disappeared and the success notice confirms the current data is unchanged. No restart is needed; the previous backup and the safety backup remain on disk.',
  })

  // 8. 1024px layout.
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(200)
  await shot(page, {
    id: 'backup-success-1024',
    title: 'Backup & restore at the 1024×768 target viewport — no horizontal overflow',
    route: '/settings (Backup & restore tab)',
    viewport: '1024x768',
    notes: syntheticNote + ' The same owner panel at 1024×768; status cards stack to one column via the responsive rule and the page has no horizontal overflow.',
  })
  await context.close()

  // 9. Non-owner staff: no backup tab; store profile card says owner only.
  const cashierContext = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const cashierPage = await cashierContext.newPage()
  await cashierPage.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await cashierPage.locator('input[name="username"]').fill('cashier')
  await cashierPage.locator('input[name="password"]').fill('Cashier#2026')
  await cashierPage.getByRole('button', { name: /Sign in to workspace/ }).click()
  await cashierPage.locator('.app-shell').waitFor()
  await cashierPage.goto(`${base}/settings`, { waitUntil: 'networkidle' })
  await cashierPage.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
  const ownerOnlyCard = cashierPage.locator('.mini-coming-card').filter({ hasText: 'Encrypted backup & restore' })
  await ownerOnlyCard.scrollIntoViewIfNeeded()
  await shot(cashierPage, {
    id: 'backup-owner-only-cashier-1366',
    title: 'Cashier view — no Backup & restore tab; the backup card is marked Owner only',
    route: '/settings',
    notes: syntheticNote + ' Signed in as the synthetic cashier: the Backup & restore tab is absent from the Settings tabs, the store-profile card reads “Owner only”, and the API returns 403 for backup/restore endpoints (verified in tests/e2e/ui-backup.spec.ts and integration tests).',
  })
  await cashierContext.close()

  // ----- Fresh installation: Setup → restore from encrypted backup ----------
  const freshContext = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const freshPage = await freshContext.newPage()
  freshPage.on('pageerror', (error) => console.error('PAGEERROR fresh', error.message))
  await freshPage.goto(`${freshBase}/`, { waitUntil: 'networkidle' })
  await freshPage.getByRole('heading', { name: /Let’s get your workspace ready/ }).waitFor()
  await freshPage.getByTestId('setup-restore-entry').scrollIntoViewIfNeeded()
  await shot(freshPage, {
    id: 'setup-restore-entry-1366',
    title: 'Fresh installation Setup — “Restore from a backup instead” entry for a clean PC',
    route: '/ (first-run Setup)',
    notes: syntheticNote + ' An empty installation (no store, no users) showing the new Setup entry for guided restore from an encrypted backup. Store creation remains available; the restore path is an explicit alternative.',
  })

  await freshPage.getByRole('button', { name: 'Restore from a backup instead' }).click()
  await freshPage.getByTestId('fresh-restore-panel').waitFor()
  await freshPage.waitForTimeout(200)
  await shot(freshPage, {
    id: 'setup-fresh-restore-1366',
    title: 'Fresh installation — guided restore form: archive path + backup passphrase, nothing activated yet',
    route: '/ (first-run Setup → restore)',
    notes: syntheticNote + ' The first-run restore form explains that this is a fresh-installation-only path, that the accounts from the backup become the sign-in accounts, and that the passphrase is required and never stored. Archive path and passphrase are the only inputs.',
  })

  // Wrong passphrase first: rejected, nothing activated.
  await freshPage.locator('input[name="backupRestorePath"]').fill(archivePath)
  await freshPage.locator('input[name="backupRestorePassphrase"]').fill('Wrong-Capture-Passphrase-2026')
  await freshPage.getByRole('button', { name: 'Verify backup' }).click()
  await freshPage.getByText(/passphrase is incorrect, or the backup archive is damaged/i).first().waitFor()
  await shot(freshPage, {
    id: 'setup-fresh-restore-invalid-1366',
    title: 'Fresh installation — wrong passphrase is rejected; archive is not activated',
    route: '/ (first-run Setup → restore)',
    notes: syntheticNote + ' A wrong passphrase on the fresh-installation restore form is rejected with a clear “passphrase is incorrect, or the backup archive is damaged” message; no summary, token or staging is created and the empty installation remains untouched.',
  })

  // Correct passphrase: verify + summary.
  await freshPage.locator('input[name="backupRestorePassphrase"]').fill(PASS)
  await freshPage.getByRole('button', { name: 'Verify backup' }).click()
  const freshSummary = freshPage.getByTestId('restore-summary')
  await freshSummary.waitFor()
  await freshSummary.scrollIntoViewIfNeeded()
  await shot(freshPage, {
    id: 'setup-fresh-restore-summary-1366',
    title: 'Fresh installation — verified archive summary before activation (fresh-installation mode, no existing data)',
    route: '/ (first-run Setup → restore)',
    notes: syntheticNote + ' The fresh-installation preflight decrypts and reconciles the archive: the same store, lots, invoices, ledger balances, users and Rx attachment are shown, with no “replace current data” delta because this installation is empty. Disk-space precheck passed; the reconciliation checks all pass. Nothing is activated until the explicit confirmation.',
  })

  await freshPage.locator('input[name="backupRestoreConfirm"]').fill('RESTORE')
  await freshPage.getByRole('button', { name: 'Stage restore and restart' }).click()
  const freshRestart = freshPage.getByTestId('restore-restart-required')
  await freshRestart.waitFor()
  await freshRestart.scrollIntoViewIfNeeded()
  await shot(freshPage, {
    id: 'setup-fresh-restore-restart-1366',
    title: 'Fresh installation — restore staged from verified archive; restart applies the backup before the database opens',
    route: '/ (first-run Setup → restore)',
    notes: syntheticNote + ' The fresh-installation restore was verified again, staged and marked pending. The screen tells the owner that the current (empty) installation has not been replaced yet, to close the window and start the app again, and that the accounts from the backup become the sign-in accounts. On the next start the staged database is swapped in atomically and reconciled against the manifest (covered by integration tests).',
  })
  await freshContext.close()
} finally {
  await browser.close()
  rmSync(blockerDir, { recursive: true, force: true })
}

writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
