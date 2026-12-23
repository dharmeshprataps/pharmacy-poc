#!/usr/bin/env node
// Capture real SYS-12 (#82) printing & scanner screenshots at a freshly seeded demo.
// Self-contained: starts its own built server on a temp data dir, seeds synthetic docs
// through the real API, drives the real UI with Playwright, writes screens.json.
//   node scripts/build... (npm run build first)
//   node scripts/capture-ui-sys12-print.mjs --out docs/agent-ops/screens/pr-N [--port 4399]
// Optional: --base-url http://127.0.0.1:PORT to reuse an existing seeded server.
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const outDir = arg('out', '/tmp/sys12-screens')
const port = Number(arg('port', '4399'))
const spawnServer = !arg('base-url', '')
const base = (arg('base-url', `http://127.0.0.1:${port}`)).replace(/\/$/, '')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-sys12-print.mjs --out ${outDir} --port ${port} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server built at the capture head; synthetic demo data; real UI: template edit, physical-mm preview, print/confirm/paper-out/reprint, scanner keyboard-wedge input)`

let child = null
let dataDir = null
async function waitHealth(timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok) return
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('server did not become healthy')
}
if (spawnServer) {
  dataDir = join(process.cwd(), '.data-sys12-capture')
  try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* fresh start */ }
  child = spawn(process.execPath, ['dist/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PHARMACY_PORT: String(port), PHARMACY_HOST: '127.0.0.1', PHARMACY_DATA_DIR: dataDir, PHARMACY_SEED_DEMO: '1', PHARMACY_RESET_DATA: '1', NODE_ENV: 'test' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  await waitHealth()
}

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(450)
  await page.screenshot({ path: join(outDir, `${id}.png`), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', id, viewport)
}

async function scrollToId(testId, offset = -76) {
  await page.waitForTimeout(250)
  await page.evaluate(
    ([id, off]) => {
      const el = document.querySelector(`[data-testid="${id}"]`)
      if (el) {
        el.scrollIntoView({ block: 'start', inline: 'nearest' })
        window.scrollBy(0, off)
      }
    },
    [testId, offset],
  )
  await page.waitForTimeout(300)
}

async function scrollToText(text, offset = -90) {
  await page.waitForTimeout(250)
  await page.evaluate(
    ([t, off]) => {
      const all = Array.from(document.querySelectorAll('h2,h3,section,div'))
      const el = all.find((node) => node.textContent && node.textContent.includes(t) && node.getBoundingClientRect().height < 900)
      if (el) {
        el.scrollIntoView({ block: 'start', inline: 'nearest' })
        window.scrollBy(0, off)
      }
    },
    [text, offset],
  )
  await page.waitForTimeout(300)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor({ timeout: 15000 })
}
async function signOut() {
  await page.locator('.user-chip').click()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
}
async function switchTab(name) {
  await page.getByRole('tab', { name }).click()
  // Each tab starts at the top: never inherit the previous tab's scroll position.
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(350)
}

try {
  await signIn('owner', 'Owner#2026')
  // Seed synthetic documents through the real API (same path the counter / order screens use).
  const seed = await page.evaluate(async () => {
    const session = await (await fetch('/api/auth/session')).json()
    const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken }
    const get = async (path) => (await fetch(`/api${path}`)).json()
    const post = async (path, body) => {
      const res = await fetch(`/api${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
      const data = await res.json()
      if (!res.ok) throw new Error(`POST ${path} → ${res.status}: ${JSON.stringify(data)}`)
      return data
    }
    const products = await get('/products?status=active&limit=50&q=Demo%20Para')
    const para500 = products.items.find((p) => p.skuCode === 'DEMO-PARA-500')
    const para650 = products.items.find((p) => p.skuCode === 'DEMO-PARA-650')
    const customers = await get('/customers?limit=50')
    const demoCustomer = customers.items.find((c) => c.name === 'Demo Customer')
    const q1 = await post('/sales/quote', { items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }] })
    const s1 = await post('/sales', { idempotencyKey: 'capture-sys12-sale-1', items: [{ productId: para500.id, unitCode: 'pack', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: q1.totals.totalPaise, tenderedPaise: q1.totals.totalPaise }] })
    const q2 = await post('/sales/quote', { customerId: demoCustomer.id, items: [{ productId: para650.id, unitCode: 'pack', qtyUnits: 2 }] })
    const s2 = await post('/sales', { idempotencyKey: 'capture-sys12-sale-2', customerId: demoCustomer.id, items: [{ productId: para650.id, unitCode: 'pack', qtyUnits: 2 }], tenders: [{ mode: 'credit', amountPaise: q2.totals.totalPaise }] })
    // Partial receipt against the credit bill → collection statement shows debit + credit rows.
    await post('/payments', { partyType: 'customer', partyId: demoCustomer.id, amountPaise: 1200, mode: 'cash', reference: 'RCPT-SYN-001', idempotencyKey: 'capture-sys12-payment-1' })
    const order = await post('/staff-orders', { idempotencyKey: 'capture-sys12-order-1', source: 'phone', customerName: 'Synthetic Order Customer', customerPhone: '9000000201', consentContact: false, fulfillmentType: 'pickup', lines: [{ productId: para650.id, unitCode: 'pack', qtyUnits: 1 }] })
    return {
      invoiceNo: s1.sale.invoice_no,
      invoiceId: s1.sale.id,
      creditInvoiceNo: s2.sale.invoice_no,
      productId: para500.id,
      barcode: para500.barcode,
      labelCode: `pharmapoc://label/v1/sku/${encodeURIComponent(para500.id)}`,
      orderNo: order.orderNo,
      customerName: 'Demo Customer',
    }
  })
  console.log('seeded', seed)

  await page.goto(`${base}/print`)
  await page.getByRole('heading', { name: 'Printing & scanner', level: 1 }).waitFor()
  await page.getByTestId('print-doc-option').filter({ hasText: seed.invoiceNo }).waitFor()

  /* 1. Templates list (built-in printer/paper profiles). */
  await switchTab(/Templates & paper/)
  await page.getByTestId('print-template-table').waitFor()
  await page.evaluate(() => window.scrollTo(0, 120))
  await shot(
    'print-templates-1366',
    'Printing & scanner — built-in printer/paper templates (58/80 mm receipt, A4/PDF, stockist 10×12/10×6)',
    '/print',
    '1366x768',
    'Owner view of the “Templates & paper” tab: built-in templates for every document type/paper (counts, margins T/R/B/L, columns, default) with Edit/preview; New template only for print.manage (owner). Real seeded demo, synthetic data; scroll position at the template table.',
  )

  /* 2. New-template editor: 10×6 invoice, 2 copies, 5 mm margins, fewer columns, live physical-mm preview. */
  await page.getByTestId('new-template-button').click()
  await page.getByTestId('print-template-editor').waitFor()
  await page.locator('input[name="templateName"]').fill('Owner trial — stockist invoice 10×6 (2 copies)')
  await page.locator('select[name="templateDocType"]').selectOption('invoice')
  await page.locator('select[name="templatePaper"]').selectOption('stockist_10x6')
  await page.locator('input[name="templateCopies"]').fill('2')
  for (const name of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']) await page.locator(`input[name="${name}"]`).fill('5')
  await page.locator('input[name="column-expiry"]').uncheck()
  await page.locator('input[name="column-mrp"]').uncheck()
  await page.locator('input[name="templatePrinterName"]').fill('TVS RP 3230 — counter (trial)')
  await page.getByTestId('template-preview-frame').waitFor()
  await page.waitForTimeout(600)
  await scrollToId('print-template-editor')
  await page.evaluate(() => window.scrollBy(0, 60))
  await shot(
    'print-template-editor-1366',
    'Printing & scanner — editing a custom stockist 10×6 invoice template with live physical-mm preview',
    '/print',
    '1366x768',
    'Owner creates “Owner trial — stockist invoice 10×6 (2 copies)”: paper 10 × 6 in (254 × 152 mm), copies 2, 5 mm margins, Expiry/MRP columns removed, printer hint “TVS RP 3230 — counter (trial)”. The right-hand preview is the same HTML that would be sent to the print dialog, with a 10 mm ruler scale; it shows 2 copy sheets and the reduced column set.',
  )
  // Save the custom template so it appears in the list and the print template picker.
  await page.getByTestId('save-template-button').click()
  await page.locator('.alert').filter({ hasText: 'created' }).waitFor()
  await page.waitForTimeout(500)
  await page.evaluate(() => window.scrollTo(0, 100))
  await shot(
    'print-templates-saved-1366',
    'Printing & scanner — custom 10×6 template saved alongside the built-ins',
    '/print',
    '1366x768',
    'After saving: notice “Template “Owner trial — stockist invoice 10×6 (2 copies)” created.” The template list now includes the custom 10×6 invoice template next to the built-ins; built-ins cannot be deleted, custom templates can. The saved template becomes selectable in Print & reprint.',
  )

  /* 3. Print & reprint: default invoice 10×12 template, 2 copies, physical-mm preview. */
  await switchTab(/Print & reprint/)
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo }).click()
  await page.getByTestId('print-preview-frame').waitFor()
  await page.waitForTimeout(700)
  await scrollToId('print-job-panel')
  await shot(
    'print-invoice-preview-1366',
    'Printing & scanner — stockist tax invoice 10×12 physical-mm preview (2 copies: original + office copy)',
    '/print',
    '1366x768',
    `Walk-in invoice ${seed.invoiceNo} (Demo Para 500 pack) selected with the built-in stockist 10×12 template: 254 × 305 mm page, 6 mm margins, 2 copies, columns #/item/batch/expiry/qty/free/rate/disc/GST/amount, batch + expiry, grand total and amount in words. Preview is the exact printable HTML at CSS 96 dpi with a 10 mm ruler; printing has not been attempted yet.`,
  )

  /* 4. Print original → browser dialog opened (attempted) → staff confirm. */
  await page.getByTestId('print-original-button').click()
  await page.getByTestId('print-confirm-box').waitFor()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Dialog opened' }).waitFor()
  await scrollToId('print-confirm-box', -140)
  await shot(
    'print-attempt-dialog-1366',
    'Printing & scanner — original printed, dialog opened: staff confirm whether paper came out',
    '/print',
    '1366x768',
    `Attempt #1 prepared for ${seed.invoiceNo}; the hidden print frame called window.print() and the attempt is recorded “Dialog opened — confirm”. The page states the browser limit: it cannot observe paper-out/cancel — staff click “It printed” or “Printer error or paper out”. No sale/stock/ledger change.`,
  )
  await page.getByTestId('print-confirmed-button').click()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Confirmed printed' }).waitFor()
  await page.waitForTimeout(400)
  await scrollToText('Attempts for this document', -110)
  await shot(
    'print-confirmed-1366',
    'Printing & scanner — attempt #1 confirmed printed; per-document attempt history',
    '/print',
    '1366x768',
    `Staff confirmed the original paper copy. Attempt #1 shows “Confirmed printed” with template/paper/copies, time and actor; the invoice number and total are unchanged and no re-billing occurred. The attempt is mirrored into the append-only print_events log (kind invoice) and audit_events.`,
  )

  /* 5. Reprint with reason → paper out → reprint after fix → confirm. */
  await page.locator('input[name="printReprintReason"]').fill('Customer lost the first copy')
  await page.getByTestId('reprint-original-button').click()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Attempt #2' }).waitFor()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Dialog opened' }).waitFor()
  await page.getByTestId('print-failed-button').click()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Failed / paper out' }).waitFor()
  await page.waitForTimeout(500)
  await scrollToId('print-confirm-box', -140)
  await shot(
    'print-paper-out-1366',
    'Printing & scanner — reprint #2 marked failed / paper out: invoice unchanged, reprint prefilled',
    '/print',
    '1366x768',
    'Reprint attempt #2 (reason “Customer lost the first copy”) is marked “Printer error or paper out” (failure “Printer offline / paper out”). The alert says the invoice is unchanged; the reprint reason is prefilled “Printer offline / paper out” and the primary button becomes “Reprint original after printer fix”. No new invoice/sale/stock movement was created.',
  )
  await page.locator('input[name="printReprintReason"]').fill('Printer fixed — reprint original')
  await page.getByTestId('reprint-original-button').click()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Attempt #3' }).waitFor()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Dialog opened' }).waitFor()
  await page.getByTestId('print-confirmed-button').click()
  await page.getByTestId('print-confirm-box').filter({ hasText: 'Confirmed printed' }).waitFor()
  await page.waitForTimeout(500)
  await scrollToText('Attempts for this document', -110)
  await shot(
    'print-reprint-confirmed-1366',
    'Printing & scanner — paper-out recovery: attempt #3 reprint of the same original invoice confirmed',
    '/print',
    '1366x768',
    `After the printer fix: attempt #3 “Reprint original” (reprint of original print attempt #1) is confirmed printed. The per-document table lists 3 attempts for ${seed.invoiceNo}: #1 Print confirmed, #2 Reprint failed/paper-out, #3 Reprint confirmed — same invoice number, same totals, same original snapshot (template snapshot retained), zero new sales/stock/ledger rows.`,
  )

  /* 6. History tab (all attempts; newest first). */
  await switchTab(/Print history/)
  await page.getByTestId('print-history-table').waitFor()
  await page.evaluate(() => window.scrollTo(0, 90))
  await shot(
    'print-history-1366',
    'Printing & scanner — print attempt history with template, paper, copies, actor, status and reprint reasons',
    '/print',
    '1366x768',
    `History tab lists all print/reprint attempts (newest first) with document, template/paper, copies, action, status, actor, reason/failure and “Open to reprint”. Includes the 3 invoice attempts and the earlier paper-out failure; “Open to reprint” loads the document back into Print & reprint. Header note states the browser-dialog limit.`,
  )

  /* 7. Challan, sale order, collection statement previews. */
  await switchTab(/Print & reprint/)
  await page.locator('select[name="printDocumentType"]').selectOption('challan')
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo }).click()
  await page.getByTestId('print-preview-frame').waitFor()
  await page.waitForTimeout(800)
  await scrollToId('print-job-panel')
  await shot(
    'print-challan-1366',
    'Printing & scanner — delivery challan (10×12) against the original invoice: goods movement only, no amounts',
    '/print',
    '1366x768',
    `Delivery challan for invoice ${seed.invoiceNo} from the same immutable sale snapshot: “DELIVERY CHALLAN · NOT A TAX INVOICE”, against-invoice reference, party, batch/expiry/qty columns only (no rates, totals or amount in words), receiver signature line and the note that no second stock/tax/ledger posting happens.`,
  )

  await page.locator('select[name="printDocumentType"]').selectOption('order')
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.orderNo }).click()
  await page.getByTestId('print-preview-frame').waitFor()
  await page.waitForTimeout(800)
  await scrollToId('print-job-panel')
  await shot(
    'print-order-1366',
    'Printing & scanner — sale order (10×12) from the customer order view: items, paid/free columns, pickup details',
    '/print',
    '1366x768',
    `Sale order ${seed.orderNo} from the existing staff-order view: SALE ORDER · NOT A TAX INVOICE, order/date/status/source, customer, items with Qty/Free columns, “Fulfilment: pickup at the shop” line and the note that prices/tax/stock are confirmed at billing. No rates or totals are invented on the order.`,
  )

  await page.locator('select[name="printDocumentType"]').selectOption('collection_statement')
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.customerName }).first().click()
  await page.getByTestId('print-preview-frame').waitFor()
  await page.waitForTimeout(800)
  await scrollToId('print-job-panel')
  await shot(
    'print-collection-statement-1366',
    'Printing & scanner — party collection statement (10×12) from the customer ledger: invoice debit, receipt credit, running balance',
    '/print',
    '1366x768',
    `Collection statement for Demo Customer from the party ledger: debit invoice ${seed.creditInvoiceNo}, credit receipt RCPT-SYN-001 (partial ₹12.00), running balance, closing balance/outstanding, statement no. and “as on” date. Ledger-gated: only owner/pharmacist/accountant (ledger.read) can print it; the cashier does not see this document type.`,
  )

  /* 8. Scanner: keyboard-wedge barcode hit, unknown recovery, manual search, SKU label with lot confirmation. */
  await switchTab(/Scanner/)
  const scanInput = page.getByTestId('scanner-input')
  await scanInput.waitFor()
  await scanInput.focus()
  await page.keyboard.type(seed.barcode, { delay: 4 })
  await page.keyboard.press('Enter')
  await page.getByTestId('scanner-result').filter({ has: page.locator('[data-result-kind="product"]') }).waitFor().catch(() => {})
  await page.getByTestId('scanner-result').filter({ hasText: 'Barcode matched one product' }).waitFor()
  await scrollToId('scanner-panel')
  await shot(
    'print-scanner-barcode-1366',
    'Printing & scanner — keyboard-wedge barcode scan: exact match, focused input retained',
    '/print',
    '1366x768',
    `Owner/owner-scanner test: wedge-style typing of manufacturer barcode ${seed.barcode} (Demo Para 500) into the focused “Scan barcode or label” box. The server resolves the EXACT barcode to one product variant (Demo Para 500 · 500 mg · Strip of 10 tablets) with a “confirm the pack” message; nothing is billed or reserved by the lookup. Recent scans panel lists the resolution from the audit trail.`,
  )

  await page.keyboard.type('NOT-A-REAL-CODE-999', { delay: 4 })
  await page.keyboard.press('Enter')
  await page.getByTestId('scanner-recovery').waitFor()
  await page.waitForTimeout(500)
  await scrollToId('scanner-panel')
  await shot(
    'print-scanner-unknown-1366',
    'Printing & scanner — unknown code recovery: nothing selected, scan again or search by name',
    '/print',
    '1366x768',
    'Unknown code NOT-A-REAL-CODE-999: explicit “Unknown code — nothing was selected” panel with the scanned code, the server’s plain recovery message, action buttons “Scan again” and “Search by name instead”, and an audited scan.code.unknown event. No product was silently chosen; the scan input keeps focus for a retry.',
  )

  await page.getByTestId('scanner-search-by-name').click()
  await page.getByTestId('scanner-manual-input').fill('Demo Para 650')
  await page.getByTestId('scanner-manual-submit').click()
  await page.getByTestId('scanner-manual-result').first().waitFor()
  await page.getByTestId('scanner-choose-manual').first().click()
  await page.waitForTimeout(400)
  await scrollToText('Recovery: search by product name or SKU', -60)
  await page.evaluate(() => window.scrollBy(0, 240))
  await page.waitForTimeout(350)
  await shot(
    'print-scanner-manual-search-1366',
    'Printing & scanner — unknown-code recovery by manual product search and explicit selection',
    '/print',
    '1366x768',
    'Recovery path after an unknown code: the operator searches “Demo Para 650”, sees matching products (name, strength, SKU, pack, barcode) and explicitly selects one — the page confirms the selection and reminds that pack/batch must be confirmed and billed from Counter billing. Scanning/selection never creates a sale, stock movement or reservation.',
  )

  await page.getByTestId('scanner-scan-again').click()
  await page.keyboard.type(seed.labelCode, { delay: 2 })
  await page.keyboard.press('Enter')
  await page.getByTestId('scanner-lot-candidates').waitFor()
  await page.waitForTimeout(500)
  await scrollToId('scanner-panel')
  await shot(
    'print-scanner-sku-label-1366',
    'Printing & scanner — internal SKU label resolves to the product only; candidate lots need physical confirmation',
    '/print',
    '1366x768',
    'Canonical internal SKU label payload pharmapoc://label/v1/sku/<productId> is resolved through the existing INV-07 label resolver: SKU label → product-level only (candidate lots listed with batch/expiry/MRP/saleable; the label does not select a lot). Manufacturer barcodes are never treated as labels and vice versa. Labelled “SKU label” and audited.',
  )

  await page.waitForTimeout(500)
  await scrollToId('scanner-history-panel')
  await shot(
    'print-scanner-history-1366',
    'Printing & scanner — recent scans (audit trail recovery aid): barcode, unknown, manual selection and label',
    '/print',
    '1366x768',
    'Recent scans panel built from audit_events (scan.code.resolved / scan.code.unknown): barcode hit, unknown NOT-A-REAL-CODE-999, SKU label entry and actor. This is a recovery aid only — not a sale, stock or label print record; all scanner actions at 1024/1366 remain read-only.',
  )

  /* 9. 1024×768: physical preview layout fits, keyboard actions work. */
  await page.setViewportSize({ width: 1024, height: 768 })
  await switchTab(/Print & reprint/)
  await page.getByTestId('print-doc-list').getByRole('option').filter({ hasText: seed.invoiceNo }).click()
  await page.getByTestId('print-preview-frame').waitFor()
  await page.waitForTimeout(800)
  await scrollToId('print-job-panel')
  await shot(
    'print-print-1024',
    'Printing & scanner at 1024×768 — stockist invoice preview, print/reprint actions and attempt history fit',
    '/print',
    '1024x768',
    'Pilot minimum 1024×768 viewport: the print layout collapses to one column (print controls, document list, reprint/confirm panel, attempt history, then the physical-mm preview) with no horizontal page overflow. The same invoice and default 10×12 template are selected; print/reprint/confirm controls are keyboard reachable.',
  )
  await switchTab(/Scanner/)
  await page.getByTestId('scanner-input').focus()
  await page.keyboard.type(seed.barcode, { delay: 4 })
  await page.keyboard.press('Enter')
  await page.getByTestId('scanner-result').filter({ hasText: 'Barcode matched one product' }).waitFor()
  await page.waitForTimeout(400)
  await scrollToId('scanner-panel')
  await shot(
    'print-scanner-1024',
    'Printing & scanner at 1024×768 — keyboard-wedge scanner panel and focused scan input',
    '/print',
    '1024x768',
    'At 1024×768 the scanner panel fits in a single column with no horizontal overflow; the Scan barcode or label input has focus and the exact-barcode result card is readable (product, SKU, pack, barcode, confirmation message, Scan next code).',
  )

  /* 10. Cashier RBAC: templates read-only, collection statement not offered. */
  // Always reset the viewport back to 1366×768 before the remaining 1366 screens (never capture a 1366 id at 1024).
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.waitForTimeout(250)
  await signOut()
  await signIn('cashier', 'Cashier#2026')
  await page.goto(`${base}/print`)
  await page.getByRole('heading', { name: 'Printing & scanner', level: 1 }).waitFor()
  await page.evaluate(() => window.scrollTo(0, 0))
  await switchTab(/Templates & paper/)
  await page.getByTestId('print-template-table').waitFor()
  await page.evaluate(() => window.scrollTo(0, 90))
  await shot(
    'print-cashier-readonly-1366',
    'Printing & scanner — cashier role: templates read-only, no new/delete; collection statement not offered',
    '/print',
    '1366x768',
    'Cashier (print.use + sale.reprint, no print.manage/ledger.read): the Templates tab shows the read-only note, no “New template” button and no delete actions; opening a template shows a disabled Save button. In Print & reprint the Document type list omits the ledger-gated collection statement. Server-side checks enforce the same gates (403).',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n', 'utf-8')
  console.log(`wrote ${screens.length} screens + screens.json to ${outDir}`)
} finally {
  await browser.close()
  if (child) {
    child.kill('SIGTERM')
    if (dataDir) {
      try {
        rmSync(dataDir, { recursive: true, force: true })
      } catch {
        /* best effort cleanup */
      }
    }
  }
}
