import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'

/**
 * PUR-12 owner-UX follow-up: source image read + editable OCR review rows.
 *
 * These tests cover the server contract used by the /scanner review workspace:
 *  - GET  /api/ocr/scans/:id/image             (auth + permission + audit, private headers)
 *  - POST /api/ocr/scans/:id/review-preview    (read-only mapping preview + source/computed totals)
 *  - POST /api/ocr/scans/:id/create-draft      (reviewed rows + explicit confirmation path)
 *
 * The legacy parsed-row create-draft behaviour is covered by ocr.test.ts and is
 * intentionally left unchanged.
 */

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

const OCR_DIR = fileURLToPath(new URL('../fixtures/ocr/', import.meta.url))

function fixture(name: string): Record<string, any> {
  return JSON.parse(readFileSync(join(OCR_DIR, `${name}.json`), 'utf8'))
}

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function count(h: TestHarness, sql: string, ...params: unknown[]): number {
  return Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

function storeIdOf(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id
}

function supplierIdOf(h: TestHarness, code: string): string {
  return (h.db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(storeIdOf(h), code) as { id: string }).id
}

function productIdOf(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(storeIdOf(h), sku) as { id: string }).id
}

async function importScan(h: TestHarness, owner: Awaited<ReturnType<typeof login>>, scan: Record<string, any>): Promise<void> {
  const res = await request(h.app).post('/api/ocr/import').set(authHeaders(owner)).send(scan)
  if (res.status !== 200) throw new Error(`import failed: ${res.status} ${JSON.stringify(res.body)}`)
}

function binaryParser(res: any, callback: (err: Error | null, body: Buffer) => void): void {
  const chunks: Buffer[] = []
  res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
  res.on('end', () => callback(null, Buffer.concat(chunks)))
}

/** Raw parsed shape expected by review-preview/create-draft's reviewed-row input. */
function parsedRowInput(scanId: string): Array<Record<string, unknown>> {
  const scan = fixture('synthetic-a')
  // The workspace starts from the reviewer-editable parsed values; use the same
  // fixture values explicitly here (the client receives them via GET scan).
  return [
    {
      rowNo: 1,
      productText: 'Demo Para 500',
      supplierCode: null,
      batchNo: 'DP500-A',
      expiryDate: '2027-02-28',
      expiryPrecision: 'month',
      qtyUnits: 10,
      freeUnits: 2,
      ptrPaise: 6000,
      mrpPaise: 8000,
      taxRateBp: 1200,
      hsn: '30049099',
      discountPaise: 0,
      sourceLineTotalPaise: 67200,
      confirmed: false,
    },
    {
      rowNo: 2,
      productText: 'Demo Vitamin C',
      supplierCode: null,
      batchNo: 'VC-A',
      expiryDate: '2027-10-31',
      expiryPrecision: 'month',
      qtyUnits: 5,
      freeUnits: 0,
      ptrPaise: 3500,
      mrpPaise: 4200,
      taxRateBp: 1200,
      hsn: '30045090',
      discountPaise: 0,
      sourceLineTotalPaise: 19600,
      confirmed: false,
    },
  ].map((row) => ({ ...row, sourceScan: scanId }))
}

const confirmedRows = (scanId: string): Array<Record<string, unknown>> =>
  parsedRowInput(scanId).map((row): Record<string, unknown> => ({ ...row, confirmed: true }))

