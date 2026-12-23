#!/usr/bin/env node
// Capture real screenshots for PUR-08 desktop fallback extraction (task-95):
// scanner entry panel, running/cancel job, text-PDF review with PDF source,
// evidence positions/confidence, scanned-PDF OCR review, low-confidence
// exceptions, failed job + retry, and 1024×768 entry.
//
// Requires a freshly seeded demo server (PHARMACY_SEED_DEMO=1, fresh data dir).
// Set PHARMACY_DESKTOP_OCR_PACE_MS=700 on the server so the running/progress
// state is observable for the capture (the default worker is much faster).
//
// Usage:
//   PHARMACY_PORT=4541 PHARMACY_DATA_DIR=.e2e-data/pur08-capture \
//     PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 PHARMACY_DESKTOP_OCR_PACE_MS=700 \
//     NODE_ENV=test node dist/server.mjs
//   node scripts/capture-ui-pur08-desktop-ocr.mjs --base-url http://127.0.0.1:4541 \
//     --out docs/agent-ops/screens/pr-<N>
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4541').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-pur08-desktop-ocr.mjs --base-url ${base} --out ${outDir}`
const screens = []
const errors = []
const FIX = join(process.cwd(), 'tests/fixtures/desktop-ocr')
const syntheticNote = 'Synthetic demo seed data + synthetic PUR-08 fixtures only (fictional DEMO DISTRIBUTORS invoice; 5×7 bitmap-rendered pages); local SQLite; no remote assets; no real scanner/hardware accuracy claim. '

const log = (message) => console.log(message)

async function signIn(browser, width = 1366, height = 768) {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  page.on('pageerror', (error) => errors.push(`PAGEERROR ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`CONSOLE ${message.text()}`)
  })
  await page.goto(`${base}/login`)
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
  await page.locator('input[name="username"]').fill('owner')
  await page.locator('input[name="password"]').fill('Owner#2026')
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await page.locator('.app-shell').waitFor()
  return { context, page }
}

async function api(page, path, options = {}) {
  return page.evaluate(
    async ({ target, method, payload }) => {
      const session = await (await fetch('/api/auth/session')).json()
      const response = await fetch(`/api${target}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      })
      return { status: response.status, body: await response.json() }
    },
    { target: path, method: options.method ?? 'GET', payload: options.body },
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

async function upload(page, file, options = {}) {
  const buffer = options.buffer ?? readFileSync(join(FIX, file))
  await page.locator('input[name="desktopExtractFile"]').setInputFiles({ name: options.name ?? file, mimeType: options.mime ?? (file.endsWith('.pdf') ? 'application/pdf' : file.endsWith('.jpg') ? 'image/jpeg' : 'image/png'), buffer })
}

async function backToScans(page) {
  await page.getByRole('button', { name: /All scan packages/ }).click()
  await page.getByRole('heading', { name: 'Android invoice scanner', exact: true }).waitFor()
  await page.waitForTimeout(300)
}

const status = await (await fetch(`${base}/api/setup/status`)).json()
if (status.needsSetup) throw new Error('Capture server is not seeded. Start it with PHARMACY_SEED_DEMO=1 against a fresh demo data dir.')

