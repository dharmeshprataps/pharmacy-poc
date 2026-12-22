#!/usr/bin/env node
// Capture real screenshots from the built app for conductor approval.
//
// Usage:
//   node scripts/capture-ui-phase1.mjs --base-url http://127.0.0.1:4310 --out docs/agent-ops/screens/pr-<N>
//
// The script detects a first-run (unseeded) workspace and captures the setup
// wizard; on a seeded demo workspace it captures sign-in, overview, settings
// tabs, lock state, module placeholders and 1024px checks. It never contains
// demo credentials in the UI; the synthetic seed accounts are documented in README.md.
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4310').replace(/\/$/, '')
const outDir = arg('out', process.env.UI_SCREENSHOT_OUT ?? 'docs/screens/raw')
const mode = arg('mode', 'auto')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-phase1.mjs --base-url ${base} --out ${outDir}`

const status = await (await fetch(`${base}/api/setup/status`)).json()
const needsSetup = mode === 'setup' || (mode === 'auto' && status.needsSetup)
const browser = await chromium.launch()

async function newPage(width = 1366, height = 768) {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error('PAGEERROR', error.message))
  return { context, page }
}

async function shot(page, name) {
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(outDir, name), fullPage: false, animations: 'disabled' })
  console.log('captured', name)
}

async function loginOwner(page) {
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
}

try {
  if (needsSetup) {
    const { context, page } = await newPage()
    await page.goto(`${base}/`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: /Let’s get your workspace ready/ }).waitFor()
    await shot(page, 'setup-identity-1366.png')

    await page.locator('input[name="name"]').fill('Sahyadri Demo Chemist')
    await page.locator('input[name="legalName"]').fill('Sahyadri Demo Chemist (Synthetic)')
    await page.locator('input[name="address"]').fill('14 Lake View Road')
    await page.locator('input[name="city"]').fill('Pune')
    await page.locator('input[name="state"]').fill('Maharashtra')
    await page.locator('input[name="stateCode"]').fill('27')
    await page.locator('input[name="pincode"]').fill('411004')
    await page.locator('input[name="phone"]').fill('020-5555-0101')
    await page.getByRole('button', { name: /Continue/ }).click()
    await page.getByRole('heading', { name: 'Tax, licence & fiscal year' }).waitFor()
    await page.locator('input[name="gstin"]').fill('27ABCDE1234F1Z5')
    await page.locator('input[name="drugLicenceNo"]').fill('MH-DEMO-2026-001')
    await page.locator('input[name="drugLicenceExpiry"]').fill('2028-03-31')
    await shot(page, 'setup-tax-1366.png')
    await page.getByRole('button', { name: /Continue/ }).click()
    await page.getByRole('heading', { name: 'Owner account' }).waitFor()
    await page.locator('input[name="ownerDisplayName"]').fill('Synthetic Owner')
    await page.locator('input[name="username"]').fill('owner')
    await page.locator('input[name="ownerPassword"]').fill('Owner#2026')
    await page.locator('input[name="confirmPassword"]').fill('Owner#2026')
    await shot(page, 'setup-owner-1366.png')
    await context.close()
    console.log('Captured first-run setup states. Restart with a seeded workspace to capture the remaining screens.')
  } else {
    const { context, page } = await newPage()
    await page.goto(`${base}/login`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
    await shot(page, 'login-1366.png')

    await loginOwner(page)
    await page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ }).waitFor()
    await shot(page, 'overview-1366.png')

    await page.goto(`${base}/settings`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    await shot(page, 'settings-profile-1366.png')
    await page.getByRole('button', { name: /Invoice series/ }).click()
    await page.getByRole('heading', { name: 'Series for each fiscal year' }).waitFor()
    await shot(page, 'settings-series-1366.png')
    await page.getByRole('button', { name: /Users & roles/ }).click()
    await page.getByRole('heading', { name: 'Staff accounts and roles' }).waitFor()
    await shot(page, 'settings-users-1366.png')
    await page.getByRole('button', { name: /Audit trail/ }).click()
    await page.getByRole('heading', { name: 'Recent workspace activity' }).waitFor()
    await shot(page, 'settings-audit-1366.png')

    // Lock state — the same local session, with private records hidden.
    await page.goto(`${base}/`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: 'Today at the counter' }).waitFor()
    await page.locator('.lock-quick').click()
    await page.getByRole('heading', { name: 'This workspace is locked' }).waitFor()
    await shot(page, 'lock-1366.png')
    await page.locator('input[name="lock-password"]').fill('Owner#2026')
    await page.getByRole('button', { name: /Unlock workspace/ }).click()
    await page.getByRole('heading', { name: 'Today at the counter' }).waitFor()

    const placeholders = [
      ['billing', 'Counter billing'], ['invoices', 'Invoices & returns'], ['catalogue', 'Medicine catalogue'],
      ['inventory', 'Inventory & lots'], ['receiving', 'Receive stock'], ['scanner', 'Android invoice scanner'],
      ['reorder', 'Short book & purchase orders'], ['expiry', 'Expiry & supplier returns'], ['customers', 'Customers & requests'],
      ['prescriptions', 'Prescription workspace'], ['suppliers', 'Suppliers & payables'], ['closing', 'Daily close'], ['reports', 'Reports & exports'],
    ]
    for (const [slug, title] of placeholders) {
      await page.goto(`${base}/${slug}`, { waitUntil: 'networkidle' })
      await page.getByRole('heading', { name: title, exact: true }).waitFor()
      await shot(page, `module-${slug}-1366.png`)
    }

    // Route-guard state: an unknown workspace route inside the signed-in shell.
    await page.goto(`${base}/this-page-does-not-exist`, { waitUntil: 'networkidle' })
    await page.getByRole('heading', { name: 'That page is not part of this workspace' }).waitFor()
    await shot(page, 'not-found-1366.png')
    await context.close()

    // Least-privilege state: a cashier is refused a restricted route and sees settings read-only.
    const cashier = await newPage(1366, 768)
    await cashier.page.goto(`${base}/login`, { waitUntil: 'networkidle' })
    await cashier.page.getByRole('heading', { name: 'Welcome back' }).waitFor()
    await cashier.page.locator('input[name="username"]').fill('cashier')
    await cashier.page.locator('input[name="password"]').fill('Cashier#2026')
    await cashier.page.getByRole('button', { name: /Sign in to workspace/ }).click()
    await cashier.page.getByRole('heading', { name: /Good (morning|afternoon|evening), Demo\./ }).waitFor()
    await cashier.page.goto(`${base}/prescriptions`, { waitUntil: 'networkidle' })
    await cashier.page.getByRole('heading', { name: 'This area is not available for your role' }).waitFor()
    await shot(cashier.page, 'permission-required-1366.png')
    await cashier.page.goto(`${base}/settings`, { waitUntil: 'networkidle' })
    await cashier.page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    await cashier.page.getByText('Read-only view').waitFor()
    await shot(cashier.page, 'settings-readonly-1366.png')
    await cashier.context.close()

    const small = await newPage(1024, 768)
    await small.page.goto(`${base}/login`, { waitUntil: 'networkidle' })
    await small.page.getByRole('heading', { name: 'Welcome back' }).waitFor()
    await shot(small.page, 'login-1024.png')
    await loginOwner(small.page)
    await small.page.getByRole('heading', { name: 'Today at the counter' }).waitFor()
    await shot(small.page, 'overview-1024.png')
    await small.page.goto(`${base}/settings`, { waitUntil: 'networkidle' })
    await small.page.getByRole('heading', { name: 'Settings', exact: true }).waitFor()
    await shot(small.page, 'settings-profile-1024.png')
    await small.page.goto(`${base}/billing`, { waitUntil: 'networkidle' })
    await small.page.getByRole('heading', { name: 'Counter billing', exact: true }).waitFor()
    await shot(small.page, 'module-billing-1024.png')
    await small.context.close()
  }
} finally {
  await browser.close()
}

console.log(`Done. Evidence command: ${evidence}`)