describe('PUR-12 source image read: permissioned, private, audited, never base64 in JSON', () => {
  it('serves the decrypted invoice image with private headers, audits the read, and rejects unauthenticated requests', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const scan = fixture('synthetic-a')
    await importScan(h, owner, scan)

    // Scan detail JSON still exposes metadata + OCR evidence only (no raw image).
    const detail = await request(h.app).get('/api/ocr/scans/ocr-demo-a-0001').set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(JSON.stringify(detail.body)).not.toContain('imageBase64')
    expect(JSON.stringify(detail.body)).not.toContain(scan.imageBase64)
    expect(detail.body.scan.sourceAttachmentId).toBeTruthy()

    const image = await request(h.app)
      .get('/api/ocr/scans/ocr-demo-a-0001/image')
      .set(authHeaders(cashier))
      .buffer(true)
      .parse(binaryParser)
    expect(image.status).toBe(200)
    expect(image.headers['content-type']).toMatch(/^image\/png/)
    expect(image.headers['cache-control']).toContain('no-store')
    expect(image.headers['x-content-type-options']).toBe('nosniff')
    expect(Buffer.isBuffer(image.body)).toBe(true)
    expect(Buffer.compare(image.body as Buffer, Buffer.from(scan.imageBase64, 'base64'))).toBe(0)

    // Unauthenticated callers cannot read the private image.
    expect((await request(h.app).get('/api/ocr/scans/ocr-demo-a-0001/image')).status).toBe(401)

    // The image read is audited against the scan.
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.scan.image.read'")).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.scan.image.read' AND entity_id = (SELECT id FROM ocr_scans WHERE scan_id = 'ocr-demo-a-0001')")).toBe(1)

    // Unknown scan ids have no image record (404, no data leak).
    const missing = await request(h.app).get('/api/ocr/scans/does-not-exist/image').set(authHeaders(owner))
    expect(missing.status).toBe(404)
  })
})