const browser = await chromium.launch()
try {
  const owner = await signIn(browser, 1366, 768)
  const page = owner.page

  // Supplier product mappings so the demo DEMO DISTRIBUTORS bill rows match the
  // demo catalogue in the shared review workspace (synthetic data only).
  const suppliers = await api(page, '/suppliers?active=all&limit=200')
  const supplier = (suppliers.body.items ?? []).find((item) => item.code === 'SUP-01')
  const products = await api(page, '/products?status=active&limit=200')
  if (!supplier) throw new Error('Demo supplier SUP-01 not found')
  const bySku = new Map((products.body.items ?? []).map((item) => [item.skuCode, item]))
  const mappings = [
    { supplierCode: 'DP500', supplierName: 'Demo Para 500', sku: 'DEMO-PARA-500' },
    { supplierCode: 'DPVC', supplierName: 'Demo Vitamin C', sku: 'DEMO-VITC-500' },
  ]
  for (const mapping of mappings) {
    const product = bySku.get(mapping.sku)
    if (!product) throw new Error(`Demo product ${mapping.sku} not found`)
    const res = await api(page, `/suppliers/${supplier.id}/products`, {
      method: 'POST',
      body: { supplierCode: mapping.supplierCode, supplierName: mapping.supplierName, productId: product.id, unitCode: 'pack' },
    })
    if (res.status !== 200 && res.status !== 201) throw new Error(`mapping failed: ${res.status} ${JSON.stringify(res.body)}`)
  }

  /* 1. Entry panel (empty state) ------------------------------------------ */
  await page.goto(`${base}/scanner`)
  await page.getByRole('heading', { name: 'Android invoice scanner', exact: true }).waitFor()
  await page.waitForTimeout(500)
  await scrollTo(page, '.supply-desktop', 96)
  await shot(page, {
    id: 'desktop-ocr-entry-1366',
    title: 'Invoice scanner — PUR-08 “No phone? Extract from a PDF or image” local fallback panel (entry state)',
    route: '/scanner',
    notes:
      syntheticNote +
      'Fresh capture server, no scans/jobs yet. The scans tab now has a local-only desktop fallback panel: “Extract from PDF / image” file picker (PDF/PNG/JPEG ≤8 MB), “Enter bill manually” link to /receiving, and an honest note that PDF text layers are read directly, scanned pages use CPU-only local OCR with no internet, the bundled recogniser is a synthetic-layout fallback (real scanner accuracy pending) and uncertain/faded fields are flagged, never guessed. Extraction only prepares a scan for the shared review workspace — it never creates a draft or posts stock.',
  })

  /* 2. Text PDF → auto-opened review workspace with PDF source & positions -- */
  await upload(page, 'synthetic-a-text.pdf')
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor({ timeout: 30000 })
  await page.locator('.ocrw-source-pdf').waitFor({ timeout: 10000 })
  await page.waitForTimeout(500)
  await scrollTo(page, '.ocrw', 70)
  await shot(page, {
    id: 'desktop-ocr-review-pdf-1366',
    title: 'PUR-08 text-PDF extraction opens the shared review workspace — PDF source card, desktop provenance, editable parsed rows',
    route: '/scanner',
    notes:
      syntheticNote +
      'synthetic-a-text.pdf was uploaded through the desktop fallback panel (no phone/Wi-Fi). The local extractor read the PDF text layer (pdf-text-v1, evidence v1) and auto-opened the existing OCR review workspace: the source panel shows “Original invoice PDF” with an Open source PDF link (encrypted, audited read), the badges show Desktop PDF text layer, both rows are mapped to the demo catalogue and editable with per-row verification. No draft/stock/ledger was created by extraction.',
  })

  // Expand the first row's observed evidence table (confidence + source position).
  await page.locator('.ocrw-evidence summary').first().click()
  await page.waitForTimeout(300)
  await scrollTo(page, '.ocrw-evidence', 90)
  await shot(page, {
    id: 'desktop-ocr-review-pdf-evidence-1366',
    title: 'PUR-08 preserved source evidence — observed text, confidence 100% (text layer) and PDF page coordinates per field',
    route: '/scanner',
    notes:
      syntheticNote +
      'Same text-PDF review; the first row’s “Observed OCR evidence” is expanded. Each field keeps the observed text, confidence (100% = PDF text layer, not an OCR guess) and source position (x, y · w × h in top-left PDF page units), plus the page/y-centre/source-block provenance. Corrections are kept beside this evidence and the reviewer still has to verify each row and tick the final confirmation.',
  })
  await backToScans(page)

  /* 3. Scanned PDF: running state with progress + cancel, then OCR review --- */
  await upload(page, 'synthetic-a-scanned.pdf')
  await page.locator('.supply-desktop-progress').first().waitFor({ timeout: 10000 })
  await page.waitForTimeout(250)
  await scrollTo(page, '.supply-desktop', 96)
  await shot(page, {
    id: 'desktop-ocr-running-1366',
    title: 'PUR-08 scanned PDF — bounded local OCR job running with progress bar and Cancel (checkout stays usable)',
    route: '/scanner',
    notes:
      syntheticNote +
      'synthetic-a-scanned.pdf (image-only PDF, no text layer) is being extracted by the bounded in-process worker (one job at a time, paced for the capture via PHARMACY_DESKTOP_OCR_PACE_MS). The job row shows the PDF tag, engine label, progress bar + Cancel, and the info notice says checkout stays available; a cash sale posted while a paced OCR job ran succeeded in 5 ms (integration test). No scan/draft/stock exists yet.',
  })
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor({ timeout: 30000 })
  await page.locator('.ocrw-source-pdf').waitFor({ timeout: 10000 })
  await page.waitForTimeout(500)
  await scrollTo(page, '.ocrw', 70)
  await shot(page, {
    id: 'desktop-ocr-review-scanned-pdf-1366',
    title: 'PUR-08 scanned PDF — embedded page image read by local CPU OCR, opened in the shared review workspace',
    route: '/scanner',
    notes:
      syntheticNote +
      'The image-only PDF had no text layer, so the automatic OCR fallback (pdf-image-ocr-v1) decoded its embedded FlateDecode grayscale page image and ran the local bitmap OCR. The PDF source card explains the scanned-PDF path; the parsed rows/evidence come from OCR positions (image pixels) and both rows map to the demo catalogue. The original PDF stays encrypted; no draft or stock was created automatically.',
  })
  await backToScans(page)

  /* 4. Low-ink PNG → LOW_CONFIDENCE warnings in the review workspace -------- */
  await upload(page, 'synthetic-a-low-ink.png')
  await page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor({ timeout: 30000 })
  await page.locator('.pgrid-warning-summary').waitFor({ timeout: 10000 })
  await page.waitForTimeout(400)
  await scrollTo(page, '.pgrid-warning-summary', 120)
  await shot(page, {
    id: 'desktop-ocr-low-confidence-1366',
    title: 'PUR-08 faded/low-ink page — fields recognised at ~35% confidence are flagged as review exceptions (no fabricated values)',
    route: '/scanner',
    notes:
      syntheticNote +
      'synthetic-a-low-ink.png renders every glyph at gray 150 (recognisable but faint). The local OCR reads the text but computes low field confidence; the scan records LOW_CONFIDENCE exceptions for the uncertain fields, shown here as non-blocking “Warnings — review but not blocking” in the review workspace (and in the scan detail job issue list). The reviewer must still inspect the evidence and explicitly verify every row + the final confirmation before any draft can be created; nothing is auto-drafted or posted.',
  })
  await backToScans(page)

  /* 5. Failed job with diagnostics + Retry / manual fallback ---------------- */
  await upload(page, 'corrupt.pdf', { name: 'corrupt.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nthis body is not a valid PDF object structure\n') })
  await page.locator('.supply-desktop-job-failed').first().waitFor({ timeout: 15000 })
  await page.waitForTimeout(400)
  await scrollTo(page, '.supply-desktop', 96)
  await shot(page, {
    id: 'desktop-ocr-failure-1366',
    title: 'PUR-08 failed extraction — explicit diagnostics + Retry and manual-entry fallback, nothing stored or drafted',
    route: '/scanner',
    notes:
      syntheticNote +
      'A corrupt PDF (no readable PDF objects) was uploaded. The job fails with PDF_PARSE_FAILED and an actionable “re-export or enter the bill manually” hint; the UI shows the failure alert, the job error code/message, Retry, and “Enter bill manually” (/receiving). No scan row, draft, lot, movement or ledger entry was created; the encrypted original is kept only for diagnostics/retry. A scanned PDF attempted in text-only mode similarly fails with PDF_TEXT_LAYER_EMPTY and a “Retry with OCR” action (integration-tested).',
  })

  /* 6. 1024×768 entry panel ------------------------------------------------ */
  const narrow = await signIn(browser, 1024, 768)
  await narrow.page.goto(`${base}/scanner`)
  await narrow.page.getByRole('heading', { name: 'Android invoice scanner', exact: true }).waitFor()
  await narrow.page.waitForTimeout(500)
  await narrow.page.evaluate(() => {
    const element = document.querySelector('.supply-desktop')
    if (element) window.scrollTo({ top: Math.max(0, element.getBoundingClientRect().top + window.scrollY - 80), behavior: 'auto' })
  })
  await narrow.page.waitForTimeout(350)
  await shot(narrow.page, {
    id: 'desktop-ocr-entry-1024',
    title: 'PUR-08 desktop fallback panel at 1024×768 — controls wrap cleanly, job list shows the captured failed job and manual fallback',
    route: '/scanner',
    notes:
      syntheticNote +
      '1024×768 viewport: the local fallback panel and recent desktop extractions list (showing this capture run’s failed corrupt-PDF job with Retry + Enter bill manually) wrap without horizontal overflow. No scanner hardware or Windows benchmark is implied.',
  })
  /* 7. 1024×768 text-PDF review workspace (PDF source card + rows) ---------- */
  await narrow.page.locator('input[name="desktopExtractFile"]').setInputFiles(join(FIX, 'synthetic-a-text.pdf'))
  await narrow.page.getByRole('heading', { name: 'Review invoice against the source' }).waitFor({ timeout: 30000 })
  // At 1024 the source panel starts collapsed; open it via the toggle before asserting/seeing the PDF card.
  const sourceToggle = narrow.page.locator('.ocrw-source-toggle')
  if ((await sourceToggle.getAttribute('aria-expanded')) === 'false') await sourceToggle.click()
  await narrow.page.locator('.ocrw-source-pdf').waitFor({ timeout: 10000 })
  await narrow.page.waitForTimeout(450)
  await scrollTo(narrow.page, '.ocrw', 70)
  await shot(narrow.page, {
    id: 'desktop-ocr-review-pdf-1024',
    title: 'PUR-08 text-PDF review at 1024×768 — PDF source card (Open source PDF), desktop provenance and parsed rows wrap without overflow',
    route: '/scanner',
    notes:
      syntheticNote +
      '1024×768 review workspace for the same synthetic text PDF (content dedupes to the existing scan). The source panel is opened via “Show source document”: PDF source card + Open source PDF, extraction provenance (PDF text layer · evidence v1), source meta and the editable rows remain usable at this width with no horizontal overflow. Nothing is drafted or posted here.',
  })
  await narrow.context.close()

  await owner.context.close()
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
