#!/usr/bin/env node
// Capture real screenshots for task-60: host /scanner pairing + USB/local import
// UX gaps, plus the PR111 OCR-review follow-ups (product-pick prefill, mapping
// result names, tax parity is server-side).
//
// Two freshly seeded demo servers are required:
//   * --base-url          bound to the LAN (PHARMACY_HOST=0.0.0.0) so the pairing
//                         screen shows a reachable address
//   * --loopback-base-url bound to 127.0.0.1 (default) for the honest warning
//
// Usage:
//   PHARMACY_PORT=4511 PHARMACY_HOST=0.0.0.0 PHARMACY_DATA_DIR=.e2e-data/host-cap-lan \
//     PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 NODE_ENV=test node dist/server.mjs
//   PHARMACY_PORT=4512 PHARMACY_DATA_DIR=.e2e-data/host-cap-loop \
//     PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 NODE_ENV=test node dist/server.mjs
//   node scripts/capture-ui-scanner-host.mjs --base-url http://127.0.0.1:4511 \
//     --loopback-base-url http://127.0.0.1:4512 --out docs/agent-ops/screens/pr-<N>
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4511').replace(/\/$/, '')
const loopbackBase = (arg('loopback-base-url', process.env.LOOPBACK_BASE_URL) ?? 'http://127.0.0.1:4512').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-scanner-host.mjs --base-url ${base} --loopback-base-url ${loopbackBase} --out ${outDir}`
const screens = []
const errors = []
const syntheticNote = 'Synthetic demo seed data + synthetic invoice photo only; local SQLite; no remote assets. '

const log = (message) => console.log(message)

async function signIn(page, username, password) {
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
}

async function newSession(browser, username, password, origin, width = 1366, height = 768) {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  page.on('pageerror', (error) => errors.push(`PAGEERROR ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`CONSOLE ${message.text()}`)
  })
  await page.goto(`${origin}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
  return { context, page }
}

async function apiPost(page, path, body) {
  return page.evaluate(
    async ({ target, payload }) => {
      const session = await (await fetch('/api/auth/session')).json()
      const response = await fetch(`/api${target}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: JSON.stringify(payload),
      })
      return { status: response.status, body: await response.json() }
    },
    { target: path, payload: body },
  )
}

async function scrollTo(page, selector, offset = 90) {
  const found = await page.evaluate(
    ({ selector: target, offset: shift }) => {
      const element = document.querySelector(target)
      if (!element) return false
      window.scrollTo({ top: Math.max(0, element.getBoundingClientRect().top + window.scrollY - shift), behavior: 'auto' })
      return true
    },
    { selector, offset },
  )
  if (!found) throw new Error(`scroll target not found: ${selector}`)
  await page.waitForTimeout(320)
}

