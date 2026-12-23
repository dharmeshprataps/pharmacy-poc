import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { buildSignedUpdatePackage, type UpdatePackagePayload } from '../../src/server/services/update-package'
import { MIGRATIONS } from '../../src/server/migrations'

/**
 * UI — SYS-15 owner-only Offline updates (Settings → Offline updates).
 *
 * Real signed `.phup` packages are built with the synthetic vendor key that the
 * compiled-in POC trust anchor trusts, then validated/applied through the real
 * UI and API: reject a tampered package, validate a config-only package
 * (signature + compatibility + dry-run on a snapshot), confirm with UPDATE,
 * apply (pre-update backup + one transaction), verify the setting changed and
 * the applied/rejected history; non-owner staff see no tab and get 403.
 */

const PASS = 'E2E-Update-Backup-Passphrase-2026'
const PRIVATE_KEY = readFileSync(join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem'), 'utf8')
// Current schema is derived from the migration list so later migrations (e.g. v11 FIN-06) do not break
// these SYS-15 UI expectations. A configuration-only update targets the current schema (no schema change).
const SCHEMA = MIGRATIONS.length

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function openUpdatesTab(page: Page): Promise<void> {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Offline updates/ }).click()
  await expect(page.getByTestId('update-panel')).toBeVisible()
}

/** Make sure a pre-update backup can be created (passphrase + a fresh temp destination). */
async function ensureBackupConfigured(page: Page, dest: string): Promise<void> {
  const session = (await (await page.request.get('/api/auth/session')).json()) as { csrfToken: string }
  const headers = { 'X-CSRF-Token': session.csrfToken }
  const pass = await page.request.post('/api/backups/passphrase', { headers, data: { passphrase: PASS } })
  expect(pass.status(), await pass.text()).toBe(200)
  const settings = await page.request.put('/api/backups/settings', { headers, data: { destinationDir: dest, retainCount: 5, dailyEnabled: false, hourlyEnabled: false } })
  expect(settings.status(), await settings.text()).toBe(200)
}

function configPayload(overrides: Partial<UpdatePackagePayload> = {}): UpdatePackagePayload {
  return {
    packageId: 'ui-e2e-config',
    version: '1.0.0',
    kind: 'configuration',
    vendor: 'Pharmacy POC Synthetic Vendor',
    createdAt: '2026-12-22T08:00:00.000Z',
    releaseNotes: 'Synthetic UI E2E configuration update: prescription attachment retention 42 months.',
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: SCHEMA },
    migrations: [],
    catalogue: { products: [], rules: [] },
    configuration: { settings: [{ key: 'rx.retentionMonths', value: 42 }] },
    ...overrides,
  }
}