describe('PUR-12 review preview: mapping status + source vs computed totals (read-only)', () => {
  it('maps parsed rows, reports source/declared/computed totals and never writes a draft', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    await importScan(h, owner, fixture('synthetic-a'))
    const beforePurchases = count(h, 'SELECT COUNT(*) AS c FROM purchases')
    const beforeLots = count(h, 'SELECT COUNT(*) AS c FROM lots')

    const preview = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({})
    expect(preview.status).toBe(200)
    expect(preview.body.supplier).toMatchObject({ code: 'SUP-01', name: 'Demo Distributors' })
    expect(preview.body.supplierIssue).toBeNull()
    expect(preview.body.rows).toHaveLength(2)
    expect(preview.body.rows[0]).toMatchObject({
      rowNo: 1,
      productText: 'Demo Para 500',
      outcome: 'matched',
      productId: productIdOf(h, 'DEMO-PARA-500'),
      unitCode: 'pack',
      matchedBy: 'product_master',
      computedLineTotalPaise: 67200,
      sourceLineTotalPaise: 67200,
    })
    expect(preview.body.rows[1]).toMatchObject({ rowNo: 2, outcome: 'matched', productId: productIdOf(h, 'DEMO-VITC-500'), computedLineTotalPaise: 19600 })
    expect(preview.body.totals).toMatchObject({
      sourceRowSumPaise: 86800,
      declaredTotalPaise: 86800,
      computedTotalPaise: 86800,
      differencePaise: 0,
      lineCount: 2,
    })
    // Read-only: preview never creates a purchase draft or stock.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(beforePurchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(beforeLots)

    // Correcting a row updates the live computed total/difference without saving.
    const corrected = parsedRowInput('ocr-demo-a-0001').map((row): Record<string, unknown> => ({ ...row, confirmed: true }))
    corrected[0] = { ...corrected[0], qtyUnits: 12, freeUnits: 0, ptrPaise: 6000 }
    // 12 packs * 6000 = 72000 + 12% 8640 = 80640; row 2 19600 -> 100240.
    const correctedPreview = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: corrected, declaredTotalPaise: 100240 })
    expect(correctedPreview.status).toBe(200)
    expect(correctedPreview.body.rows[0]).toMatchObject({ qtyUnits: 12, computedLineTotalPaise: 80640 })
    expect(correctedPreview.body.totals).toMatchObject({ computedTotalPaise: 100240, declaredTotalPaise: 100240, differencePaise: 0 })

    // A declared total that no longer matches is shown as a positive/negative difference.
    const mismatch = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: corrected, declaredTotalPaise: 86800 })
    expect(mismatch.body.totals).toMatchObject({ computedTotalPaise: 100240, declaredTotalPaise: 86800, differencePaise: -13440 })
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
  })

  it('uses the product’s dated GST rule when taxRateBp is omitted/null so preview matches create-draft (explicit 0 stays 0)', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    await importScan(h, owner, fixture('synthetic-a'))

    // Rows with the tax cell missing from OCR: taxRateBp null. Both demo products
    // have an effective 12% GST rule, so the preview must compute the same totals
    // that create-draft will (it fills the rule default when taxRateBp is omitted).
    const untaxed = parsedRowInput('ocr-demo-a-0001').map((row) => ({ ...row, taxRateBp: null, hsn: null }))
    const preview = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: untaxed, declaredTotalPaise: 86800 })
    expect(preview.status).toBe(200)
    expect(preview.body.rows[0]).toMatchObject({ taxRateBp: null, effectiveTaxRateBp: 1200, effectiveHsn: '30049099', computedLineTotalPaise: 67200 })
    expect(preview.body.rows[1]).toMatchObject({ taxRateBp: null, effectiveTaxRateBp: 1200, computedLineTotalPaise: 19600 })
    expect(preview.body.totals).toMatchObject({ computedTotalPaise: 86800, declaredTotalPaise: 86800, differencePaise: 0 })

    // An explicit 0% is a real choice and must not fall back to the catalogue rule.
    const zeroTax = untaxed.map((row) => ({ ...row, taxRateBp: 0 }))
    const zeroPreview = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: zeroTax, declaredTotalPaise: 77500 })
    expect(zeroPreview.status).toBe(200)
    expect(zeroPreview.body.rows[0]).toMatchObject({ taxRateBp: 0, effectiveTaxRateBp: 0, computedLineTotalPaise: 60000 })
    expect(zeroPreview.body.rows[1]).toMatchObject({ taxRateBp: 0, effectiveTaxRateBp: 0, computedLineTotalPaise: 17500 })
    expect(zeroPreview.body.totals.computedTotalPaise).toBe(77500)

    // Creating the reviewed draft from the same tax-omitted rows applies the same rule:
    // preview and draft agree, and the stored line tax is the effective 12% (1200 bp).
    const reviewed = untaxed.map((row) => ({ ...row, confirmed: true }))
    const created = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: reviewed, reviewed: true, declaredTotalPaise: 86800 })
    expect(created.status).toBe(200)
    expect(created.body.purchase.purchase.total_paise).toBe(86800)
    expect(created.body.purchase.validation.valid).toBe(true)
    expect(created.body.purchase.lines[0]).toMatchObject({ tax_rate_bp: 1200, line_total_paise: 67200 })
    expect(created.body.purchase.lines[1]).toMatchObject({ tax_rate_bp: 1200, line_total_paise: 19600 })
  })

  it('marks a corrected/unmatched row and an ambiguous row with a textual outcome and candidates', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    await importScan(h, owner, fixture('synthetic-a'))

    // Unmatched: text changed to a product that is not in the catalogue/supplier mappings.
    const unmatchedRows = parsedRowInput('ocr-demo-a-0001').map((row): Record<string, unknown> => ({ ...row, confirmed: true }))
    unmatchedRows[1] = { ...unmatchedRows[1], productText: 'Totally Unknown Tablet', productId: null }
    const unmatched = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: unmatchedRows })
    expect(unmatched.status).toBe(200)
    expect(unmatched.body.rows[1]).toMatchObject({ outcome: 'unmatched', productId: null })
    expect(unmatched.body.issues.some((issue: { code: string; rowNo: number }) => issue.code === 'PRODUCT_UNMATCHED' && issue.rowNo === 2)).toBe(true)

    // Ambiguous: two catalogue products share the same approved alias text.
    const ts = new Date().toISOString()
    h.db
      .prepare("INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, 'Ambiguous Tablet', 'name', ?)")
      .run('alias-ambig-1', storeIdOf(h), productIdOf(h, 'DEMO-PARA-500'), ts)
    h.db
      .prepare("INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, 'Ambiguous Tablet', 'name', ?)")
      .run('alias-ambig-2', storeIdOf(h), productIdOf(h, 'DEMO-PARA-650'), ts)
    const ambiguousRows = parsedRowInput('ocr-demo-a-0001').map((row): Record<string, unknown> => ({ ...row, confirmed: true }))
    ambiguousRows[1] = { ...ambiguousRows[1], productText: 'Ambiguous Tablet', productId: null }
    const ambiguous = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: ambiguousRows })
    expect(ambiguous.status).toBe(200)
    expect(ambiguous.body.rows[1]).toMatchObject({ outcome: 'ambiguous', productId: null })
    expect(ambiguous.body.rows[1].candidates.length).toBe(2)
    expect(ambiguous.body.issues.some((issue: { code: string; rowNo: number }) => issue.code === 'PRODUCT_AMBIGUOUS' && issue.rowNo === 2)).toBe(true)

    // Explicit reviewer product choice resolves both outcomes to matched (matchedBy reviewer).
    const resolvedRows = ambiguousRows.map((row, index) => (index === 1 ? { ...row, productId: productIdOf(h, 'DEMO-PARA-650') } : row))
    const resolved = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/review-preview')
      .set(authHeaders(owner))
      .send({ rows: resolvedRows })
    expect(resolved.body.rows[1]).toMatchObject({ outcome: 'matched', productId: productIdOf(h, 'DEMO-PARA-650'), matchedBy: 'reviewer', unitCode: 'pack' })
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
  })
})

