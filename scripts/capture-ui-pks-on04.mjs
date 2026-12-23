#!/usr/bin/env node
// Capture synthetic-data screens for ON-04 (#145) PKS backup read-only preflight + reconciled dry run.
//
// Usage:
//   npm run build
//   node scripts/capture-ui-pks-on04.mjs --out docs/agent-ops/screens/pr-<N>
//
// Starts an isolated seeded trial server (fresh data dir under the OS temp dir, reset allowed),
// logs in as owner, uses only the committed synthetic ZIP fixture (tests/fixtures/pks-dbf/synthetic-backup.zip)
// and never opens the owner's actual backup. No raw PKS rows are displayed; all fixture names/IDs are fictional.
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
const syntheticSource = 'tests/fixtures/pks-dbf/synthetic-backup.zip'
const evidence = `npm run build && node scripts/capture-ui-pks-on04.mjs --out ${outDir}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
mkdirSync(outDir, { recursive: true })
// Use the OS temp dir so the documented capture command works from a pristine checkout (no `.tmp/` required).
// Include `.data` in the temp dir name so the server's demo-reset guard accepts it on every OS (macOS tmpdir is /var/folders/…).
const trialDir = mkdtempSync(join(tmpdir(), 'pharmacy-capture-pks-on04-.data-'))
const screens = []

async function freePort() {
  return await new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      const p = typeof a === 'object' && a ? a.port : 0
      s.close(() => res(p))
    })
  })
}

async function main() {
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['dist/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PHARMACY_PORT: String(port), PHARMACY_HOST: '127.0.0.1', PHARMACY_DATA_DIR: trialDir, PHARMACY_SEED_DEMO: '1', PHARMACY_RESET_DATA: '1', NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout?.on('data', (c) => { log += String(c) })
  child.stderr?.on('data', (c) => { log += String(c) })
  let browser
  try {
    const deadline = Date.now() + 90000
    let healthy = false
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`trial server exited early: ${log.slice(-600)}`)
      try {
        const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })
        if (r.ok) { healthy = true; break }
      } catch { /* starting */ }
      await sleep(80)
    }
    if (!healthy) throw new Error('trial server did not become healthy')
    browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
    page.on('pageerror', (e) => console.error('PAGEERROR', e.message))

    async function shot({ id, title, route, notes, viewport = '1366x768' }) {
      await page.waitForTimeout(350)
      await page.screenshot({ path: join(outDir, `${id}.png`), fullPage: false, animations: 'disabled' })
      screens.push({ id, title, route, viewport, image: `${id}.png`, capturedAt: new Date().toISOString(), evidence, notes })
      console.log(`captured ${id}.png`)
    }
    async function scrollTo(selector, offset = 90) {
      await page.locator(selector).first().scrollIntoViewIfNeeded()
      await page.evaluate((y) => window.scrollBy(0, -y), offset)
      await page.waitForTimeout(250)
    }

    await page.goto(`${base}/login`)
    await page.locator('input[name="username"]').fill('owner')
    await page.locator('input[name="password"]').fill('Owner#2026')
    await page.getByRole('button', { name: /Sign in to workspace/ }).click()
    await page.locator('.app-shell').waitFor({ timeout: 20000 })
    await page.goto(`${base}/migrations`)
    await page.locator('[data-testid="pks-preflight-panel"]').waitFor({ timeout: 20000 })
    await page.getByLabel(/PKS backup path/).fill(syntheticSource)
    await page.waitForTimeout(300)

    // 1. Entry point: normal /migrations page + ON-04 panel on synthetic backup path (no run yet).
    await scrollTo('[data-testid="pks-preflight-panel"]', 86)
    await shot({ id: 'pks-preflight-entry-1366', title: 'ERP migration entry — PKS read-only preflight panel (synthetic backup path)', route: '/migrations', notes: 'Normal ON-03 /migrations entry with the ON-04 PKS panel. Local synthetic ZIP path; read-only/dry-run-only preamble; no actual backup used.' })

    // 2. Read-only preflight only: aggregate summary, no migration staged.
    await page.getByTestId('pks-run-preflight').click()
    await page.getByTestId('pks-result').waitFor({ timeout: 30000 })
    await page.getByTestId('pks-result').getByText('Read-only preflight complete').waitFor({ timeout: 10000 }).catch(() => {})
    await scrollTo('[data-testid="pks-summary"]', 100)
    await shot({ id: 'pks-preflight-readonly-1366', title: 'PKS preflight — read-only aggregate summary (synthetic backup)', route: '/migrations', notes: 'Preflight only: mapping v1, backup date 2026-12-21, fingerprint, source row partitions, exact quantity reconciliation, zero silent loss and exception codes for the synthetic fixture. No migration staged and nothing posted.' })

    // 3. Reconciled dry run: stages ON-03 migration via the normal entry point; no posting.
    await page.getByTestId('pks-run-dry-run').click()
    await page.getByTestId('pks-staged').waitFor({ timeout: 30000 })
    await scrollTo('[data-testid="pks-summary"]', 100)
    await shot({ id: 'pks-preflight-dry-run-1366', title: 'PKS reconciled dry run — summary, review and blockers', route: '/migrations', notes: 'Synthetic dry run staged through createMigration → ON-02 preview. Shows accepted/excluded/exception totals, accepted stock cost/MRP interpretation, required owner/accountant + pharmacist review and commit blockers. Dry run only — nothing posted; review pending.' })

    // 4. Local-only exception drill-down (synthetic rows) + exception codes.
    await page.getByTestId('pks-exceptions-detail').locator('summary').click()
    await page.waitForTimeout(250)
    await scrollTo('[data-testid="pks-exceptions-detail"]', 110)
    await page.screenshot({ path: join(outDir, 'pks-preflight-exceptions-1366.png'), fullPage: false, animations: 'disabled' })
    screens.push({ id: 'pks-preflight-exceptions-1366', title: 'PKS preflight — explicit exception codes + local-only drill-down (synthetic rows)', route: '/migrations', viewport: '1366x768', image: 'pks-preflight-exceptions-1366.png', capturedAt: new Date().toISOString(), evidence, notes: 'Synthetic fixture exceptions: repeated batch layers preserved, negative/fractional qty, missing unit/HSN/batch/expiry, non-positive MRP, unsupported pack, encoding, unmatched item, unknown supplier, lock, balance-equation mismatch, duplicate customers. Local-only drill-down is separated from the aggregate download/report.' })
    console.log('captured pks-preflight-exceptions-1366.png')

    // 5. Staged ON-03 migration + downloads + owner review acknowledgement.
    await page.getByTestId('pks-exceptions-detail').locator('summary').click()
    await page.waitForTimeout(200)
    await scrollTo('[data-testid="pks-staged"]', 110)
    await shot({ id: 'pks-preflight-staged-1366', title: 'PKS dry run — staged ON-03 migration, unchanged business tables, sanitized report downloads', route: '/migrations', notes: 'Staged migration status, ON-02 preview rows/blocking, proof business tables unchanged, aggregate .md/.json report links and owner/accountant review acknowledgement form.' })
    await page.locator('input[name="pks-review-note"]').fill('Synthetic owner review: exceptions and mapping acknowledged for screenshot; source-report reconciliation still required before commit')
    await page.getByTestId('pks-review-submit').click()
    await page.getByTestId('pks-review-ack').waitFor({ timeout: 15000 })
    await scrollTo('[data-testid="pks-staged"]', 110)
    await shot({ id: 'pks-preflight-reviewed-1366', title: 'PKS preflight — owner review acknowledgement recorded; migration stays staged', route: '/migrations', notes: 'Owner acknowledgement recorded on the local preflight sidecar only; migration remains staged, nothing posted; account/owner + source-report reconciliation blockers still shown above.' })

    // 6. Open the normal ON-03 migration preview from the dry run.
    await page.getByTestId('pks-open-migration').click()
    await page.waitForTimeout(1600)
    const previewHeading = page.getByText('Reconciliation or rows still need attention').first()
    if (await previewHeading.count()) {
      await previewHeading.scrollIntoViewIfNeeded()
      await page.evaluate(() => window.scrollBy(0, -100))
    } else {
      await page.locator('.mig-steps').scrollIntoViewIfNeeded()
      await page.evaluate(() => window.scrollBy(0, 260))
    }
    await page.waitForTimeout(350)
    await shot({ id: 'pks-preflight-on03-preview-1366', title: 'ON-03 migration preview reached from the PKS dry run (normal entry point)', route: '/migrations', notes: 'Normal ON-03 wizard step 2 after opening the staged PKS migration: ON-02 preview rows/controls and blocking issues visible; owner approval still required (backup, expected controls, PKS owner+accountant review); nothing posted.' })

    // 7. Narrow desktop (1024px) responsive check of the preflight summary.
    const page2 = await browser.newPage({ viewport: { width: 1024, height: 768 } })
    await page2.goto(`${base}/login`)
    await page2.locator('input[name="username"]').fill('owner')
    await page2.locator('input[name="password"]').fill('Owner#2026')
    await page2.getByRole('button', { name: /Sign in to workspace/ }).click()
    await page2.locator('.app-shell').waitFor({ timeout: 20000 })
    await page2.goto(`${base}/migrations`)
    await page2.locator('[data-testid="pks-preflight-panel"]').waitFor({ timeout: 20000 })
    await page2.getByLabel(/PKS backup path/).fill(syntheticSource)
    await page2.getByTestId('pks-run-dry-run').click()
    await page2.getByTestId('pks-staged').waitFor({ timeout: 30000 })
    await page2.locator('[data-testid="pks-summary"]').scrollIntoViewIfNeeded()
    await page2.evaluate(() => window.scrollBy(0, -100))
    await page2.waitForTimeout(350)
    await page2.screenshot({ path: join(outDir, 'pks-preflight-1024.png'), fullPage: false, animations: 'disabled' })
    screens.push({ id: 'pks-preflight-1024', title: 'PKS preflight — 1024px responsive summary (synthetic backup)', route: '/migrations', viewport: '1024x768', image: 'pks-preflight-1024.png', capturedAt: new Date().toISOString(), evidence, notes: 'Narrow desktop 1024×768: cards wrap to two columns, reconciliation and blockers remain readable; repeat dry run reuses the staged migration.' })
    console.log('captured pks-preflight-1024.png')

    writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
    console.log(`wrote ${screens.length} screens to ${outDir}`)
  } finally {
    try { await browser?.close() } catch { /* ignore */ }
    try { child.kill() } catch { /* ignore */ }
    await sleep(500)
    try { if (child.exitCode === null) child.kill('SIGKILL') } catch { /* ignore */ }
    try { rmSync(trialDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