test.describe('SYS-15 owner offline updates UI', () => {
  test('owner rejects a tampered package, validates a signed package, reviews the snapshot dry-run, confirms with UPDATE, applies and sees backup + history', async ({ page }) => {
    const work = mkdtempSync(join(tmpdir(), 'pharmacy-e2e-updates-'))
    const dest = join(work, 'backups')
    try {
      await signIn(page, 'owner', 'Owner#2026')
      await ensureBackupConfigured(page, dest)
      await openUpdatesTab(page)

      // Initial healthy state: app 0.1.0 / current schema, backup ready, no update yet.
      await expect(page.getByTestId('update-status')).toContainText('Update health')
      await expect(page.getByTestId('update-status')).toContainText(`App 0.1.0 · database schema v${SCHEMA}`)
      await expect(page.getByTestId('update-status')).toContainText('Ready for a signed offline update')
      await expect(page.getByTestId('update-status')).toContainText('poc-vendor-2026')
      await expect(page.getByTestId('update-status')).toContainText('No update applied yet')
      await expect(page.getByTestId('update-history')).toContainText('No update attempts recorded yet')

      // 1. A tampered package is rejected with a stable code; nothing changes.
      const valid = buildSignedUpdatePackage(configPayload(), PRIVATE_KEY)
      const tamperedEnvelope = JSON.parse(valid.buffer.toString('utf8')) as { payload: { configuration: { settings: Array<{ key: string; value: unknown }> } } }
      tamperedEnvelope.payload.configuration.settings[0].value = 7
      const tamperedPath = join(work, 'tampered-update.phup')
      writeFileSync(tamperedPath, JSON.stringify(tamperedEnvelope))
      await page.locator('input[name="updatePackagePath"]').fill(tamperedPath)
      await page.getByTestId('update-validate').click()
      await expect(page.getByText(/SIGNATURE_INVALID/).first()).toBeVisible()
      await expect(page.getByTestId('update-preflight-summary')).toHaveCount(0)
      await expect(page.getByTestId('update-history')).toContainText('Rejected')
      await expect(page.getByTestId('update-history')).toContainText('SIGNATURE_INVALID')

      // 2. A valid signed package passes signature, compatibility and the snapshot dry-run.
      const pkgPath = join(work, 'ui-e2e-config-1.0.0.phup')
      writeFileSync(pkgPath, buildSignedUpdatePackage(configPayload(), PRIVATE_KEY).buffer)
      await page.locator('input[name="updatePackagePath"]').fill(pkgPath)
      await page.getByTestId('update-validate').click()
      const summary = page.getByTestId('update-preflight-summary')
      await expect(summary).toBeVisible()
      await expect(summary).toContainText('Package verified — ready to apply after your confirmation')
      await expect(summary).toContainText('ui-e2e-config')
      await expect(summary).toContainText('Signed by poc-vendor-2026'.replace('Signed by ', ''))
      await expect(summary).toContainText(`Database schema v${SCHEMA} → v${SCHEMA} (no schema change)`)
      await expect(summary).toContainText('rx.retentionMonths → 42')
      await expect(summary).toContainText('Historic sales, stock, ledger, users and attachments unchanged')
      await expect(summary).toContainText('Only the declared products, rules, settings and migrations changed')
      await expect(summary).toContainText('No live data was changed by validation')

      // 3. Explicit confirmation required: button disabled until UPDATE is typed.
      const applyButton = page.getByTestId('update-apply')
      await expect(applyButton).toBeDisabled()
      await page.locator('input[name="updateConfirmation"]').fill('UPDATE')
      await expect(applyButton).toBeEnabled()
      await applyButton.click()

      // 4. Applied: outcome, backup path, checks and rollback guidance.
      const applied = page.getByTestId('update-applied')
      await expect(applied).toBeVisible()
      await expect(applied).toContainText('Update applied — ui-e2e-config v1.0.0')
      await expect(applied).toContainText('Pre-update backup')
      await expect(applied).toContainText('backups')
      await expect(applied).toContainText('To undo a successful update, restore the pre-update backup')
      await expect(page.getByTestId('update-history')).toContainText('ui-e2e-config')
      await expect(page.getByTestId('update-history')).toContainText('Applied')
      await expect(page.getByTestId('update-status')).toContainText('ui-e2e-config v1.0.0')

      // 5. The configuration change is live through the normal API.
      const store = (await (await page.request.get('/api/store')).json()) as { settings: Record<string, unknown> }
      expect(store.settings['rx.retentionMonths']).toBe(42)

      // 6. 1024×768 target viewport: no horizontal overflow with the panel open.
      await page.setViewportSize({ width: 1024, height: 768 })
      await page.waitForTimeout(200)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
      expect(overflow).toBe(true)
      await expect(page.getByTestId('update-status')).toBeVisible()

      // 7. Re-validating the already-applied package is refused.
      await page.locator('input[name="updatePackagePath"]').fill(pkgPath)
      await page.getByTestId('update-validate').click()
      await expect(page.getByText(/PACKAGE_ALREADY_APPLIED/).first()).toBeVisible()
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  })

  test('non-owner staff do not see the Offline updates tab and are refused by the API', async ({ page }) => {
    await signIn(page, 'cashier', 'Cashier#2026')
    await page.goto('/settings')
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /Offline updates/ })).toHaveCount(0)
    await expect(page.getByText('Owner only').first()).toBeVisible()

    expect((await page.request.get('/api/updates/status')).status()).toBe(403)
    expect((await page.request.post('/api/updates/preflight', { data: { packagePath: '/tmp/whatever.phup' } })).status()).toBe(403)
    expect((await page.request.post('/api/updates/apply', { data: { packagePath: '/tmp/whatever.phup', preflightToken: 'x'.repeat(24), confirmation: 'UPDATE' } })).status()).toBe(403)
  })
})