describe('PUR-12 reviewed create-draft: explicit verification, blocking errors roll back, no unreviewed stock', () => {
  it('requires the review flag + per-row confirmation, rejects unresolved rows/mismatched totals, then creates only a valid draft without touching stock', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    await importScan(h, owner, fixture('synthetic-a'))
    const before = {
      purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'),
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
      ledger: count(h, 'SELECT COUNT(*) AS c FROM ledger_entries'),
    }

    // 1) Corrected rows without the global review confirmation -> 422, nothing written.
    const first = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: confirmedRows('ocr-demo-a-0001') })
    expect(first.status).toBe(422)
    expect(first.body.error.code).toBe('REVIEW_CONFIRMATION_REQUIRED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)

    // 2) Review flag but one row is not explicitly verified -> 422 REVIEW_ROWS_UNCONFIRMED.
    const unconfirmedRows = confirmedRows('ocr-demo-a-0001').map((row, index) => (index === 1 ? { ...row, confirmed: false } : row))
    const second = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: unconfirmedRows, reviewed: true })
    expect(second.status).toBe(422)
    expect(second.body.error.code).toBe('REVIEW_ROWS_UNCONFIRMED')
    expect(second.body.error.details.rowNos).toEqual([2])
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)

    // 3) Unresolved mapping -> 422 REVIEW_ROWS_UNRESOLVED; no draft.
    const unresolvedRows = confirmedRows('ocr-demo-a-0001').map((row, index) => (index === 1 ? { ...row, productText: 'Unknown Product', productId: null } : row))
    const third = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: unresolvedRows, reviewed: true })
    expect(third.status).toBe(422)
    expect(third.body.error.code).toBe('REVIEW_ROWS_UNRESOLVED')
    expect(third.body.error.details.rows).toEqual([{ rowNo: 2, productText: 'Unknown Product', outcome: 'unmatched' }])
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)

    // 4) A mismatched declared total is a blocking purchase validation error;
    //    the reviewed draft transaction rolls back and nothing is persisted.
    const mismatchRows = confirmedRows('ocr-demo-a-0001').map((row) => ({ ...row }))
    const mismatch = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: mismatchRows, reviewed: true, declaredTotalPaise: 86000 })
    expect(mismatch.status).toBe(422)
    expect(mismatch.body.error.code).toBe('SCAN_REVIEW_INVALID')
    expect(mismatch.body.error.details.errors.some((issue: { code: string }) => issue.code === 'TOTAL_MISMATCH')).toBe(true)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)

    // 5) Reviewer-corrected, fully confirmed rows with a reconciling declared
    //    total create a valid draft (not stock): batch/PTR edits are preserved.
    const corrected = confirmedRows('ocr-demo-a-0001').map((row) => ({ ...row }))
    corrected[0] = { ...corrected[0], batchNo: 'REVIEW-B1', qtyUnits: 10, freeUnits: 0, ptrPaise: 6000, sourceLineTotalPaise: 67200 }
    // row1: 10 * 6000 = 60000 + 12% 7200 = 67200 (same total). row2: 19600 -> 86800.
    const created = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: corrected, reviewed: true, declaredTotalPaise: 86800 })
    expect(created.status).toBe(200)
    expect(created.body.purchase.purchase.status).toBe('draft')
    expect(created.body.purchase.validation.valid).toBe(true)
    expect(created.body.purchase.purchase.declared_total_paise).toBe(86800)
    expect(created.body.purchase.purchase.total_paise).toBe(86800)
    expect(created.body.purchase.lines[0]).toMatchObject({
      product_id: productIdOf(h, 'DEMO-PARA-500'),
      batch_no: 'REVIEW-B1',
      qty_units: 10,
      free_units: 0,
      accepted_units: 10,
      ptr_paise: 6000,
      unit_code: 'pack',
    })
    expect(created.body.purchase.lines[0].sourceEvidence).toMatchObject({
      reviewed: true,
      confirmed: true,
      rowNo: 1,
      outcome: 'matched',
    })
    expect(created.body.mapping.rows[0]).toMatchObject({ outcome: 'matched', confirmed: true, sourceLineTotalPaise: 67200 })
    expect(created.body.scan.status).toBe('draft_created')
    expect(created.body.scan.draftPurchaseId).toBe(created.body.purchase.purchase.id)

    // Draft creation alone never posts stock or a payable.
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)

    // The verified review snapshot is preserved for scan detail/read (source
    // provenance remains in parsed evidence; the review is additive).
    const detail = await request(h.app).get('/api/ocr/scans/ocr-demo-a-0001').set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.scan.review).toMatchObject({ confirmed: true, reviewedBy: owner.body.user.id })
    expect(detail.body.scan.review.rows).toHaveLength(2)
    expect(detail.body.scan.review.rows[0]).toMatchObject({ rowNo: 1, batchNo: 'REVIEW-B1', confirmed: true, outcome: 'matched', sourceLineTotalPaise: 67200 })
    expect(JSON.stringify(detail.body)).not.toContain('imageBase64')

    // A second create-draft from the same scan is rejected (one draft per scan).
    const again = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows: corrected, reviewed: true, declaredTotalPaise: 86800 })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('SCAN_DRAFT_EXISTS')

    // Cashier cannot create a draft (purchase.manage required).
    expect((await request(h.app).post('/api/ocr/scans/ocr-demo-a-0001/create-draft').set(authHeaders(cashier)).send({ rows: corrected, reviewed: true })).status).toBe(403)

    // Explicit owner posting is still the only path that creates stock/payable.
    const posted = await request(h.app)
      .post(`/api/purchases/${created.body.purchase.purchase.id}/post`)
      .set(authHeaders(owner))
      .send({ idempotencyKey: 'ocr-review-post-1' })
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.status).toBe('posted')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots + 2)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger + 1)
  })

  it('accepts an explicit reviewer product choice (productId) and validates through the shared purchase validator', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    await importScan(h, owner, fixture('synthetic-a'))
    const rows = confirmedRows('ocr-demo-a-0001').map((row) => ({ ...row }))
    // Reviewer re-maps row 2 to the 650 product explicitly (not silent inference).
    rows[1] = { ...rows[1], productId: productIdOf(h, 'DEMO-PARA-650'), productText: 'Demo Para 650', unitCode: 'pack', batchNo: 'REVIEW-B2', expiryDate: '2027-11-30', qtyUnits: 5, ptrPaise: 3500, mrpPaise: 3600, taxRateBp: 1200, sourceLineTotalPaise: 19600 }
    // row 1 unchanged: 67200. Row 2: 5 * 3500 = 17500 + 12% 2100 = 19600 -> 86800.
    const created = await request(h.app)
      .post('/api/ocr/scans/ocr-demo-a-0001/create-draft')
      .set(authHeaders(owner))
      .send({ rows, reviewed: true, declaredTotalPaise: 86800 })
    expect(created.status).toBe(200)
    expect(created.body.purchase.lines[1].product_id).toBe(productIdOf(h, 'DEMO-PARA-650'))
    expect(created.body.mapping.rows[1]).toMatchObject({ outcome: 'matched', productId: productIdOf(h, 'DEMO-PARA-650'), matchedBy: 'reviewer', confirmed: true })
    expect(created.body.purchase.validation.valid).toBe(true)
    expect(created.body.purchase.purchase.total_paise).toBe(86800)
  })
})
