#!/usr/bin/env node
// Capture real screenshots for the FIN-01 follow-up (task-72): owner variance acknowledgement and
// linked post-close corrections on the daily-close screen.
//
// Run against a freshly seeded demo build (synthetic data only):
//   PHARMACY_PORT=4321 PHARMACY_DATA_DIR=.data-fin01-screens PHARMACY_SEED_DEMO=1 PHARMACY_RESET_DATA=1 node dist/server.mjs
//   node scripts/capture-ui-fin01-followup.mjs --base-url http://127.0.0.1:4321 --out docs/agent-ops/screens/pr-<N>
//
// The script signs in as the seeded synthetic owner/cashier/accountant, closes the seeded ₹2,000
// shift ₹10 short with a reason (pending owner acknowledgement), captures the pending queue and
// owner/cashier states, acknowledges with a note, opens a ₹5,000 shift, records a −₹5 cash
// correction linked to the closed shift (the cash movement posts to the open shift), closes that
// effect shift with the correction in its drawer, then signs in as the accountant and records a
// customer ledger correction (+₹12.50) on the same closed shift. It writes screens.json.
import { chromium } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const base = (arg('base-url', process.env.BASE_URL) ?? 'http://127.0.0.1:4321').replace(/\/$/, '')
const outDir = arg('out', 'docs/agent-ops/screens/pr-0')
mkdirSync(outDir, { recursive: true })
const evidence = `node scripts/capture-ui-fin01-followup.mjs --base-url ${base} --out ${outDir} (fresh PHARMACY_SEED_DEMO=1 / PHARMACY_RESET_DATA=1 server, built at the capture head)`

const screens = []
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
const page = await context.newPage()
page.on('pageerror', (error) => console.error('PAGEERROR', error.message))

async function shot(id, title, route, viewport, notes) {
  await page.waitForTimeout(320)
  const image = `${id}.png`
  await page.screenshot({ path: join(outDir, image), animations: 'disabled' })
  screens.push({ id, title, route, viewport, image, capturedAt: new Date().toISOString(), evidence, notes })
  console.log('captured', image)
}

async function signIn(username, password) {
  await page.goto(`${base}/login`)
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  // Cashier lands in Counter billing while owner/accountant land on the overview: wait for the shell.
  await page.locator('.app-shell').waitFor({ timeout: 15000 })
}

async function signOut() {
  await page.locator('.user-chip').click()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await page.getByRole('heading', { name: 'Welcome back' }).waitFor()
}

async function openClosing() {
  await page.goto(`${base}/closing`)
  await page.waitForSelector('[data-testid="current-shift"], [data-testid="open-shift-panel"]')
}

/** Scroll a selector to the top of the viewport, then nudge up by `offset` px for context. */
async function scrollToSelector(selector, offset = -110) {
  // Let any queued View-summary focus/scroll (requestAnimationFrame) settle before we position the viewport.
  await page.waitForTimeout(450)
  await page.evaluate(
    ([sel, off]) => {
      const element = document.querySelector(sel)
      if (!element) return
      element.scrollIntoView({ block: 'start', inline: 'nearest' })
      window.scrollBy(0, off)
    },
    [selector, offset],
  )
  await page.waitForTimeout(260)
}

async function openPendingShiftDetail(session) {
  await openClosing()
  await page.getByRole('button', { name: 'Awaiting owner ack' }).click()
  const row = page.locator('[data-testid="recent-shifts"] tbody tr').filter({ hasText: '₹2,000.00' }).filter({ hasText: 'Awaiting owner ack' }).first()
  await row.getByRole('button', { name: /View summary/ }).click()
  await page.waitForSelector('[data-testid="shift-detail"] [data-testid="shift-followup"]')
}

