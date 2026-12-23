#!/usr/bin/env node
// Real screenshot captures for ON-03 (#3) guided legacy ERP migration and reconciliation.
//
// Usage:
//   PHARMACY_PORT=4554 PHARMACY_DATA_DIR=.e2e-data/migration-capture PHARMACY_SEED_DEMO=1 \
//     PHARMACY_RESET_DATA=1 NODE_ENV=test node dist/server.mjs
//   node scripts/capture-ui-erp-migration.mjs --base-url http://127.0.0.1:4554 \
//     --out docs/agent-ops/screens/pr-<N>
//
// Drives the real /migrations wizard against a locally-seeded synthetic demo store:
// source preset + files → per-file field mapping → expected-vs-actual discrepancies
// → unresolved source-ID mapping → matched reconciliation + bill-level liabilities
// → required pre-migration backup → owner cutover → immutable report → history.
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4554').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
const fixtureDir = join(process.cwd(), 'tests', 'fixtures', 'erp-migration')
const backupDir = resolve(process.cwd(), '.e2e-data', 'migration-capture-backups')
mkdirSync(outDir, { recursive: true })
mkdirSync(backupDir, { recursive: true })
const evidence = `node scripts/capture-ui-erp-migration.mjs --base-url ${base} --out ${outDir}`
const syntheticNote = 'Synthetic demo seed data + committed synthetic ERP migration fixtures only; local SQLite; no remote assets; no vendor credentials or internet calls. '
const BACKUP_PASS = 'Migration#Backup2026'
const screens = []
const errors = []
const log = (message) => console.log(message)

async function login(page) {
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
}

async function scrollTo(page, selector, offset = 84) {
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
  await page.waitForTimeout(350)
}

async function shot(page, { id, title, route, notes }) {
  await page.waitForTimeout(350)
  const size = page.viewportSize()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  if (!overflow) errors.push(`OVERFLOW ${id} at ${size?.width}x${size?.height}`)
  await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
  screens.push({ id, title, route, viewport: `${size?.width}x${size?.height}`, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  log(`captured ${id}.png`)
}

async function apiCall(page, path, method = 'GET', body) {
  return page.evaluate(
    async ({ path: target, method: verb, body: payload }) => {
      const session = await fetch('/api/auth/session').then((response) => response.json())
      const headers = { Accept: 'application/json' }
      if (payload !== undefined) headers['Content-Type'] = 'application/json'
      if (verb !== 'GET') headers['X-CSRF-Token'] = session.csrfToken
      const response = await fetch(`/api${target}`, { method: verb, headers, body: payload === undefined ? undefined : JSON.stringify(payload) })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null }
    },
    { path, method, body },
  )
}

async function selectByOptionText(page, ariaLabel, needle) {
  const select = page.locator(`select[aria-label="${ariaLabel}"]`)
  await select.waitFor()
  const value = await select.evaluate((element, search) => {
    const option = [...element.options].find((candidate) => (candidate.textContent ?? '').includes(search))
    return option?.value ?? ''
  }, needle)
  if (!value) throw new Error(`no option containing ${needle} for ${ariaLabel}`)
  const response = page.waitForResponse((res) => res.url().includes('/mapping') && res.request().method() === 'PATCH')
  await select.selectOption(value)
  const status = (await response).status()
  if (status !== 200) throw new Error(`mapping PATCH returned ${status}`)
  await page.waitForTimeout(650)
}

async function waitForRowStatus(page, key, text) {
  await page.waitForFunction(
    ({ key: rowKey, expected }) => document.querySelector(`[data-testid="mig-recon-row-${rowKey}"]`)?.textContent?.includes(expected),
    { key, expected: text },
    { timeout: 10000 },
  )
}

const status = await (await fetch(`${base}/api/setup/status`)).json()
if (status.needsSetup) throw new Error('Capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data directory.')

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`PAGEERROR ${error.message}`))
page.on('console', (message) => {
  if (message.type() === 'error') pageErrors.push(`CONSOLE ${message.text()}`)
})

