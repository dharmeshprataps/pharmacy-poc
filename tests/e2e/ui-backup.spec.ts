import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'

/**
 * UI — SYS-14 owner-only Backup & restore (Settings) with a real encrypted
 * archive on disk, real verification, and the staged-restore restart path.
 *
 * The journey runs against the seeded synthetic demo on the real local API:
 * set passphrase → configure external folder → create & verify a backup →
 * verify the archive (with an actual Rx attachment) → review reconciliation →
 * explicitly confirm → stage for restart → cancel → data unchanged.
 * The startup apply itself is covered by integration tests; fresh-install
 * restore UI is the Setup screen entry (also exercised by the capture script).
 */

const PASS = 'E2E-Backup-Passphrase-2026'
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function openBackupTab(page: Page): Promise<void> {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Backup & restore/ }).click()
  await expect(page.getByTestId('backup-panel')).toBeVisible()
}

/** Create a real Rx + encrypted attachment so the backup includes a protected artefact. */
async function createPrescriptionWithAttachment(page: Page): Promise<void> {
  const session = (await (await page.request.get('/api/auth/session')).json()) as { csrfToken: string }
  const products = (await (await page.request.get('/api/products?status=active&q=AZITH')).json()) as { items: Array<{ id: string; name: string }> }
  const product = products.items.find((item) => item.name.includes('Azith'))
  expect(product, 'seeded Demo Azith product should be searchable').toBeTruthy()
  const created = await page.request.post('/api/prescriptions', {
    headers: { 'X-CSRF-Token': session.csrfToken },
    data: {
      patient: { name: 'Synthetic Backup Patient', age: 40, gender: 'F', phone: '9000000198', address: '1 Backup Lane' },
      prescriber: { name: 'Dr Backup', regNo: 'REG-E2E-1', address: '2 Backup Clinic Road' },
      rxDate: '2026-12-20',
      reference: 'RX-E2E-BACKUP-001',
      notes: 'Synthetic E2E backup attachment',
      lines: [{ productId: product!.id, authorizedQtyBase: 6, prescribedText: 'Azith — 1 strip' }],
      attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-e2e-backup.png' },
    },
  })
  expect(created.status(), await created.text()).toBe(200)
}

