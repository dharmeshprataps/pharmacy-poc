import { test, expect, type Page } from '@playwright/test'

/**
 * INV-08 (#17) cold-chain UI journey on the real seeded demo API.
 *
 * Stock clerk: configures a storage location (including an invalid range that
 * is rejected), assigns a saleable demo lot, records an in-range reading and an
 * out-of-range reading, and sees that only a pharmacist can review. The
 * out-of-range reading creates a pending excursion and quarantines the lot.
 * Stock clerk corrects the in-range reading; the original remains superseded.
 * Pharmacist: claims the review, records a reason, releases the lot back to
 * saleable and closes the review; the history is shown.
 * Cashier: read-only view — no recording form and no review actions.
 */

async function signIn(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.locator('input[name="username"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: /Sign in to workspace/ }).click()
  await expect(page.locator('.app-shell')).toBeVisible()
}

async function signOut(page: Page): Promise<void> {
  await page.locator('.user-chip').click()
  await expect(page.getByRole('menu', { name: 'Account menu' })).toBeVisible()
  await page.getByRole('menuitem', { name: /Switch user \/ sign out/ }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
}

async function openColdChain(page: Page): Promise<void> {
  await page.goto('/cold-chain')
  await expect(page.getByRole('heading', { name: 'Cold chain & temperature', level: 1 })).toBeVisible()
  await expect(page.getByTestId('storage-locations-panel')).toBeVisible()
}

async function selectLocationByCode(page: Page, selectName: string, code: string): Promise<void> {
  const select = page.locator(`select[name="${selectName}"]`)
  const value = await select.locator('option', { hasText: code }).first().getAttribute('value')
  expect(value, `option for ${code} in ${selectName}`).toBeTruthy()
  await select.selectOption(value!)
}

async function recordReading(page: Page, locationId: string, tempC: string, sensorId: string, notes?: string): Promise<void> {
  await page.locator('select[name="readingLocation"]').selectOption(locationId)
  await page.locator('input[name="readingTempC"]').fill(tempC)
  await page.locator('input[name="readingSensorId"]').fill(sensorId)
  if (notes) await page.locator('input[name="readingNotes"]').fill(notes)
  await page.getByTestId('record-reading-submit').click()
}

test('INV-08 cold chain: log, excursion quarantine, pharmacist release/resolve and correction history', async ({ page }) => {
  const locationCode = 'COLD-E2E'
  let lotLabel = ''

  // ---------------- Stock clerk: configure + log + correct ----------------
  await signIn(page, 'stockclerk', 'Stock#2026')
  await openColdChain(page)

  // Invalid range is rejected by the authoritative API and shown in the UI.
  await page.getByRole('button', { name: 'Add storage location' }).click()
  await page.getByLabel(/^Location code/).fill(locationCode)
  await page.getByLabel(/^Location name/).fill('E2E cold room')
  await page.locator('select[name="locationClass"]').selectOption('cold')
  await page.getByLabel(/Minimum approved temp/).fill('9')
  await page.getByLabel(/Maximum approved temp/).fill('2')
  await page.getByTestId('location-submit').click()
  await expect(page.getByText(/Minimum temperature cannot be greater than the maximum temperature/)).toBeVisible()

  // Fix the range and save.
  await page.getByLabel(/Minimum approved temp/).fill('2')
  await page.getByLabel(/Maximum approved temp/).fill('8')
  await page.getByLabel(/Rack \(optional\)/).fill('C-E2E')
  await page.getByTestId('location-submit').click()
  await expect(page.getByText(/configured with approved 2\.0°C–8\.0°C/)).toBeVisible()
  await expect(page.getByTestId('storage-locations-panel')).toContainText(locationCode)

  // Assign the first saleable demo lot to the cold location.
  await page.waitForFunction(() => document.querySelectorAll('select[name="assignLot"] option').length > 1)
  await selectLocationByCode(page, 'assignLocation', locationCode)
  await page.locator('select[name="assignLot"]').selectOption({ index: 1 })
  lotLabel = (await page.locator('select[name="assignLot"] option:checked').innerText()).split(' · ')[0]
  await page.getByTestId('assign-lot-submit').click()
  await expect(page.getByText(new RegExp(`assigned to ${locationCode}`))).toBeVisible()
  // The location now previews one affected saleable lot.
  await expect(page.getByTestId('storage-locations-panel').locator('tbody tr', { hasText: locationCode })).toContainText(/1 lot\(s\)/)

  // Record an in-range reading: no excursion, no quarantine.
  const locationId = await page.locator('select[name="readingLocation"] option', { hasText: locationCode }).first().getAttribute('value')
  expect(locationId).toBeTruthy()
  await recordReading(page, locationId!, '5.2', 'E2E-THERMO-1', 'Morning round; door seal checked')
  await expect(page.getByText(/is within the approved range 2\.0°C–8\.0°C\. No excursion was raised\./)).toBeVisible()
  await expect(page.getByTestId('temperature-log-table')).toContainText('5.2°C')
  await expect(page.getByTestId('temperature-log-table')).toContainText('In range')

  // Record an out-of-range reading: excursion pending review + lot quarantined.
  await recordReading(page, locationId!, '12.4', 'E2E-THERMO-1', 'Fridge door left open')
  await expect(page.getByText(/Out-of-range reading 12\.4°C recorded\. Excursion/)).toBeVisible()
  await expect(page.getByText(/pending pharmacist review; 1 affected lot\(s\), \d+ base unit\(s\) quarantined/)).toBeVisible()
  await expect(page.getByTestId('temperature-log-table')).toContainText('12.4°C')
  await expect(page.getByTestId('temperature-log-table')).toContainText('Excursion')

  const card = page.getByTestId('excursion-card').first()
  await expect(card).toBeVisible()
  await expect(card).toContainText('Pending pharmacist review')
  await expect(card).toContainText(lotLabel)
  await expect(card).toContainText('Pending review')
  await expect(card).toContainText('quarantined')

  // Stock clerk has no review authority: the read-only note is shown and no disposition buttons exist.
  await expect(page.getByText(/only a pharmacist or owner can assess an excursion/)).toBeVisible()
  await expect(card.getByRole('button', { name: 'Release to saleable' })).toHaveCount(0)
  await expect(card.getByTestId('resolve-excursion')).toHaveCount(0)

  // Correct the in-range reading: original stays visible as Superseded, new row is the Correction.
  const inRangeRow = page.locator('[data-testid="temperature-log-row"]', { hasText: '5.2°C' }).first()
  await inRangeRow.getByRole('button', { name: /Correct/ }).click()
  await page.getByTestId('correction-form').waitFor()
  await page.locator('input[name="correctTempC"]').fill('6.1')
  await page.locator('input[name="correctReason"]').fill('Thermometer display read 6.1°C; 5.2°C was a transcription slip')
  await page.getByTestId('correction-submit').click()
  await expect(page.getByText(/corrected to 6\.1°C\. The original is retained as superseded/)).toBeVisible()
  await expect(page.getByTestId('temperature-log-table')).toContainText('6.1°C')
  await expect(page.getByTestId('temperature-log-table')).toContainText('Superseded')
  await expect(page.getByTestId('temperature-log-table')).toContainText('Correction')

  // ---------------- Pharmacist: review, release, resolve ----------------
  await signOut(page)
  await signIn(page, 'pharmacist', 'Pharmacist#2026')
  await openColdChain(page)

  const pCard = page.getByTestId('excursion-card').first()
  await expect(pCard).toContainText('Pending pharmacist review')
  await expect(pCard.getByRole('button', { name: 'Release to saleable' })).toBeVisible()
  await expect(pCard.getByRole('button', { name: 'Dispose' })).toBeVisible()
  await expect(pCard.getByRole('button', { name: 'Supplier return' })).toBeVisible()

  // Reason is required before a disposition can be recorded.
  await pCard.getByRole('button', { name: 'Release to saleable' }).click()
  await expect(pCard.getByText(/Enter a review reason before recording a disposition/)).toBeVisible()

  await pCard.getByLabel(/Review reason/).fill('Fridge recovered; pharmacist assessed the lot as still within cold-chain limits')
  // Claim the action owner (pharmacist) and add a dated note first.
  await pCard.locator('select[name^="owner-"]').selectOption({ label: 'Demo Pharmacist' })
  await pCard.getByTestId('assign-owner').click()
  await expect(pCard.getByText(/Action owner set to Demo Pharmacist/).first()).toBeVisible()
  await pCard.locator('input[name^="note-"]').fill('Door-seal check completed; temperature back to 5.0°C')
  await pCard.getByTestId('add-note').click()
  await expect(pCard.getByText(/Dated review note added/)).toBeVisible()

  await pCard.getByRole('button', { name: 'Release to saleable' }).click()
  await expect(pCard.getByText(/released to saleable/).first()).toBeVisible()
  await expect(pCard).toContainText('Disposition recorded')
  await expect(pCard.getByTestId('resolve-excursion')).toHaveText(/Close review/)

  await pCard.getByTestId('resolve-excursion').click()
  await expect(pCard).toContainText('Resolved')
  await expect(pCard.getByText(/Review resolved and recorded in the excursion history/)).toBeVisible()
  await expect(pCard).toContainText('Released to saleable')
  await expect(pCard).toContainText('pharmacist assessed the lot as still within cold-chain limits')

  // History records detection, quarantine, owner, note, disposition and resolution.
  await pCard.getByTestId('review-history').locator('summary').click()
  const history = pCard.getByTestId('review-history')
  await expect(history).toContainText('Excursion detected')
  await expect(history).toContainText('Lot quarantined')
  await expect(history).toContainText('Action owner set')
  await expect(history).toContainText('Review note')
  await expect(history).toContainText('Lot disposition')
  await expect(history).toContainText('Review resolved')

  // The log table still shows the correction history after reload.
  await page.reload()
  await expect(page.getByTestId('temperature-log-table')).toContainText('Superseded')
  await expect(page.getByTestId('temperature-log-table')).toContainText('Correction')

  // ---------------- Cashier: read-only view ----------------
  await signOut(page)
  await signIn(page, 'cashier', 'Cashier#2026')
  await openColdChain(page)
  await expect(page.getByText(/Your role can read cold-chain locations, logs and reviews/)).toBeVisible()
  await expect(page.getByTestId('record-reading-panel')).toHaveCount(0)
  await expect(page.getByTestId('excursion-card').getByRole('button', { name: 'Release to saleable' })).toHaveCount(0)
  await expect(page.getByTestId('temperature-log-table')).toContainText('Excursion')
  await expect(page.getByTestId('temperature-log-table')).toContainText('Correction')
})