try {
  /* ---------- 1. owner: open shift, then close ₹10 short ---------- */
  await signIn('owner', 'Owner#2026')
  await openClosing()
  await page.waitForSelector('[data-testid="current-shift"]')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="current-shift"] [data-testid="expected-cash"]')?.textContent?.includes('₹2,000.00'),
    null,
    { timeout: 15000 },
  )
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(
    'closing-open-owner-1366',
    'Daily close — open shift (changed screen: owner acknowledgement workflow description + Awaiting owner ack filter)',
    '/closing',
    '1366x768',
    'Seeded open shift (opening ₹2,000, expected ₹2,000). The header now describes owner acknowledgement + linked post-close corrections; Recent shifts carries the new “Awaiting owner ack” filter chip. Close form unchanged.',
  )

  await page.getByLabel(/Counted cash/).fill('1990.00')
  await page.getByLabel(/Variance reason/).fill('Short change given without a bill')
  await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
  await page.getByText('Shift closed with a recorded variance').waitFor({ timeout: 15000 })
  await page.waitForSelector('[data-testid="shift-detail"] [data-testid="shift-followup"]')
  await scrollToSelector('[data-testid="shift-followup"]', -100)
  await shot(
    'closing-owner-ack-pending-1366',
    'Daily close — closed shift with variance pending owner acknowledgement (owner note form)',
    '/closing',
    '1366x768',
    'After the owner closes the seeded shift at counted ₹1,990 vs expected ₹2,000 (variance -₹10.00, reason “Short change given without a bill”). The recorded closed snapshot is unchanged; an “Owner acknowledgement required” alert and required owner note form appear in the new follow-up section. The owner is the only role with shift.variance.acknowledge.',
  )

  await page.getByRole('button', { name: 'Awaiting owner ack' }).click()
  await scrollToSelector('[data-testid="recent-shifts"]', -100)
  await shot(
    'closing-owner-ack-queue-1366',
    'Daily close — Recent shifts filtered to “Awaiting owner ack”',
    '/closing',
    '1366x768',
    'The new filter chip lists the closed ₹2,000 shift with the “Awaiting owner ack” flag under Closed. The owner can open its summary to acknowledge; the queue clears once acknowledged.',
  )

  await page.setViewportSize({ width: 1024, height: 768 })
  await scrollToSelector('[data-testid="shift-followup"]', -100)
  await shot(
    'closing-owner-ack-pending-1024',
    'Daily close — variance pending owner acknowledgement at 1024×768',
    '/closing',
    '1024x768',
    'The pending acknowledgement alert + owner note form fit 1024×768 without page-level horizontal overflow (the correction form was separately checked at 1024 by Playwright).',
  )
  await page.setViewportSize({ width: 1366, height: 768 })
  await signOut()

  /* ---------- 2. cashier: read-only follow-up (RBAC) ---------- */
  await signIn('cashier', 'Cashier#2026')
  await openPendingShiftDetail('cashier')
  await page.waitForTimeout(800)
  await scrollToSelector('[data-testid="shift-followup"]', -90)
  // The rejected first capture was the top of the summary: assert the read-only RBAC evidence is actually in view.
  const cashierView = async () =>
    page.evaluate(() => {
      const inView = (selector) => {
        const element = document.querySelector(selector)
        if (!element) return false
        const rect = element.getBoundingClientRect()
        return rect.top >= 0 && rect.bottom <= window.innerHeight
      }
      return {
        ackText: inView('[data-testid="ack-owner-only"]'),
        correctionText: inView('[data-testid="correction-owner-only"]'),
        ackFormCount: document.querySelectorAll('[data-testid="ack-form"]').length,
        correctionControlCount: document.querySelectorAll('[data-testid="correction-toggle"]').length,
        scrollY: Math.round(window.scrollY),
      }
    })
  let cashierState = await cashierView()
  if (!cashierState.ackText || !cashierState.correctionText || cashierState.ackFormCount !== 0 || cashierState.correctionControlCount !== 0) {
    // Retry once aligned to the read-only acknowledgement note with the pending alert above it.
    await scrollToSelector('[data-testid="ack-owner-only"]', -210)
    await page.waitForTimeout(300)
    cashierState = await cashierView()
  }
  if (!cashierState.ackText || !cashierState.correctionText || cashierState.ackFormCount !== 0 || cashierState.correctionControlCount !== 0) {
    throw new Error(`Cashier read-only evidence is not visible in the viewport: ${JSON.stringify(cashierState)}`)
  }
  console.log('cashier read-only view verified', JSON.stringify(cashierState))
  await shot(
    'closing-cashier-readonly-1366',
    'Daily close — cashier sees read-only variance acknowledgement and no correction control (RBAC)',
    '/closing',
    '1366x768',
    'Cashier (shift.open/shift.close, no shift.variance.acknowledge or shift.correction.manage): the viewport is scrolled to the FIN-01 follow-up section (the capture script asserts both read-only notes are in view and no forms/controls are rendered). The pending variance alert is followed by “Only the store owner can acknowledge this variance”, and the correction form is replaced by the read-only shift.correction.manage note. The API returns 403 for both; no sign-off or correction control is rendered.',
  )
  await signOut()

  /* ---------- 3. owner: acknowledge with a note ---------- */
  await signIn('owner', 'Owner#2026')
  await openPendingShiftDetail('owner')
  const ackNote = 'Reviewed the counter log and CCTV; accepts the ₹10 short change.'
  await page.locator('[data-testid="shift-detail"]').getByLabel(/Owner acknowledgement note/).fill(ackNote)
  await page.locator('[data-testid="ack-submit"]').click()
  await page.waitForSelector('[data-testid="variance-ack-done"]', { timeout: 15000 })
  await scrollToSelector('[data-testid="shift-followup"]', -100)
  await shot(
    'closing-owner-ack-done-1366',
    'Daily close — owner acknowledged the variance (who/when/note persisted, append-only)',
    '/closing',
    '1366x768',
    `Owner acknowledgement recorded with the note “${ackNote}”: the done block shows “Owner acknowledged”, the owner name, timestamp and note; the recorded variance -₹10.00 / expected ₹2,000.00 / counted ₹1,990.00 stay unchanged. The closed shift row is never edited; the acknowledgement is an append-only row + audit event.`,
  )

  /* ---------- 4. owner: open next shift, record a −₹5 cash correction ---------- */
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.getByLabel(/Opening cash/).fill('5000')
  await page.getByRole('button', { name: 'Open shift', exact: true }).click()
  await page.waitForSelector('[data-testid="current-shift"]')
  await page.waitForFunction(
    () => document.querySelector('[data-testid="current-shift"] [data-testid="expected-cash"]')?.textContent?.includes('₹5,000.00'),
    null,
    { timeout: 15000 },
  )
  // Opening a shift clears the selected detail: re-open the acknowledged closed shift from the list.
  await page.getByRole('button', { name: 'All shifts', exact: true }).click()
  const ackRowForCorrection = page
    .locator('[data-testid="recent-shifts"] tbody tr')
    .filter({ hasText: '₹2,000.00' })
    .filter({ hasText: 'Owner acknowledged' })
    .filter({ hasText: '-₹10.00' })
    .first()
  await ackRowForCorrection.getByRole('button', { name: /View summary/ }).click()
  await page.waitForSelector('[data-testid="shift-detail"] [data-testid="shift-followup"]')
  await page.locator('[data-testid="correction-toggle"]').scrollIntoViewIfNeeded()
  await page.locator('[data-testid="correction-toggle"]').click()
  await page.waitForSelector('[data-testid="correction-form"]')
  const form = page.locator('[data-testid="correction-form"]')
  await form.getByLabel(/Correction amount/).fill('5')
  await form.getByLabel(/^Reference/).fill('BILL-778')
  await form.getByLabel(/Reason for the post-close correction/).fill('Late cleaning bill paid from the drawer after close')
  await scrollToSelector('[data-testid="correction-form"]', -100)
  await shot(
    'closing-correction-form-1366',
    'Daily close — linked post-close correction form (cash out; posts to the current open shift)',
    '/closing',
    '1366x768',
    'The owner opened the “Record post-close correction” form on the acknowledged closed shift: cash correction, Money out (−), ₹5, reference BILL-778, reason “Late cleaning bill paid from the drawer after close”. The next ₹5,000 shift is open; a cash correction posts its movement there and stays linked to the closed shift (needs shift.correction.manage: owner or accountant).',
  )
  await page.setViewportSize({ width: 1024, height: 768 })
  await scrollToSelector('[data-testid="correction-form"]', -90)
  await shot(
    'closing-correction-form-1024',
    'Daily close — post-close correction form at 1024×768',
    '/closing',
    '1024x768',
    'The correction form (correction type, direction, amount, reference, reason, actions) stays inside the 1024×768 viewport without page-level horizontal scrolling; Playwright asserts no horizontal overflow with the form open.',
  )
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.locator('[data-testid="correction-submit"]').click()
  await page.getByText('Post-close correction recorded', { exact: true }).waitFor({ timeout: 15000 })
  await page.waitForSelector('[data-testid="corrections-list"] [data-testid="correction-row"]')
  await scrollToSelector('[data-testid="post-close-corrections"]', -100)
  await shot(
    'closing-owner-cash-correction-1366',
    'Daily close — linked cash correction SC-0001 with analytical adjusted expected/variance',
    '/closing',
    '1366x768',
    'The posted cash correction is an append-only row linked to the closed ₹2,000 shift: SC-0001, Cash correction, -₹5.00, reason/reference BILL-778, operator and time, “Cash movement posted to the open shift …”. The recorded expected ₹2,000.00 and variance -₹10.00 are unchanged; the analytical adjusted expected ₹1,995.00 and adjusted variance -₹5.00 are labelled analytical. The cash movement itself is in the open effect shift’s drawer.',
  )

  /* ---------- 5. close the effect shift: the correction is in its drawer ---------- */
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForFunction(
    () => document.querySelector('[data-testid="current-shift"] [data-testid="expected-cash"]')?.textContent?.includes('₹4,995.00'),
    null,
    { timeout: 15000 },
  )
  await page.getByLabel(/Counted cash/).fill('4995')
  await page.getByRole('button', { name: /Close shift & reconcile/ }).click()
  await page.getByText('Shift closed — drawer balanced').waitFor({ timeout: 15000 })
  await page.waitForSelector('[data-testid="shift-detail"] [data-testid="effect-corrections"]')
  await scrollToSelector('[data-testid="effect-corrections"]', -130)
  await shot(
    'closing-effect-shift-1366',
    'Daily close — effect shift closed balanced, showing the cash correction posted to its drawer',
    '/closing',
    '1366x768',
    'The next shift (opening ₹5,000) closed at counted ₹4,995 vs expected ₹4,995 because SC-0001’s −₹5 cash movement posted to this drawer. The detail shows “Cash corrections posted to this shift’s drawer” with the linked SC-0001 row, its original closed shift and reason/reference; this effect shift has no corrections attributed to itself.',
  )
  await signOut()

  /* ---------- 6. accountant: ledger correction on the closed shift ---------- */
  await signIn('accountant', 'Accountant#2026')
  await openClosing()
  await page.getByRole('button', { name: 'All shifts', exact: true }).click()
  const ackRow = page
    .locator('[data-testid="recent-shifts"] tbody tr')
    .filter({ hasText: '₹2,000.00' })
    .filter({ hasText: 'Owner acknowledged' })
    .filter({ hasText: '-₹10.00' })
    .first()
  await ackRow.getByRole('button', { name: /View summary/ }).click()
  await page.waitForSelector('[data-testid="shift-detail"] [data-testid="shift-followup"]')
  await page.locator('[data-testid="correction-toggle"]').click()
  await page.waitForSelector('[data-testid="correction-form"]')
  const ledgerForm = page.locator('[data-testid="correction-form"]')
  await ledgerForm.getByLabel('Correction type').selectOption('ledger')
  await page.waitForFunction(() => {
    const select = document.querySelector('#correction-party')
    return Boolean(select) && !select.disabled && select.options.length > 1
  })
  await ledgerForm.getByLabel('Party', { exact: true }).selectOption({ label: 'Demo Customer' })
  await ledgerForm.getByLabel(/Correction amount/).fill('12.50')
  await ledgerForm.getByLabel(/^Reference/).fill('ADJ-REF-1')
  await ledgerForm.getByLabel(/Reason for the post-close correction/).fill('Late delivery charge recovered from the customer')
  await scrollToSelector('[data-testid="correction-form"]', -100)
  await shot(
    'closing-ledger-correction-form-1366',
    'Daily close — accountant ledger correction form with customer party picker',
    '/closing',
    '1366x768',
    'Accountant (shift.correction.manage, not the owner): the acknowledged shift shows the read-only owner ack state with no acknowledgement form, but the correction form is available. Ledger adjustment selected → Increase party balance (charge, +), ₹12.50, party Demo Customer, reference ADJ-REF-1, reason “Late delivery charge recovered from the customer”. No cash movement is created for a ledger correction.',
  )
  await page.locator('[data-testid="correction-submit"]').click()
  await page.getByText('Post-close correction recorded', { exact: true }).waitFor({ timeout: 15000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="corrections-list"] [data-testid="correction-row"]').length >= 2)
  await scrollToSelector('[data-testid="post-close-corrections"]', -100)
  await shot(
    'closing-ledger-correction-linked-1366',
    'Daily close — linked ledger correction SC-0002 beside the cash correction SC-0001',
    '/closing',
    '1366x768',
    'The accountant posted ledger correction SC-0002 (+₹12.50, customer Demo Customer, reference ADJ-REF-1) on the same closed shift. The linked list now shows two append-only corrections (cash SC-0001 posted to the open effect shift; ledger SC-0002 on the customer ledger) and “2 linked corrections”. Recorded expected ₹2,000.00 / variance -₹10.00 and analytical cash adjustments are unchanged by the ledger correction; no effect-shift block appears for it.',
  )

  writeFileSync(join(outDir, 'screens.json'), JSON.stringify({ screens }, null, 2) + '\n')
  console.log(`wrote ${screens.length} screens to ${outDir}/screens.json`)
} finally {
  await browser.close()
}