test.describe('SYS-14 owner backup & guided restore UI', () => {
  test('owner sets a passphrase, backs up to a selected folder, verifies and stages a restore, then cancels it without changing data', async ({ page }) => {
    const dest = mkdtempSync(join(tmpdir(), 'pharmacy-e2e-backup-'))
    try {
      await signIn(page, 'owner', 'Owner#2026')
      await createPrescriptionWithAttachment(page)
      await openBackupTab(page)

      // 1. Initial state: no passphrase, no destination, no backup yet.
      await expect(page.getByTestId('backup-status')).toContainText('Backup health')
      await expect(page.getByTestId('backup-status')).toContainText('No verified backup yet')
      await expect(page.getByTestId('backup-status')).toContainText('Passphrase not set')
      await expect(page.getByTestId('backup-warnings')).toContainText('No verified backup has been created yet')
      await expect(page.getByTestId('backup-now')).toBeDisabled()

      // 2. Set a passphrase (both entries; mismatch is rejected client-side).
      const pass = page.locator('input[name="backupPassphrase"]')
      const passConfirm = page.locator('input[name="backupPassphraseConfirm"]')
      await pass.fill(PASS)
      await passConfirm.fill('something-else-entirely')
      await page.getByRole('button', { name: 'Set backup passphrase' }).click()
      await expect(page.getByText('The two passphrase entries do not match.')).toBeVisible()
      await passConfirm.fill(PASS)
      await page.getByRole('button', { name: 'Set backup passphrase' }).click()
      await expect(page.getByText(/Backup passphrase set\./)).toBeVisible()
      await expect(page.getByTestId('backup-status')).toContainText('Passphrase configured')

      // 3. Choose the external destination folder + retention and save.
      const destField = page.locator('input[name="backupDestination"]')
      await destField.fill(dest)
      await page.locator('input[name="backupRetainCount"]').fill('3')
      await page.getByRole('button', { name: 'Save backup settings' }).click()
      await expect(page.getByText('Backup destination and retention saved.')).toBeVisible()
      await expect(page.getByTestId('backup-now')).toBeEnabled()

      // 4. Manual backup: real snapshot + encryption + verification.
      await page.getByTestId('backup-now').click()
      await expect(page.getByText(/Backup verified: backup-pharmacy-manual-.*\.phb/)).toBeVisible()
      await expect(page.locator('.backup-runs-table tbody tr').first()).toContainText('Verified')
      await expect(page.getByTestId('backup-status')).toContainText('Last successful backup')
      const status = (await (await page.request.get('/api/backups/status')).json()) as {
        lastSuccess: { archivePath: string; filename: string; archiveSha256: string; counts: Record<string, number> }
        warnings: Array<{ code: string }>
      }
      expect(status.lastSuccess.filename).toMatch(/^backup-pharmacy-manual-.*\.phb$/)
      expect(status.lastSuccess.archiveSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(status.warnings.map((w) => w.code)).not.toContain('LAST_BACKUP_FAILED')

      // 5. Verify the archive through the guide. Nothing is activated yet.
      await page.locator('input[name="backupRestorePath"]').fill(status.lastSuccess.archivePath)
      await page.locator('input[name="backupRestorePassphrase"]').fill('Wrong-Passphrase-2026')
      await page.getByRole('button', { name: 'Verify backup' }).click()
      await expect(page.getByText(/passphrase is incorrect, or the backup archive is damaged/i).first()).toBeVisible()
      await page.locator('input[name="backupRestorePassphrase"]').fill(PASS)
      await page.getByRole('button', { name: 'Verify backup' }).click()
      const summary = page.getByTestId('restore-summary')
      await expect(summary).toBeVisible()
      await expect(summary).toContainText('Backup verified — nothing has been activated yet')
      await expect(summary).toContainText('Demo Chemist & Wellness')
      await expect(summary).toContainText('1 Rx attachment(s) decrypted & verified')
      await expect(summary).toContainText('SQLite integrity check')
      await expect(summary).toContainText('Every invoice has at least one line')
      await expect(page.getByTestId('restore-space')).toContainText('Disk space precheck passed')
      // The stage button stays disabled until the typed confirmation matches.
      const stage = page.getByRole('button', { name: 'Stage restore and restart' })
      await expect(stage).toBeDisabled()
      await page.locator('input[name="backupRestoreConfirm"]').fill('RESTORE')
      await expect(stage).toBeEnabled()

      // 6. Stage the restore: safety backup + restart guidance. Data is unchanged.
      await stage.click()
      const restart = page.getByTestId('restore-restart-required')
      await expect(restart).toBeVisible()
      await expect(restart).toContainText('Restore staged — restart the app to finish')
      await expect(restart).toContainText('Pre-restore safety backup')
      await expect(restart).toContainText('safety-backups')
      const pending = page.getByTestId('backup-pending-restore')
      await expect(pending).toBeVisible()
      await expect(pending).toContainText('A restore is staged and waiting for a restart')
      const afterStage = (await (await page.request.get('/api/backups/status')).json()) as { pendingRestore: { restoreId: string; store: { name: string }; safetyBackupPath: string } | null; lastSuccess: { id: string } }
      expect(afterStage.pendingRestore?.store.name).toBe('Demo Chemist & Wellness')
      expect(afterStage.pendingRestore?.safetyBackupPath).toContain('safety-backups')
      // Before the restart the live app still serves the existing data, and
      // the staged restore has not replaced anything yet.
      const storeBefore = (await (await page.request.get('/api/store')).json()) as { store: { name: string } }
      expect(storeBefore.store.name).toContain('Demo Chemist')
      const lotsBefore = (await (await page.request.get('/api/inventory/lots?limit=5')).json()) as { items: unknown[] }
      expect(lotsBefore.items.length).toBeGreaterThan(0)

      // 7. Cancel the staged restore: current data stays and no restart is needed.
      await page.getByRole('button', { name: 'Cancel staged restore' }).click()
      await expect(page.getByText(/Staged restore cancelled/)).toBeVisible()
      await expect(page.getByTestId('backup-pending-restore')).toHaveCount(0)
      const afterCancel = (await (await page.request.get('/api/backups/status')).json()) as { pendingRestore: unknown; lastSuccess: { id: string } }
      expect(afterCancel.pendingRestore).toBeNull()
      expect(afterCancel.lastSuccess.id).toBe(afterStage.lastSuccess.id)

      // 8. The layout still fits at the 1024px target viewport with the panel open.
      await page.setViewportSize({ width: 1024, height: 768 })
      await page.waitForTimeout(150)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
      expect(overflow).toBe(true)
      await expect(page.getByTestId('backup-status')).toBeVisible()
    } finally {
      rmSync(dest, { recursive: true, force: true })
    }
  })

  test('non-owner staff do not see the Backup & restore tab and are refused by the API', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/settings')
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /Backup & restore/ })).toHaveCount(0)
    await expect(page.getByText('Owner only').first()).toBeVisible()

    const status = await page.request.get('/api/backups/status')
    expect(status.status()).toBe(403)
    const backup = await page.request.post('/api/backups', { data: {} })
    expect(backup.status()).toBe(403)
    const preflight = await page.request.post('/api/restore/preflight', { data: { archivePath: '/tmp/whatever.phb', passphrase: PASS } })
    expect(preflight.status()).toBe(403)
  })
})
