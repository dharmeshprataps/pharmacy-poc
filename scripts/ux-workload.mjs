#!/usr/bin/env node
// Representative slow-machine / local-only UI workload for the chemist UX follow-up (task-52 / SYS-02 #72).
//
// This is an automated, CPU-throttled Chromium workload against the real local API — NOT physical
// Windows hardware evidence. It runs a representative routine (sign-in → counter lookup → checkout →
// daily close → reports → catalogue → receiving → reorder → expiry) at 4× CPU throttling with all
// non-loopback requests blocked, and writes measured step timings.
//
// Usage (fresh seeded demo server):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-workload PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/ux-workload.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/audits/2026-12-22-ui-chemist-ux-workload.md
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4321').replace(/\/$/, '')
const out = arg('out', 'docs/agent-ops/audits/2026-12-22-ui-chemist-ux-workload.md')
const throttle = Number(arg('cpu', '4'))

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
const cdp = await context.newCDPSession(page)
await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })

const externalRequests = []
const localRequests = []
await context.route('**/*', (route) => {
  const url = route.request().url()
  if (url.startsWith(base) || url.startsWith('data:') || url.startsWith('about:')) {
    localRequests.push(url)
    return route.continue()
  }
  externalRequests.push(url)
  return route.abort()
})

const steps = []
async function step(name, action) {
  const started = Date.now()
  const result = await action()
  const ms = Date.now() - started
  steps.push({ name, ms })
  console.log(`${name}: ${ms} ms`)
  return result
}