async function shot(page, { id, title, route, notes }) {
  await page.waitForTimeout(300)
  const size = page.viewportSize()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow) errors.push(`OVERFLOW ${id} at ${size?.width}x${size?.height}`)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport: `${size?.width}x${size?.height}`, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${id}.png`)
}

function scanFixture(scanId) {
  const scan = JSON.parse(readFileSync(new URL('../tests/fixtures/ocr/synthetic-a-photo.json', import.meta.url), 'utf8'))
  scan.scanId = scanId
  return scan
}

const status = await (await fetch(`${base}/api/setup/status`)).json()
if (status.needsSetup) throw new Error('LAN capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data dir.')
const loopStatus = await (await fetch(`${loopbackBase}/api/setup/status`)).json()
if (loopStatus.needsSetup) throw new Error('Loopback capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data dir.')

const browser = await chromium.launch()
try {
  const owner = await newSession(browser, 'owner', 'Owner#2026', base, 1366, 768)
  const page = owner.page

  const beforeScans = await page.evaluate(async () => (await (await fetch('/api/ocr/scans?limit=100')).json()).total)
  if (beforeScans !== 0) throw new Error('The LAN capture server is not fresh (scans already exist). Restart it with PHARMACY_RESET_DATA=1.')

  /* ---------------------------------------------------------------- */
  /* 1. Empty scan packages + USB/local-file import control            */
  /* ---------------------------------------------------------------- */
  await page.goto(`${base}/scanner`)
  await page.getByRole('heading', { name: 'Android invoice scanner', exact: true }).waitFor()
  await page.waitForTimeout(400)
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, {
    id: 'scanner-host-empty-1366',
    title: 'Invoice scanner — empty state with the new Import file (USB/local) control and concise USB instructions',
    route: '/scanner',
    notes:
      syntheticNote +
      'Fresh store, no scans yet. The Scan packages panel now has a primary “Import file” control (purchase.import roles only) plus a concise “No Wi-Fi? Import the phone’s invoice file” guide: save the file for USB on the phone, copy invoice-<date>-<shortid>.json to this PC, then Import file; validated/deduplicated, nothing posted until review + post. Empty-state actions offer Pair an Android device and Import from file. No PC camera/simulation is implied.',
  })

  /* ---------------------------------------------------------------- */
  /* 2. Invalid import file -> explicit, friendly error                */
  /* ---------------------------------------------------------------- */
  await page.locator('input[name="scanImportFile"]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an invoice file') })
  await page.getByRole('alert').filter({ hasText: 'Scan file could not be imported' }).waitFor()
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-import-error-1366',
    title: 'Invoice scanner — a non-package file is rejected with a friendly NOT_JSON error; nothing is stored',
    route: '/scanner',
    notes:
      syntheticNote +
      'Selecting an unrelated text file through Import file shows “Scan file could not be imported / NOT_JSON” with guidance to choose the invoice-<date>-<shortid>.json saved by the phone app. No scan is created and the list stays as it was; the Import file control remains available.',
  })

  /* ---------------------------------------------------------------- */
  /* 3. Valid import -> notice + auto-opened OCR review workspace      */
  /* ---------------------------------------------------------------- */
  const scan = scanFixture('ocr-host-cap-0001')
  const importFile = { name: 'invoice-20261223-host1.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(scan)) }
  await page.locator('input[name="scanImportFile"]').setInputFiles(importFile)
  await page.getByText('Scan file imported', { exact: true }).waitFor()
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor()
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await page.waitForTimeout(800)
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-imported-review-1366',
    title: 'Invoice scanner — an imported phone export file opens straight into the reviewed-rows workspace',
    route: '/scanner',
    notes:
      syntheticNote +
      'The Android export invoice-20261223-host1.json (synthetic photo package) was chosen with Import file and POSTed to /api/ocr/import. The success notice names the scan, the file, 2 parsed rows and “never posts stock”; the package opens straight into the OCR review workspace (source photo, editable rows, mapping status) and is stored as channel USB / local file. No draft, lot or ledger row is created by import.',
  })

  /* ---------------------------------------------------------------- */
  /* 4. Duplicate import is acknowledged, not duplicated               */
  /* ---------------------------------------------------------------- */
  await page.getByRole('button', { name: /All scan packages/ }).first().click()
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-host-cap-0001' }).waitFor()
  await page.locator('input[name="scanImportFile"]').setInputFiles(importFile)
  await page.getByText('This scan file was already imported', { exact: true }).waitFor()
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor()
  await page.waitForTimeout(500)
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-import-duplicate-1366',
    title: 'Invoice scanner — re-importing the same file is acknowledged as a duplicate and opens the existing scan',
    route: '/scanner',
    notes:
      syntheticNote +
      'Choosing the same invoice file again returns the existing package (server content-hash dedupe): the info notice says “This scan file was already imported … nothing was duplicated”, the existing scan opens for review, and the scan total does not change. Only one scan/attachment exists for ocr-host-cap-0001.',
  })

  /* ---------------------------------------------------------------- */
  /* 5. Scan list: imported USB row + import control + instructions    */
  /* ---------------------------------------------------------------- */
  await page.getByRole('button', { name: /All scan packages/ }).first().click()
  await page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-host-cap-0001' }).waitFor()
  await page.waitForTimeout(300)
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-scan-list-1366',
    title: 'Invoice scanner — scan list showing the imported package as USB / local file alongside Import file',
    route: '/scanner',
    notes:
      syntheticNote +
      'After import + duplicate re-import, the list has exactly one row for ocr-host-cap-0001, labelled “USB / local file” and “Parsed · needs review”, with the Import file button, the USB instructions and the usual filters/Refresh scans. Review opens the same workspace used for Wi-Fi uploads.',
  })

  /* ---------------------------------------------------------------- */
  /* 6–8. Pairing screen: LAN address + port, code, paired phone name  */
  /* ---------------------------------------------------------------- */
  await page.getByRole('tab', { name: /Devices & pairing/ }).click()
  await page.getByRole('heading', { name: 'Pair a shop Android phone' }).waitFor()
  await page.getByTestId('pairing-address-panel').waitFor()
  await page.locator('[data-testid="pairing-primary-address"], [data-testid="pairing-address-warning"]').first().waitFor()
  const primary = page.getByTestId('pairing-primary-address')
  const hasPrimary = (await primary.count()) > 0
  if (!hasPrimary) throw new Error('LAN capture server has no reachable private LAN address; connect this PC to Wi-Fi or adjust the capture host before capturing.')
  const primaryAddress = (await primary.innerText()).trim()
  await page.waitForTimeout(400)
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-pairing-lan-1366',
    title: 'Devices & pairing — the PC’s reachable LAN address + port, honest LAN-ready state, and Android-aligned Pair phone steps',
    route: '/scanner',
    notes:
      syntheticNote +
      `LAN-bound capture server (PHARMACY_HOST=0.0.0.0). The new “This computer’s address” panel shows the reachable LAN address and port (${primaryAddress}), the interface/URL and “Ready for a phone on Wi-Fi”, fetched from the permissioned GET /api/devices/pairing-info. Steps say Pair phone and note the phone sends its own device name — no stale “Pair with store” / device-name entry. The panel lists the phone-accepted address forms.`,
  })

  await page.getByRole('button', { name: /Generate pairing code/ }).click()
  await page.getByTestId('pairing-code').waitFor()
  const code = (await page.getByTestId('pairing-code').innerText()).trim()
  await page.waitForTimeout(400)
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-pairing-code-1366',
    title: 'Devices & pairing — one-time code with the PC address, Pair phone steps, expiry and single-use state',
    route: '/scanner',
    notes:
      syntheticNote +
      'After Generate pairing code: the one-time 8-character code and countdown sit below the PC address panel; the post-code steps repeat the exact address:port to type on the phone, say Pair phone, explain the phone-sent name, the 5-minute single-use expiry, and that only the hash is stored. No QR image is claimed (the app pairs by code + address).',
  })

  const paired = await apiPost(page, '/devices/pair', { code, name: 'Pharmacy Scanner (Pixel 8)' })
  if (paired.status !== 200) throw new Error(`pairing via API failed: ${JSON.stringify(paired.body)}`)
  await page.getByRole('button', { name: 'Refresh devices', exact: true }).click()
  await page.locator('.supply-device').filter({ hasText: 'Pharmacy Scanner (Pixel 8)' }).waitFor()
  await page.waitForTimeout(400)
  await scrollTo(page, '.supply-tabs', 70)
  await shot(page, {
    id: 'scanner-host-paired-device-1366',
    title: 'Devices & pairing — the paired phone appears by the device name it sent; address/port remain visible for the next phone',
    route: '/scanner',
    notes:
      syntheticNote +
      'After pairing through the public device endpoint with the name “Pharmacy Scanner (Pixel 8)” (the name the Android app sends automatically), Refresh devices lists it as Active under Paired devices with paired/last-seen details. There is no device-name input on the host; revoke stays available. The address panel and one-time code remain alongside for pairing another phone.',
  })

  /* ---------------------------------------------------------------- */
  /* 9–11. 1024×768 and 125%-equivalent pairing/list views              */
  /* ---------------------------------------------------------------- */
  const medium = await newSession(browser, 'owner', 'Owner#2026', base, 1024, 768)
  await medium.page.goto(`${base}/scanner`)
  await medium.page.waitForTimeout(600)
  await scrollTo(medium.page, '.supply-tabs', 70)
  await shot(medium.page, {
    id: 'scanner-host-scan-list-1024',
    title: 'Invoice scanner — scan list + Import file + USB guide at 1024×768',
    route: '/scanner',
    notes: syntheticNote + '1024×768 check of the scan list with the imported USB row, Import file control, USB instructions and filters: no page-level horizontal scroll.',
  })
  await medium.page.getByRole('tab', { name: /Devices & pairing/ }).click()
  await medium.page.getByTestId('pairing-address-panel').waitFor()
  await medium.page.locator('[data-testid="pairing-primary-address"], [data-testid="pairing-address-warning"]').first().waitFor()
  await medium.page.waitForTimeout(500)
  await scrollTo(medium.page, '.supply-tabs', 70)
  await shot(medium.page, {
    id: 'scanner-host-pairing-1024',
    title: 'Devices & pairing — PC address, Pair phone steps and paired phone at 1024×768',
    route: '/scanner',
    notes: syntheticNote + '1024×768 check of the pairing screen: the PC address + port, steps, generated-code action and the paired phone (from the earlier pairing) stay inside the viewport with no page-level horizontal scroll.',
  })

  const scaled = await newSession(browser, 'owner', 'Owner#2026', base, 1093, 614)
  await scaled.page.goto(`${base}/scanner`)
  await scaled.page.getByRole('tab', { name: /Devices & pairing/ }).click()
  await scaled.page.getByTestId('pairing-address-panel').waitFor()
  await scaled.page.locator('[data-testid="pairing-primary-address"], [data-testid="pairing-address-warning"]').first().waitFor()
  await scaled.page.waitForTimeout(500)
  await scrollTo(scaled.page, '.supply-tabs', 60)
  await shot(scaled.page, {
    id: 'scanner-host-pairing-125',
    title: 'Devices & pairing — PC address/port and Pair phone steps at 125%-equivalent scaling (1093×614)',
    route: '/scanner',
    notes: syntheticNote + '125% scaling-equivalent check (1366/1.25 ≈ 1093 wide × 768/1.25 ≈ 614 high) of the pairing screen: address panel, steps and paired phone remain readable and inside the viewport without page-level horizontal scroll. Viewport-equivalent only, not a Windows OS-scale measurement.',
  })

  /* ---------------------------------------------------------------- */
  /* 12–14. Updated OCR review workspace (prefill, verified, created)   */
  /* ---------------------------------------------------------------- */
  await page.getByRole('tab', { name: /Scan packages/ }).click()
  const scanRow = page.locator('.supply-scan-table tbody tr').filter({ hasText: 'ocr-host-cap-0001' })
  await scanRow.getByRole('button', { name: /Review/ }).click()
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor()
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await page.waitForTimeout(900)

  // Mixed error state (as in PR111) before correcting row 1 via the lookup.
  await page.locator('input[name="ocrLine-1-batch"]').fill('')
  await page.locator('input[name="ocrLine-1-product"]').fill('Totally Unknown Medicine')
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Unmatched' }).waitFor()
  await page.locator('input[name="ocrLine-2-expiry"]').fill('2026-12-01')
  await page.waitForTimeout(700)
  await page.getByRole('button', { name: /Needs attention/ }).click()
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: 'Jump to next issue', exact: true }).click()
  await scrollTo(page, '.ocrw-toolbar', 80)
  await shot(page, {
    id: 'scanner-review-errors-1366',
    title: 'Invoice scanner — recaptured mixed unmatched/unreadable state with Needs-attention filter and blocking summary',
    route: '/scanner',
    notes: syntheticNote + 'Recapture after the PR111 follow-ups: row 1 product is Unmatched with a missing batch (PRODUCT_UNMATCHED, BATCH_REQUIRED), row 2 has a past expiry (EXPIRY_NOT_FUTURE); the Needs attention filter, jump-to-issue, blocker summary and disabled Create draft state are unchanged.',
  })

  // Prefill demo: clear MRP and pick Demo Vitamin C -> GST/HSN/unit/MRP come from the catalogue (illustrative remap only; not verified).
  await page.getByRole('button', { name: /All rows/ }).click()
  await page.locator('input[name="ocrLine-1-mrp"]').fill('')
  const productInput = page.locator('input[name="ocrLine-1-product"]')
  await productInput.fill('Demo Vitamin C')
  await page.locator('.ocrw-lookup .supply-product-result').filter({ hasText: 'Demo Vitamin C' }).first().waitFor()
  await productInput.press('Enter')
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await page.waitForFunction(() => {
    const el = document.querySelector('input[name="ocrLine-1-mrp"]')
    return Boolean(el && el.value === '42.00')
  })
  await page.waitForTimeout(700)
  await scrollTo(page, '.ocrw-row', 110)
  await shot(page, {
    id: 'scanner-review-prefill-1366',
    title: 'Invoice scanner — choosing a catalogue product prefills visible, editable GST/HSN and a blank MRP from the product',
    route: '/scanner',
    notes: syntheticNote + 'Illustrative remap only (not verified, no draft): row 1 was remapped to Demo Vitamin C after clearing the MRP cell. The pick prefilled GST 12%, HSN 30045090, pack unit and MRP ₹42.00 from the product’s effective dated rule / pack MRP; an OCR-read MRP is kept as printed on the bill (see receipts). All prefilled cells stay ordinary editable inputs and the mapping says “via reviewer”.',
  })

  // Restore the row to match the source photo (Demo Para 500, MRP 80.00, batch DP500-A) and fix row 2 expiry.
  await productInput.fill('Demo Para 500')
  await page.locator('.ocrw-lookup .supply-product-result').filter({ hasText: 'Demo Para 500' }).first().waitFor()
  await productInput.press('Enter')
  await page.getByTestId('row-outcome-1').filter({ hasText: 'Matched' }).waitFor()
  await page.waitForTimeout(650)
  await page.locator('input[name="ocrLine-1-mrp"]').fill('80.00')
  await page.locator('input[name="ocrLine-1-batch"]').fill('DP500-A')
  await page.locator('input[name="ocrLine-2-expiry"]').fill('2027-10-31')
  await page.waitForTimeout(800)
  await page.getByRole('button', { name: /Confirm all reviewed rows/ }).click()
  await page.locator('input[name="ocrConfirmReview"]').check()
  await page.waitForTimeout(600)
  await scrollTo(page, '.ocrw-confirm', 300)
  await shot(page, {
    id: 'scanner-review-verified-1366',
    title: 'Invoice scanner — recaptured verified state (both rows checked, final confirmation ticked, draft ready)',
    route: '/scanner',
    notes: syntheticNote + 'Recapture after the PR111 follow-ups: both rows show Row verified and the final confirmation is ticked; the blocker list is empty and Create purchase draft is enabled. Row 1 is Demo Para 500 with MRP ₹80.00 / GST 12 / HSN 30049099 matching the source photo; row 2 is Demo Vitamin C (₹196.00).',
  })

  await page.getByRole('button', { name: 'Create purchase draft', exact: true }).click()
  await page.getByText('Purchase draft created', { exact: true }).waitFor()
  await scrollTo(page, '.ocrw-success', 170)
  await shot(page, {
    id: 'scanner-review-created-1366',
    title: 'Invoice scanner — recaptured draft-created mapping result showing matched product names + SKUs (not raw UUIDs)',
    route: '/scanner',
    notes: syntheticNote + 'Recapture after the PR111 follow-up: the mapping table now shows the matched product name and SKU with its unit (Demo Para 500 · DEMO-PARA-500 · unit pack; Demo Vitamin C · DEMO-VITC-500 · unit pack) and “reviewer” as the matched-by source, instead of raw product UUIDs. Stock is still not posted until the separate purchase post.',
  })

  await owner.context.close()
  await medium.context.close()
  await scaled.context.close()

  /* ---------------------------------------------------------------- */
  /* 15. Loopback-bound server: honest "This PC only" warning          */
  /* ---------------------------------------------------------------- */
  const loop = await newSession(browser, 'owner', 'Owner#2026', loopbackBase, 1366, 768)
  await loop.page.goto(`${loopbackBase}/scanner`)
  await loop.page.getByRole('tab', { name: /Devices & pairing/ }).click()
  await loop.page.getByTestId('pairing-address-panel').waitFor()
  await loop.page.getByTestId('pairing-address-warning').waitFor()
  await loop.page.waitForTimeout(500)
  await scrollTo(loop.page, '.supply-tabs', 70)
  await shot(loop.page, {
    id: 'scanner-host-pairing-loopback-1366',
    title: 'Devices & pairing — honest loopback-only warning: 127.0.0.1 this PC only, PHARMACY_HOST=0.0.0.0 restart guidance, detected LAN not yet reachable',
    route: '/scanner',
    notes:
      syntheticNote +
      'Second fresh capture server bound to the default 127.0.0.1. GET /api/devices/pairing-info reports loopback mode: the panel shows “This PC only — no phone on Wi-Fi can reach it yet”, 127.0.0.1:<port> (emulator uses 10.0.2.2:<port>), the warning that a real phone needs PHARMACY_HOST=0.0.0.0 (or the PC’s LAN IP), and lists the detected LAN adapter as not reachable until restart. It never presents a LAN address as usable while bound to loopback.',
  })
  await loop.context.close()
} finally {
  await browser.close()
}

writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
log(`\nWrote ${screens.length} screens to ${join(outDir, 'screens.json')}`)
if (errors.length > 0) {
  console.error('\nCapture warnings/errors:')
  for (const error of errors) console.error(` - ${error}`)
  process.exitCode = 1
} else {
  log('No page errors, console errors or horizontal-overflow findings were recorded.')
}
