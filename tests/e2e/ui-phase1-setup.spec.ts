import { test, expect } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'

const PORT = 4323
const BASE = `http://127.0.0.1:${PORT}`
const DATA_DIR = '.e2e-data/setup-ui-e2e'

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const response = await fetch(`${BASE}/api/health`)
      if (response.ok) return
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('The fresh setup server did not become healthy in time')
}

test('first-run setup creates a local store and signs the owner in', async ({ page }) => {
  rmSync(DATA_DIR, { recursive: true, force: true })
  let server: ChildProcess | null = null
  try {
    server = spawn(process.execPath, ['dist/server.mjs'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PHARMACY_PORT: String(PORT),
        PHARMACY_DATA_DIR: DATA_DIR,
        PHARMACY_RESET_DATA: '1',
        PHARMACY_SEED_DEMO: '',
      },
      stdio: 'ignore',
    })
    await waitForHealth()

    await page.goto(`${BASE}/`)
    await expect(page.getByRole('heading', { name: /Let’s get your workspace ready/ })).toBeVisible()
    await expect(page.getByText('Step 1 of 3')).toBeVisible()

    await page.locator('input[name="name"]').fill('Sahyadri Demo Chemist')
    await page.locator('input[name="legalName"]').fill('Sahyadri Demo Chemist (Synthetic)')
    await page.locator('input[name="address"]').fill('14 Lake View Road')
    await page.locator('input[name="city"]').fill('Pune')
    await page.locator('input[name="state"]').fill('Maharashtra')
    await page.locator('input[name="stateCode"]').fill('27')
    await page.locator('input[name="pincode"]').fill('411004')
    await page.getByRole('button', { name: /Continue/ }).click()

    await expect(page.getByRole('heading', { name: 'Tax, licence & fiscal year' })).toBeVisible()
    await page.locator('input[name="gstin"]').fill('27ABCDE1234F1Z5')
    await page.locator('input[name="drugLicenceNo"]').fill('MH-DEMO-2026-001')
    await page.locator('input[name="drugLicenceExpiry"]').fill('2028-03-31')
    await page.getByRole('button', { name: /Continue/ }).click()

    await expect(page.getByRole('heading', { name: 'Owner account' })).toBeVisible()
    await page.locator('input[name="ownerDisplayName"]').fill('Synthetic Owner')
    await page.locator('input[name="username"]').fill('owner')
    await page.locator('input[name="ownerPassword"]').fill('Owner#2026')
    await page.locator('input[name="confirmPassword"]').fill('Owner#2026')
    await page.getByRole('button', { name: /Create workspace/ }).click()

    await expect(page.getByRole('heading', { name: /Good (morning|afternoon|evening), Synthetic\./ })).toBeVisible({ timeout: 15000 })
    await expect(page.getByText('Sahyadri Demo Chemist').first()).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Today at the counter' })).toBeVisible()
    await expect(page.getByText('Workspace readiness')).toHaveCount(0)

    const status = await (await fetch(`${BASE}/api/setup/status`)).json()
    expect(status.needsSetup).toBe(false)
    expect(status.storeName).toBe('Sahyadri Demo Chemist')

    await page.goto(`${BASE}/settings`)
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
    await expect(page.locator('input[name="storeName"]')).toHaveValue('Sahyadri Demo Chemist')
    await expect(page.locator('input[name="storeGstin"]')).toHaveValue('27ABCDE1234F1Z5')
  } finally {
    if (server && !server.killed) {
      server.kill('SIGTERM')
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    rmSync(DATA_DIR, { recursive: true, force: true })
  }
})