const timings = {}
try {
  await step('sign-in → cashier lands in counter billing (4× CPU)', async () => {
    await page.goto(`${base}/login`)
    await page.locator('input[name="username"]').fill('cashier')
    await page.locator('input[name="password"]').fill('Cashier#2026')
    await page.getByRole('button', { name: /Sign in to workspace/ }).click()
    await page.getByRole('heading', { name: 'Counter billing', exact: true }).waitFor({ timeout: 20000 })
    await page.locator('input[aria-label="Search products"]').waitFor()
  })

  await step('lookup: type a medicine query and see real results', async () => {
    await page.keyboard.type('Demo Para 500')
    await page.getByTestId('product-result').filter({ hasText: 'Demo Para 500' }).first().waitFor({ timeout: 20000 })
  })

  await step('add the highlighted result to the cart (ArrowDown + Enter)', async () => {
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.getByTestId('cart-line').filter({ hasText: 'Demo Para 500' }).waitFor({ timeout: 20000 })
    await page.getByTestId('bill-total').waitFor({ timeout: 20000 })
  })

  await step('post the cash sale (Ctrl+Enter) and see the receipt summary', async () => {
    await page.waitForTimeout(400)
    await page.keyboard.press('Control+Enter')
    await page.getByTestId('sale-success').waitFor({ timeout: 20000 })
  })

  await step('open daily close and load the current shift + guided close bar', async () => {
    await page.goto(`${base}/closing`)
    await page.waitForSelector('[data-testid="current-shift"]', { timeout: 20000 })
    await page.waitForSelector('[data-testid="close-shift-bar"]', { timeout: 20000 })
  })

  await step('switch user: sign out → owner overview (owner-only screens follow)', async () => {
    await page.locator('.user-chip').click()
    await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor({ timeout: 20000 })
    await page.locator('input[name="username"]').fill('owner')
    await page.locator('input[name="password"]').fill('Owner#2026')
    await page.getByRole('button', { name: /Sign in to workspace/ }).click()
    await page.getByRole('heading', { name: 'Today at the counter' }).waitFor({ timeout: 25000 })
    await page.waitForSelector('.ov-card', { timeout: 25000 })
  })

  await step('load the owner reports dashboard', async () => {
    await page.goto(`${base}/reports?tab=dashboard`)
    await page.waitForSelector('[data-testid="report-dashboard"]', { timeout: 25000 })
  })

  await step('lookup screen: catalogue with keyboard-focused search', async () => {
    await page.goto(`${base}/catalogue`)
    await page.getByRole('searchbox', { name: 'Search medicines' }).waitFor({ timeout: 20000 })
  })

  await step('purchase entry: receiving screen opens the manual draft form', async () => {
    await page.goto(`${base}/receiving`)
    await page.getByRole('heading', { name: 'Receive stock', exact: true }).waitFor({ timeout: 20000 })
    const button = page.getByRole('button', { name: /New purchase draft/ }).first()
    await button.focus()
    await page.keyboard.press('Enter')
    await page.locator('#purchase-supplier').waitFor({ timeout: 20000 })
  })

  await step('shortage/reorder: reorder screen loads the shortage book', async () => {
    await page.goto(`${base}/reorder`)
    await page.getByRole('heading', { name: 'Short book & purchase orders' }).waitFor({ timeout: 20000 })
  })

  await step('expiry: expiry queue loads at the 30-day window', async () => {
    await page.goto(`${base}/expiry?window=30`)
    await page.getByRole('heading', { name: 'Expiry & supplier returns' }).waitFor({ timeout: 20000 })
  })

  await page.screenshot({ path: out.replace(/\.md$/, '.png'), fullPage: false })
  const totalMs = steps.reduce((sum, item) => sum + item.ms, 0)
  const max = steps.reduce((best, item) => (item.ms > best.ms ? item : best), steps[0])
  const report = {
    generatedAt: new Date().toISOString(),
    baseUrl: base,
    viewport: '1366x768',
    cpuThrottleRate: throttle,
    environment: `${process.platform} ${process.arch} · Chromium (Playwright) · automated CPU throttling, not physical Windows hardware`,
    localRequestCount: localRequests.length,
    externalRequestCount: externalRequests.length,
    externalRequests,
    totalMs,
    slowestStep: max,
    steps,
  }
  mkdirSync(dirname(out), { recursive: true })
  const markdown = `# Chemist UX follow-up — representative slow-machine / local-only UI workload

Automated evidence for task-52 / SYS-02 (#72). **This is a CPU-throttled Chromium run on macOS against the real local API — it is not physical Windows or low-end hardware evidence**, which remains pending.

- Run at: ${report.generatedAt}
- App: ${base} (fresh seeded synthetic demo)
- Viewport: 1366×768
- CPU throttling: **${throttle}×** via CDP \`Emulation.setCPUThrottlingRate\`
- Environment: ${report.environment}
- All non-loopback requests were blocked and counted: **${report.externalRequestCount} external request(s) attempted** (${report.localRequestCount} loopback request(s) served). The whole routine ran local-only.
- Steps measured with wall-clock timings around the user-visible completion point (no assertions relaxed).

| # | Representative step | Time |
| --- | --- | --- |
${steps.map((item, index) => `| ${index + 1} | ${item.name} | ${item.ms} ms |`).join('\n')}

- **Total routine:** ${totalMs} ms
- **Slowest step:** ${max.name} — ${max.ms} ms

## What this does and does not establish

- Establish: the routine (sign-in, medicine lookup, keyboard add, cash checkout, daily close load, owner dashboard, catalogue, purchase-entry start, shortage book, expiry queue) completes with **no external network requests** while the renderer is throttled ${throttle}×, with no page-level horizontal overflow expected at 1366×768 (checked by the E2E layout journey).
- Not established: real low-end Windows hardware timings, 4 GB RAM / HDD behaviour, a physical 125% display-scaling session, barcode-scanner hardware emulation, or thermal/battery effects. Those remain follow-up evidence for #72.
`

  writeFileSync(out, markdown)
  writeFileSync(out.replace(/\.md$/, '.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(`\nWrote ${out} (${steps.length} steps, total ${totalMs} ms, external requests ${externalRequests.length})`)
} finally {
  await browser.close()
}