try {
  await login(page)

  // Configure the existing local encrypted backup destination (required for the pre-migration backup step).
  const pass = await apiCall(page, '/backups/passphrase', 'POST', { passphrase: BACKUP_PASS })
  if (pass.status !== 200) throw new Error(`backup passphrase setup failed: ${pass.status}`)
  const settings = await apiCall(page, '/backups/settings', 'PUT', { destinationDir: backupDir, retainCount: 10 })
  if (settings.status !== 200) throw new Error(`backup settings failed: ${settings.status}`)

  const expected = JSON.parse(readFileSync(join(fixtureDir, 'expected-totals.json'), 'utf8'))

  await page.goto(`${base}/migrations`)
  await page.getByRole('heading', { name: 'Legacy ERP migration', exact: true }).waitFor()
  await page.waitForTimeout(700)
  await shot(page, {
    id: 'erp-migration-source-1366',
    title: 'Legacy ERP migration — guided Step 1: synthetic source preset, cutover as-of date, local CSV/XLSX file inputs and honest empty migration history',
    route: '/migrations',
    notes:
      syntheticNote +
      'Fresh seeded demo store, owner session. Step 1 offers two synthetic presets (legacy-erp-export, legacy-chemist-suite) plus custom mapping; no vendor credentials or internet calls. The file inputs cover the five datasets (products, suppliers, customers, opening lots, opening balances); the history panel below shows the empty state. No batch exists until files are inspected and staged.',
  })

  // Upload the committed synthetic legacy export (legacy headers, aliases + unmatched IDs) through the real file inputs.
  const files = [
    ['products', 'legacy-erp-products.csv'],
    ['suppliers', 'legacy-erp-suppliers.csv'],
    ['customers', 'legacy-erp-customers.csv'],
    ['opening_lots', 'legacy-erp-lots.csv'],
    ['opening_balances', 'legacy-erp-balances.csv'],
  ]
  for (const [dataset, filename] of files) await page.locator(`#mig-file-${dataset}`).setInputFiles(join(fixtureDir, filename))
  await page.locator('input[name="mig-asof"]').fill('2026-12-22')
  await page.locator('input[name="mig-source-label"]').fill('Legacy ERP cutover — synthetic fixture')
  await page.locator('input[name="mig-notes"]').fill('ON-03 capture: legacy aliases + unmatched IDs + reconciliation')
  await page.getByTestId('mig-inspect').click()
  await page.getByTestId('mig-inspect-result').waitFor()
  await page.waitForTimeout(700)
  const inspectSummary = await page.getByTestId('mig-inspect-result').innerText()
  if (!inspectSummary.includes('All required fields mapped')) throw new Error('field mapping did not show all required fields mapped')
  if (!inspectSummary.includes('Item ID')) throw new Error('legacy Item ID mapping not suggested')
  await scrollTo(page, '.mig-inspect-block', 66)
  await shot(page, {
    id: 'erp-migration-field-mapping-1366',
    title: 'Legacy ERP migration — per-file canonical field mapping detected from legacy headers (Item ID, Item Code, Lot Key, Doc Key …), editable before staging',
    route: '/migrations',
    notes:
      syntheticNote +
      'After Inspect field mapping on the committed legacy-erp-*.csv fixture files with preset legacy-erp-export. The real POST /api/migrations/inspect returned each file’s raw headers and suggested canonical mapping: products Source ID ← Item ID, SKU ← Item Code, Name ← Item Name, Pack Size ← Pack Size, Pack ← Pack, Unit ← Unit, HSN ← HSN, GST % ← GST %; opening lots Lot Source ID ← Lot Key, Product Source ← Item Ref, Qty ← Qty, MRP ← MRP, Total Cost ← Total Cost. All required fields are mapped for all five files (5 files · 14 data rows); every mapping is an editable select and unmapped extra source columns are shown. Nothing is staged or posted yet.',
  })

  // Stage dry run (no expected totals yet) → expected missing / incomplete balances state.
  await page.getByTestId('mig-stage').click()
  await page.getByTestId('mig-recon-table').waitFor()
  await page.waitForTimeout(800)
  await waitForRowStatus(page, 'openingStockValuePaise', 'Expected missing')

  // Enter the legacy cutover expected totals (rupees in the UI, exact integer paise on the wire).
  await page.locator('#mig-expected-openingStockValuePaise').fill('2415.00')
  await page.locator('#mig-expected-customerDuesPaise').fill('2700.00')
  await page.locator('#mig-expected-supplierDuesPaise').fill('13300.00')
  await page.locator('#mig-expected-openingStockBaseQty').fill('410')
  await page.locator('#mig-expected-supplierAdvancesPaise').fill('0.00')
  await page.locator('#mig-expected-customerAdvancesPaise').fill('100.00')
  const reconResponse = page.waitForResponse((res) => res.url().includes('/reconciliation') && res.request().method() === 'PATCH')
  await page.getByTestId('mig-save-reconciliation').click()
  const recon = await reconResponse
  if (recon.status() !== 200) throw new Error(`reconciliation PATCH failed: ${recon.status()}`)
  await waitForRowStatus(page, 'openingStockValuePaise', 'Discrepancy')
  await waitForRowStatus(page, 'supplierDuesPaise', 'Discrepancy')
  await page.waitForTimeout(800)

  const blockerText = await page.locator('.mig-blocker-list').innerText()
  if (!blockerText.includes('UNRESOLVED_IMPORT_ROWS')) throw new Error('blocker list missing UNRESOLVED_IMPORT_ROWS')
  if (!blockerText.includes('RECONCILIATION_DISCREPANCY_UNRESOLVED')) throw new Error('blocker list missing RECONCILIATION_DISCREPANCY_UNRESOLVED')
  await scrollTo(page, '.mig-blocker-list', 70)
  await shot(page, {
    id: 'erp-migration-reconciliation-blockers-1366',
    title: 'Legacy ERP migration — dry run blocked: incomplete→mismatched expected totals, 3 unmatched legacy aliases and no pre-migration backup are explicit blocking issues; nothing posted',
    route: '/migrations',
    notes:
      syntheticNote +
      'Expected totals were saved from the legacy trial-balance controls (₹2,415.00 stock valuation, ₹2,700.00 customer dues, ₹13,300.00 supplier dues, 410 base units, ₹0 supplier advances, ₹100 customer advances) while the three legacy aliases (ERP-P-EXIST, ERP-V-EXIST, ERP-C-EXIST) were still unmapped. The real PATCH /api/migrations/:id/reconciliation recalculated the rolled-back ON-02 preview: actual totals are lower, so four discrepancies need explicit written resolutions, three preview rows are unmatched, and no pre-migration backup exists yet. The blocker list shows the real blocking codes; save/recalculate never posts stock, ledger or audit rows. The matching stat cards and side-by-side table are shown in the next capture.',
  })

  await scrollTo(page, '.mig-recon-head', 70)
  await shot(page, {
    id: 'erp-migration-discrepancies-1366',
    title: 'Legacy ERP migration — side-by-side opening totals before alias mapping: expected stock ₹2,415.00 vs actual ₹2,295.00, customer ₹2,700.00 vs ₹2,400.00, supplier ₹13,300.00 vs ₹12,500.00; 4 discrepancies, no resolutions yet',
    route: '/migrations',
    notes:
      syntheticNote +
      'Same staged migration after saving expected totals, before mapping legacy aliases. The reconciliation table is the core ON-03 evidence: each control shows Expected (editable ₹/base-unit input from the legacy cutover), Actual (computed by the rolled-back ON-02 preview), Difference (actual − expected), Status (Matched/Discrepancy/Expected missing), and an explicit resolution textarea. Opening stock valuation: expected ₹2,415.00, actual ₹2,295.00 (LEG-LOT-5 is unmatched so not yet valued); customer dues ₹2,700.00 vs ₹2,400.00; supplier dues ₹13,300.00 vs ₹12,500.00; optional opening stock base quantity 410 vs 390; supplier advances and customer advances match (₹0.00 / ₹100.00). Required controls are starred; non-zero differences require a written resolution; the gate is Blocked and nothing has posted.',
  })

  await scrollTo(page, '.mig-unresolved-table', 110)
  await shot(page, {
    id: 'erp-migration-unresolved-mapping-1366',
    title: 'Legacy ERP migration — unresolved legacy aliases with row-level reasons and real source-ID mapping selects (product ERP-P-EXIST, supplier ERP-V-EXIST, customer ERP-C-EXIST)',
    route: '/migrations',
    notes:
      syntheticNote +
      'Unresolved rows from the real ON-02 preview: LEG-LOT-5 is UNMATCHED_PRODUCT for legacy Item Ref ERP-P-EXIST; LEG-BAL-3 is UNMATCHED_PARTY for supplier ERP-V-EXIST; LEG-BAL-4 is UNMATCHED_PARTY for customer ERP-C-EXIST. Each row has its source file/line and reason; mapping selects list only the current store’s real products/suppliers/customers. Mapping reuses existing masters without overwriting them and recalculates the preview/reconciliation; nothing posts.',
  })

  // Configure the required pre-migration backup destination already done; now map all legacy aliases to existing masters.
  await selectByOptionText(page, 'Map product source ERP-P-EXIST to an existing SKU', 'DEMO-PARA-500')
  // Mapping the product alias reveals the lot's vendor alias ERP-V-EXIST as UNKNOWN_SUPPLIER until the supplier alias is mapped.
  await page.waitForFunction(() => document.querySelector('.mig-unresolved-table')?.textContent?.includes('UNKNOWN_SUPPLIER'))
  await page.waitForTimeout(500)
  await selectByOptionText(page, 'Map supplier party ERP-V-EXIST to an existing supplier', 'SUP-01')
  await waitForRowStatus(page, 'openingStockValuePaise', 'Matched')
  await waitForRowStatus(page, 'supplierDuesPaise', 'Matched')
  await selectByOptionText(page, 'Map customer party ERP-C-EXIST to an existing customer', '9000000101')
  await waitForRowStatus(page, 'customerDuesPaise', 'Matched')
  await page.waitForTimeout(900)

  const reconText = await page.getByTestId('mig-recon-table').innerText()
  if (!reconText.includes('₹2,415.00') || !reconText.includes('₹13,300.00') || !reconText.includes('₹2,700.00')) throw new Error('reconciled totals missing expected amounts')
  const blockersAfter = await page.locator('.mig-blocker-list').innerText().catch(() => '')
  if (!blockersAfter.includes('PRE_MIGRATION_BACKUP_REQUIRED')) throw new Error('expected only pre-migration backup blocker after mapping/reconciliation')
  if (blockersAfter.includes('RECONCILIATION_DISCREPANCY_UNRESOLVED') || blockersAfter.includes('UNRESOLVED_IMPORT_ROWS')) throw new Error('rows/discrepancies still blocking after mapping')

  await scrollTo(page, '.mig-stats', 74)
  await shot(page, {
    id: 'erp-migration-reconciled-1366',
    title: 'Legacy ERP migration — reconciled after mapping aliases: all six controls matched (stock ₹2,415.00, customer dues ₹2,700.00, supplier dues ₹13,300.00), 14/14 rows valid, only the required backup remains',
    route: '/migrations',
    notes:
      syntheticNote +
      'After mapping the three legacy aliases through the real wizard selects: ERP-P-EXIST → existing Demo Para 500 (SKU), ERP-V-EXIST → existing SUP-01 (also the lot vendor reference), ERP-C-EXIST → existing Demo Customer (phone). Preview is now 14 rows / 14 valid / 0 unmatched / 0 duplicate / 0 error. All six reconciliation controls are Matched: opening stock valuation ₹2,415.00 (5 lots, 410 base units), customer dues ₹2,700.00, supplier dues ₹13,300.00, opening stock base quantity 410, supplier advances ₹0.00, customer advances ₹100.00; differences are ₹0.00. The opening valuation and bill-level liabilities are unchanged and the only remaining blocker is PRE_MIGRATION_BACKUP_REQUIRED. Nothing has posted.',
  })

  // 1024×768 responsive check of the reconciled state.
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.waitForTimeout(500)
  await scrollTo(page, '.mig-stats', 74)
  await shot(page, {
    id: 'erp-migration-reconciled-1024',
    title: 'Legacy ERP migration — 1024×768: reconciled opening totals, stat cards and expected/actual table reflow without page-level horizontal overflow',
    route: '/migrations',
    notes:
      syntheticNote +
      'The same reconciled staged migration at the 1024×768 low-resolution desktop baseline. Stat cards reflow to a 2×2 grid and the reconciliation table condenses its long basis notes so Expected, Actual, Difference, Status and the resolution inputs all remain in view; no page-level horizontal overflow. No content/state changed between the 1366 and 1024 captures.',
  })
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.waitForTimeout(500)

  await scrollTo(page, '.mig-bills-head', 74)
  await shot(page, {
    id: 'erp-migration-bills-1366',
    title: 'Legacy ERP migration — opening valuation and bill-level liabilities: five dated opening ledger references with party, document, date, signed amount and direction (incl. mapped existing supplier/customer)',
    route: '/migrations',
    notes:
      syntheticNote +
      'Bill-level liabilities shown in Step 2 after reconciliation: 5 opening ledger references that will post as-is — supplier ERP-V-001 LEG-OPEN-SUP-001 ₹12,500.00, customer ERP-C-001 LEG-OPEN-CUST-001 ₹2,400.00, mapped supplier SUP-01 LEG-OPEN-SUP-002 ₹800.00, mapped customer Demo Customer LEG-OPEN-CUST-002 ₹300.00 (2026-12-21), and customer LEG-ADV-CUST-001 −₹100.00 (customer advance). Supplier payable ₹13,300.00 · customer receivable ₹2,700.00 · opening valuation ₹2,415.00. These are informational report evidence only: no payment, allocation, credit note or cash movement is created. Duplicate bill references and bills dated after the as-of date are blocking checks in the service/tests.',
  })

  // Step 3 before the backup: approval is blocked by PRE_MIGRATION_BACKUP_REQUIRED.
  await page.getByTestId('mig-continue-backup').click()
  await page.getByTestId('mig-step-3').waitFor()
  await page.waitForTimeout(900)
  const approveDisabledBefore = await page.getByTestId('mig-approve').isDisabled()
  if (!approveDisabledBefore) throw new Error('approve button must be disabled before the pre-migration backup')
  await scrollTo(page, 'section[aria-label="Backup and owner cutover"]', 74)
  await shot(page, {
    id: 'erp-migration-backup-required-1366',
    title: 'Legacy ERP migration — Step 3 cutover gate: explicit no-undo policy, owner-only approval, blocked until a verified pre-migration encrypted backup is recorded',
    route: '/migrations',
    notes:
      syntheticNote +
      'Before the backup: the owner sees the explicit no-undo policy, the PRE_MIGRATION_BACKUP_REQUIRED blocker, the "Pre-migration backup — Required" card and a disabled Approve button. No backup exists yet, so cutover cannot proceed. The backup uses the existing SYS-14 encrypted local backup (Settings → Backup & restore) and is created before approval; approval is atomic, so an interrupted approval rolls back in place.',
  })

  // Create the required pre-migration backup through the real UI button.
  const backupResponse = page.waitForResponse((res) => res.url().endsWith('/backup') && res.request().method() === 'POST')
  await page.getByTestId('mig-backup').click()
  const backup = await backupResponse
  if (backup.status() !== 200) throw new Error(`pre-migration backup failed: ${backup.status()}`)
  await page.locator('.mig-kv').waitFor()
  await page.waitForTimeout(900)
  const kvText = await page.locator('.mig-kv').innerText()
  if (!kvText.includes('backup-pharmacy-manual-') || !kvText.includes('verified')) throw new Error(`backup evidence missing: ${kvText}`)
  await page.locator('#mig-confirm-cutover').check()
  await page.waitForTimeout(250)
  const approveEnabledAfter = await page.getByTestId('mig-approve').isEnabled()
  if (!approveEnabledAfter) throw new Error('approve button must be enabled after backup + confirmation')
  await scrollTo(page, '.mig-cutover-grid', 74)
  await shot(page, {
    id: 'erp-migration-cutover-ready-1366',
    title: 'Legacy ERP migration — cutover ready: verified encrypted pre-migration backup recorded (archive + SHA-256), all gates green, explicit no-undo confirmation checked and owner Approve enabled',
    route: '/migrations',
    notes:
      syntheticNote +
      'After the owner created the required pre-migration backup via POST /api/migrations/:id/backup: the real response recorded a verified backup-pharmacy-manual-*.phb archive (status verified, SHA-256, run id, path) from the configured local backup folder. All blocking issues cleared; the no-undo acknowledgement checkbox is checked and the Approve cutover & post opening records button is enabled. At this point nothing has posted yet — the real approval click is next.',
  })

  // Owner approves the cutover through the real UI button.
  const approvalResponse = page.waitForResponse((res) => res.url().includes('/approve') && res.request().method() === 'POST')
  await page.getByTestId('mig-approve').click()
  const approval = await approvalResponse
  if (approval.status() !== 200) throw new Error(`cutover approval failed: ${approval.status()}`)
  await page.getByTestId('mig-report').waitFor()
  await page.waitForTimeout(1100)
  const reportText = await page.getByTestId('mig-report').innerText()
  if (!reportText.toLowerCase().includes('approved cutover report') || !reportText.includes('₹2,415.00') || !reportText.includes('₹13,300.00')) throw new Error('approved report evidence missing')
  await scrollTo(page, '.mig-report', 70)
  await shot(page, {
    id: 'erp-migration-report-approved-1366',
    title: 'Legacy ERP migration — immutable approved cutover report: status APPROVED, owner + timestamps, source fingerprint, backup, migration & ON-02 audit event ids, matched opening totals',
    route: '/migrations',
    notes:
      syntheticNote +
      'After owner approval returned 200 once (UI-generated idempotency key): the stored approved cutover report is shown. Metadata includes migration id, as-of 2026-12-22, preset, full 64-hex source fingerprint, approver Demo Owner, approved timestamp, the verified pre-migration backup archive, migration audit event id and ON-02 import approval audit event id. The reconciliation table shows all controls Matched with expected = actual and zero unresolved discrepancies; the statement records 6/6 provided controls resolved. The report/CSV are immutable and re-uploading the same source fingerprint is rejected as a duplicate.',
  })

  await scrollTo(page, '.mig-files-table', 120)
  await shot(page, {
    id: 'erp-migration-report-provenance-1366',
    title: 'Legacy ERP migration — approved report provenance: source files with SHA-256 + per-file field mapping, imported opening records, and the explicit no-undo policy',
    route: '/migrations',
    notes:
      syntheticNote +
      'Lower sections of the approved report: source files and field mapping with each file’s SHA-256 and canonical←source column mapping; imported opening records (2 new products, 1 new supplier, 1 new customer, 5 opening lots / 410 base units / ₹2,415.00 valuation, 5 opening balance references), all applied exactly once in the ON-02 transaction; and the explicit no-undo policy (approved cutover immutable; corrections via audited stock/ledger workflows; recovery via the pre-migration backup restore). The CSV download carries the same evidence.',
  })

  const csv = await page.evaluate(async () => {
    const list = await fetch('/api/migrations?limit=5').then((response) => response.json())
    const id = list.items[0].id
    const response = await fetch(`/api/migrations/${id}/report?format=csv`)
    return { status: response.status, text: await response.text() }
  })
  if (csv.status !== 200 || !csv.text.includes('Status,APPROVED') || !csv.text.includes('2415.00') || !csv.text.includes('No-undo policy')) throw new Error('CSV report download did not contain approved evidence')

  await scrollTo(page, '.mig-history-table', 150)
  await shot(page, {
    id: 'erp-migration-history-1366',
    title: 'Legacy ERP migration — history: approved cutover with preserved source fingerprint, as-of date, file/row counts and reconciled opening totals',
    route: '/migrations',
    notes:
      syntheticNote +
      'Migration history after the approved cutover: one approved migration (staged dry runs would remain listed separately). The row keeps the preset, as-of date, source label, created/approved timestamps, file/row counts, source fingerprint prefix and reconciled opening totals (₹2,415.00 stock · ₹2,700.00 customer dues · ₹13,300.00 supplier dues), with a View report action. Re-uploading the same files is rejected as DUPLICATE_SOURCE_DOCUMENT; the approved cutover cannot be cancelled or edited.',
  })

  if (pageErrors.length > 0) errors.push(...pageErrors)
} finally {
  await context.close()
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
