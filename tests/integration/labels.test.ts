/**
 * INV-07 (#16) local SKU/lot label generation, print/reprint and scan resolution.
 *
 * All writes go through the real HTTP routes/services; SQL is only used to read
 * append-only audit/stock rows, set a synthetic manufacturer barcode, or inject
 * a failure trigger to simulate a failed print job. Synthetic fixtures only.
 *
 * Acceptance scenarios:
 *  1. two lots of the same SKU print distinct lot labels; scanning each resolves
 *     the exact lot; a SKU label resolves product-level and requires lot confirmation;
 *  2. malformed/unknown/foreign-store/manufacturer barcode input gives a safe
 *     error and never substitutes a product;
 *  3. a failed print job leaves labels/inventory/audit unchanged and can be retried;
 *     reprints are separately audited and require a reason.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { createTestProduct, stateQty, type TestProduct } from './sales-fixtures'
import { lotCanonicalLabelCode, skuCanonicalLabelCode } from '../../src/shared/labels'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function harness(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>
type RoleKey = 'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'

async function sessions(h: TestHarness, roles: RoleKey[]): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

/** Two lots of the same SKU (FEFO: LAB-A expires before LAB-B); a manufacturer barcode can be set separately. */
function twoLotProduct(h: TestHarness, sku = 'TEST-LBL-1', name = 'Synthetic Label Paracetamol'): TestProduct & { lotA: string; lotB: string } {
  const product = createTestProduct(h.db, {
    sku,
    name,
    strength: '500 mg',
    packSizeBase: 10,
    lots: [
      { batch: 'LAB-A', expiry: '2027-06-30', qty: 12, mrpPaise: 8000, costMicros: 500_000_000 },
      { batch: 'LAB-B', expiry: '2027-09-30', qty: 8, mrpPaise: 8500, costMicros: 520_000_000 },
    ],
  })
  return { ...product, lotA: product.lotIds[0], lotB: product.lotIds[1] }
}

function auditRows(h: TestHarness, action: string, entityType?: string): any[] {
  return (
    entityType
      ? h.db.prepare('SELECT * FROM audit_events WHERE action = ? AND entity_type = ? ORDER BY rowid').all(action, entityType)
      : h.db.prepare('SELECT * FROM audit_events WHERE action = ? ORDER BY rowid').all(action)
  ) as any[]
}

/** Extract label payloads in document order from the rendered SVG/HTML attributes. */
function payloads(html: string): string[] {
  return [...html.matchAll(/data-label-payload="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'))
}

function snapshot(h: TestHarness) {
  return {
    movements: (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number }).c,
    products: (h.db.prepare('SELECT COUNT(*) AS c FROM products').get() as { c: number }).c,
    lots: (h.db.prepare('SELECT COUNT(*) AS c FROM lots').get() as { c: number }).c,
    sales: (h.db.prepare('SELECT COUNT(*) AS c FROM sales').get() as { c: number }).c,
    barcodes: h.db.prepare('SELECT id, barcode FROM products ORDER BY id').all() as Array<{ id: string; barcode: string | null }>,
  }
}

/** A lot-label selection: two copies of lot A and one of lot B (same SKU, distinct lots). */
function twoLotSelection(p: TestProduct & { lotA: string; lotB: string }, templateId = 'lot-qr-50x35', sheet = 'a4') {
  return {
    templateId,
    sheet,
    items: [
      { kind: 'lot', lotId: p.lotA, copies: 2 },
      { kind: 'lot', lotId: p.lotB, copies: 1 },
    ],
  }
}

describe('INV-07 label generation, scanning and print history', () => {
  it('prints labels for two lots of the same SKU; each lot code resolves the exact lot and a SKU label resolves product-level with lot confirmation', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock', 'accountant'])
    const p = twoLotProduct(h)
    // A manufacturer barcode exists on the product and must remain untouched and unencoded.
    h.db.prepare('UPDATE products SET barcode = ? WHERE id = ?').run('8901234567890', p.productId)

    // Templates are available to read roles (cashier here) and declare the sheet modes + limits.
    const templates = await request(h.app).get('/api/labels/templates').set(authHeaders(s.cashier))
    expect(templates.status).toBe(200)
    expect(templates.body.templates).toHaveLength(4)
    expect(templates.body.sheets.map((x: any) => x.id)).toEqual(['single', 'a4'])
    expect(templates.body.limits).toMatchObject({ maxItems: 50, maxCopies: 50, maxTotalLabels: 300 })

    const selection = twoLotSelection(p)
    const before = snapshot(h)
    // Preview is read-only: no audit row, no print job, no stock/catalog change.
    const preview = await request(h.app).post('/api/labels/preview').set(authHeaders(s.cashier)).send(selection)
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body.summary).toMatchObject({
      templateId: 'lot-qr-50x35', kind: 'lot', symbology: 'qr', sheet: 'a4',
      itemCount: 2, labelCount: 3,
      layout: { columns: 3, rows: 7, labelsPerPage: 21, pageCount: 1, labelCount: 3 },
    })
    expect(preview.body.summary.items).toEqual([
      expect.objectContaining({ kind: 'lot', lotId: p.lotA, copies: 2, batchNo: 'LAB-A', expiryDate: '2027-06-30', mrpPaise: 8000, rack: 'T-01', skuCode: 'TEST-LBL-1' }),
      expect.objectContaining({ kind: 'lot', lotId: p.lotB, copies: 1, batchNo: 'LAB-B', expiryDate: '2027-09-30', mrpPaise: 8500, rack: 'T-01' }),
    ])
    const previewHtml = preview.body.html as string
    expect(previewHtml).toContain('data-preview="true"')
    expect(previewHtml).toContain('data-template="lot-qr-50x35"')
    expect(previewHtml).toContain('data-sheet="a4"')
    expect(previewHtml).toContain('data-label-count="3"')
    expect(previewHtml).toContain('data-page-count="1"')
    expect(previewHtml.match(/data-label-kind="lot"/g)).toHaveLength(3)
    expect(previewHtml.match(/class="label-qr"/g)).toHaveLength(3)
    expect(previewHtml).not.toContain('8901234567890')
    expect(previewHtml).toContain('LAB-A')
    expect(previewHtml).toContain('LAB-B')
    expect(previewHtml).toContain('2027-06-30')
    expect(previewHtml).toContain('2027-09-30')
    expect(previewHtml).toContain('₹80.00')
    expect(previewHtml).toContain('₹85.00')
    expect(previewHtml).toContain('RACK')
    expect(previewHtml).toContain('T-01')
    expect(previewHtml).toContain('Verify BATCH + EXP on physical pack')
    expect(payloads(previewHtml)).toEqual([lotCanonicalLabelCode(p.lotA), lotCanonicalLabelCode(p.lotA), lotCanonicalLabelCode(p.lotB)])
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(0)
    expect(snapshot(h)).toEqual(before)

    // Print the batch as the stock clerk: audit row + job id; inventory and manufacturer barcode unchanged.
    const print = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send(selection)
    expect(print.status, JSON.stringify(print.body)).toBe(200)
    expect(print.body.reprint).toBe(false)
    const jobId = print.body.jobId as string
    expect(jobId).toBeTruthy()
    expect(print.body.html).toContain(`data-job-id="${jobId}"`)
    expect(print.body.html).not.toContain('data-preview="true"')
    const printedAudit = auditRows(h, 'inventory.label.printed', 'label_batch')
    expect(printedAudit).toHaveLength(1)
    expect(printedAudit[0]).toMatchObject({ entity_id: jobId, actor_user_id: (h.db.prepare("SELECT id FROM users WHERE username = 'stockclerk'").get() as { id: string }).id })
    const meta = JSON.parse(printedAudit[0].after_json)
    expect(meta).toMatchObject({ jobId, templateId: 'lot-qr-50x35', sheet: 'a4', kind: 'lot', symbology: 'qr', labelCount: 3, itemCount: 2, reprint: false, reprintOf: null })
    expect(meta.items).toHaveLength(2)
    // Print is an audited render only: no stock movement, no product/lot/barcode mutation, no sale.
    const after = snapshot(h)
    expect(after).toEqual(before)
    expect((h.db.prepare('SELECT barcode FROM products WHERE id = ?').get(p.productId) as { barcode: string }).barcode).toBe('8901234567890')
    expect(stateQty(h.db, p.lotA, 'saleable')).toBe(12)
    expect(stateQty(h.db, p.lotB, 'saleable')).toBe(8)

    // History shows the job with actor/template/count, readable by an accountant.
    const history = await request(h.app).get('/api/labels/history').set(authHeaders(s.accountant))
    expect(history.status).toBe(200)
    expect(history.body.total).toBe(1)
    expect(history.body.items[0]).toMatchObject({
      jobId, templateId: 'lot-qr-50x35', kind: 'lot', symbology: 'qr', sheet: 'a4', labelCount: 3, itemCount: 2, reprint: false, reprintOf: null, actorName: 'Demo Stock Clerk',
    })
    expect(history.body.items[0].reason).toBeNull()

    // Scan both lot labels: each resolves its OWN exact lot; same product, different lot/batch/expiry/MRP.
    const scannedA = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: lotCanonicalLabelCode(p.lotA) })
    const scannedB = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: lotCanonicalLabelCode(p.lotB) })
    expect(scannedA.status, JSON.stringify(scannedA.body)).toBe(200)
    expect(scannedB.status, JSON.stringify(scannedB.body)).toBe(200)
    expect(scannedA.body).toMatchObject({
      ok: true, level: 'lot', requiresLotConfirmation: false, physicalPackVerificationRequired: true,
      code: { format: 'qr-canonical' },
      product: { id: p.productId, skuCode: 'TEST-LBL-1', name: 'Synthetic Label Paracetamol', rack: 'T-01', manufacturerBarcodeRetained: true },
      lot: { id: p.lotA, batchNo: 'LAB-A', expiryDate: '2027-06-30', mrpPaise: 8000, rackDisplay: 'T-01', saleableBase: 12, totalBase: 12, expired: false, recallActive: false },
      candidateLots: [],
    })
    expect(scannedB.body).toMatchObject({
      ok: true, level: 'lot', lot: { id: p.lotB, batchNo: 'LAB-B', expiryDate: '2027-09-30', mrpPaise: 8500, saleableBase: 8, totalBase: 8 },
    })
    expect(scannedA.body.lot.id).not.toBe(scannedB.body.lot.id)
    expect(scannedA.body.product.id).toBe(scannedB.body.product.id)
    expect(scannedA.body.message).toMatch(/Verify the physical pack batch, expiry and MRP/)
    expect(auditRows(h, 'inventory.label.resolved', 'lot')).toHaveLength(2)

    // SKU Code 39 label: internal PSKU- token (short token), never the manufacturer barcode. Resolve → product-level only.
    const skuSel = { templateId: 'sku-code39-70x30', sheet: 'single', items: [{ kind: 'sku', productId: p.productId, copies: 2 }] }
    const skuPreview = await request(h.app).post('/api/labels/preview').set(authHeaders(s.cashier)).send(skuSel)
    expect(skuPreview.status, JSON.stringify(skuPreview.body)).toBe(200)
    expect(skuPreview.body.summary).toMatchObject({ kind: 'sku', symbology: 'code39', labelCount: 2, layout: { labelsPerPage: 1, pageCount: 2, pageWidthMm: 70, pageHeightMm: 30 } })
    expect(skuPreview.body.html).toContain('data-sheet="single"')
    expect(skuPreview.body.html).toContain('data-page-count="2"')
    expect((skuPreview.body.html.match(/data-page(?![a-z-])/g) ?? []).length).toBe(2)
    expect((skuPreview.body.html.match(/class="label-barcode"/g) ?? []).length).toBe(2)
    expect(skuPreview.body.html).toContain('SKU')
    expect(skuPreview.body.html).not.toContain('8901234567890')
    const skuPayloads = payloads(skuPreview.body.html)
    expect(skuPayloads).toHaveLength(2)
    expect(skuPayloads[0]).toMatch(/^PSKU-[0-9A-F]{12}$/)
    expect(skuPayloads[0]).toBe(skuPayloads[1])
    expect(skuPayloads[0].slice(-12)).not.toBe('890123456789')
    const skuPrint = await request(h.app).post('/api/labels/print').set(authHeaders(s.pharmacist)).send(skuSel)
    expect(skuPrint.status, JSON.stringify(skuPrint.body)).toBe(200)

    const skuScan = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: skuPayloads[0] })
    expect(skuScan.status, JSON.stringify(skuScan.body)).toBe(200)
    expect(skuScan.body).toMatchObject({
      ok: true, level: 'sku', requiresLotConfirmation: true, physicalPackVerificationRequired: true,
      code: { format: 'code39-token' },
      product: { id: p.productId, skuCode: 'TEST-LBL-1' },
      lot: null,
      message: expect.stringMatching(/does not select a lot/),
    })
    expect(skuScan.body.candidateLots.map((l: any) => l.id)).toEqual([p.lotA, p.lotB]) // FEFO: earlier expiry first
    expect(skuScan.body.candidateLots[0]).toMatchObject({ batchNo: 'LAB-A', expiryDate: '2027-06-30', mrpPaise: 8000 })
    expect(skuScan.body.candidateLots[1]).toMatchObject({ batchNo: 'LAB-B', expiryDate: '2027-09-30', mrpPaise: 8500 })
    expect(skuScan.body.lot).toBeNull()

    // SKU QR label carries the canonical product URI; resolving is also product-level with lot confirmation.
    const skuQr = { templateId: 'sku-qr-50x25', sheet: 'a4', items: [{ kind: 'sku', productId: p.productId, copies: 1 }] }
    const skuQrPreview = await request(h.app).post('/api/labels/preview').set(authHeaders(s.cashier)).send(skuQr)
    expect(skuQrPreview.status).toBe(200)
    expect(payloads(skuQrPreview.body.html)).toEqual([skuCanonicalLabelCode(p.productId)])
    expect(skuQrPreview.body.html).toContain('class="label-qr"')
    const skuQrScan = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: skuCanonicalLabelCode(p.productId) })
    expect(skuQrScan.status).toBe(200)
    expect(skuQrScan.body).toMatchObject({ level: 'sku', requiresLotConfirmation: true, lot: null, code: { format: 'qr-canonical' } })
    expect(skuQrScan.body.candidateLots).toHaveLength(2)

    // A manufacturer barcode is not an internal label code: safe rejection, no substitution.
    const manufacturerScan = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: '8901234567890' })
    expect(manufacturerScan.status).toBe(400)
    expect(manufacturerScan.body.error.code).toBe('INVALID_LABEL_CODE')
    expect(manufacturerScan.body.product).toBeUndefined()
    expect(manufacturerScan.body.lot).toBeUndefined()
    // The manufacturer barcode remains unchanged after every label render.
    expect((h.db.prepare('SELECT barcode FROM products WHERE id = ?').get(p.productId) as { barcode: string }).barcode).toBe('8901234567890')
    expect(snapshot(h)).toEqual(before)
  })

  it('rejects malformed, unknown and tampered label codes safely without product substitution', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const p = twoLotProduct(h, 'TEST-LBL-BAD')
    const unknownId = '00000000-0000-4000-8000-000000000000'
    const validLotCode = lotCanonicalLabelCode(p.lotA)
    const cases: Array<{ code: string; status: number; error: string }> = [
      { code: '', status: 400, error: 'INVALID_LABEL_CODE' },
      { code: 'not-a-label', status: 400, error: 'INVALID_LABEL_CODE' },
      { code: '8901234567890', status: 400, error: 'INVALID_LABEL_CODE' },
      { code: 'PSKU-123', status: 400, error: 'INVALID_LABEL_CODE' },
      { code: 'pharmapoc://label/v1/lot/', status: 400, error: 'INVALID_LABEL_CODE' },
      { code: 'pharmapoc://label/v1/lot/../../other', status: 400, error: 'INVALID_LABEL_CODE' },
      { code: `${validLotCode}?batch=LAB-A`, status: 400, error: 'INVALID_LABEL_CODE' },
      { code: 'PSKU-000000000000', status: 404, error: 'LABEL_NOT_FOUND' },
      { code: 'PLOT-000000000000', status: 404, error: 'LABEL_NOT_FOUND' },
      { code: lotCanonicalLabelCode(unknownId), status: 404, error: 'LABEL_NOT_FOUND' },
      { code: skuCanonicalLabelCode(unknownId), status: 404, error: 'LABEL_NOT_FOUND' },
      { code: lotCanonicalLabelCode(`${p.lotA}-tampered`), status: 404, error: 'LABEL_NOT_FOUND' },
    ]
    const before = snapshot(h)
    for (const c of cases) {
      const res = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: c.code })
      expect(res.status, JSON.stringify({ code: c.code, body: res.body })).toBe(c.status)
      expect(res.body.error.code, c.code).toBe(c.error)
      // Safe error shape: no product/lot/candidate data is leaked and nothing is substituted.
      expect(res.body.product, c.code).toBeUndefined()
      expect(res.body.lot, c.code).toBeUndefined()
      expect(res.body.candidateLots, c.code).toBeUndefined()
      expect(res.body.ok, c.code).toBeUndefined()
    }
    // Tampered/partial tokens never resolve to the real lot; malformed requests wrote no resolution audit.
    expect(auditRows(h, 'inventory.label.resolved')).toHaveLength(0)
    expect(snapshot(h)).toEqual(before)
    // The genuine lot code still resolves (positive control), and only now is one resolution audited.
    const ok = await request(h.app).post('/api/labels/resolve').set(authHeaders(s.cashier)).send({ code: validLotCode })
    expect(ok.status).toBe(200)
    expect(ok.body.lot.id).toBe(p.lotA)
    expect(auditRows(h, 'inventory.label.resolved', 'lot')).toHaveLength(1)
  })

  it('a failed print job leaves inventory/labels/audit unchanged and is retryable; reprints are separately audited and require a reason', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock', 'accountant'])
    const p = twoLotProduct(h, 'TEST-LBL-RETRY')
    const selection = twoLotSelection(p, 'lot-code39-100x50', 'single')
    const before = snapshot(h)

    // Inject a failure AFTER label HTML was built but before the print-audit insert; the whole job rolls back.
    h.db.exec("CREATE TRIGGER test_fail_label_audit BEFORE INSERT ON audit_events WHEN NEW.action IN ('inventory.label.printed','inventory.label.reprinted') BEGIN SELECT RAISE(ABORT, 'injected label printer failure'); END;")
    try {
      const failed = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send(selection)
      expect(failed.status).toBe(500)
    } finally {
      h.db.exec('DROP TRIGGER test_fail_label_audit')
    }
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(0)
    expect(auditRows(h, 'inventory.label.reprinted')).toHaveLength(0)
    expect((await request(h.app).get('/api/labels/history').set(authHeaders(s.accountant))).body.total).toBe(0)
    expect(snapshot(h)).toEqual(before)

    // Retry is safe and yields one audited print; no stock movement and no duplicate state from the failed attempt.
    const first = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send(selection)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const job1 = first.body.jobId as string
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(1)
    expect(snapshot(h)).toEqual(before)
    expect(first.body.summary).toMatchObject({ templateId: 'lot-code39-100x50', symbology: 'code39', labelCount: 3, layout: { labelsPerPage: 1, pageCount: 3, pageWidthMm: 100, pageHeightMm: 50 } })
    expect(first.body.html.match(/data-page(?![a-z-])/g) ?? []).toHaveLength(3)
    expect(first.body.html.match(/class="label-barcode"/g) ?? []).toHaveLength(3)
    expect(payloads(first.body.html)).toEqual([expect.stringMatching(/^PLOT-[0-9A-F]{12}$/), expect.stringMatching(/^PLOT-[0-9A-F]{12}$/), expect.stringMatching(/^PLOT-[0-9A-F]{12}$/)])
    expect(payloads(first.body.html)[0]).toBe(payloads(first.body.html)[1])
    expect(payloads(first.body.html)[1]).not.toBe(payloads(first.body.html)[2])

    // A second ordinary print is a new audited job (same labels re-rendered; no stock change).
    const second = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send(selection)
    expect(second.status).toBe(200)
    expect(second.body.jobId).not.toBe(job1)
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(2)

    // Reprint requires a reason and the same selection; without a reason → 400, no audit.
    const noReason = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send({ ...selection, reprint: true, reprintOf: job1 })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('REPRINT_REASON_REQUIRED')
    expect(auditRows(h, 'inventory.label.reprinted')).toHaveLength(0)
    // A reprint cannot silently change the template/sheet/items/copies.
    const mismatch = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send({ ...selection, templateId: 'lot-qr-50x35', reprint: true, reason: 'Wrong template reprint attempt', reprintOf: job1 })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('REPRINT_SELECTION_MISMATCH')
    // Unknown original job.
    const missingOriginal = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send({ ...selection, reprint: true, reason: 'Reprint missing job', reprintOf: 'no-such-job' })
    expect(missingOriginal.status).toBe(404)
    expect(missingOriginal.body.error.code).toBe('LABEL_PRINT_NOT_FOUND')
    expect(auditRows(h, 'inventory.label.reprinted')).toHaveLength(0)

    // Valid reprint of job1: separate audit action + reason + REPRINT marker in the HTML; identical labels.
    const reprint = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send({ ...selection, reprint: true, reason: 'Printer jam — reprint batch', reprintOf: job1 })
    expect(reprint.status, JSON.stringify(reprint.body)).toBe(200)
    const job3 = reprint.body.jobId as string
    expect(reprint.body).toMatchObject({ reprint: true, reprintOf: job1 })
    expect(reprint.body.html).toContain('data-reprint="true"')
    expect(reprint.body.html).toContain('REPRINT')
    expect(reprint.body.html).toContain('Printer jam — reprint batch')
    expect(reprint.body.html).toContain(`data-job-id="${job3}"`)
    expect(payloads(reprint.body.html)).toEqual(payloads(first.body.html))
    const reprintAudit = auditRows(h, 'inventory.label.reprinted', 'label_batch')
    expect(reprintAudit).toHaveLength(1)
    expect(reprintAudit[0]).toMatchObject({ entity_id: job3, reason: 'Printer jam — reprint batch' })
    expect(JSON.parse(reprintAudit[0].after_json)).toMatchObject({ jobId: job3, reprint: true, reprintOf: job1, reason: 'Printer jam — reprint batch', labelCount: 3, templateId: 'lot-code39-100x50', sheet: 'single' })

    // History: newest first, reprint marked, original preserved; total 3 print/reprint jobs; inventory unchanged throughout.
    const history = await request(h.app).get('/api/labels/history?limit=10').set(authHeaders(s.accountant))
    expect(history.status).toBe(200)
    expect(history.body.total).toBe(3)
    expect(history.body.items.map((i: any) => i.jobId)).toEqual([job3, second.body.jobId, job1])
    expect(history.body.items[0]).toMatchObject({ reprint: true, reprintOf: job1, reason: 'Printer jam — reprint batch', labelCount: 3, templateId: 'lot-code39-100x50' })
    expect(history.body.items[2]).toMatchObject({ reprint: false, reprintOf: null, reason: null })
    expect(snapshot(h)).toEqual(before)
    expect(stateQty(h.db, p.lotA, 'saleable')).toBe(12)
    expect(stateQty(h.db, p.lotB, 'saleable')).toBe(8)
  })

  it('enforces RBAC and input validation at the service boundary; archived products and mismatched selections are rejected', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock', 'accountant'])
    const p = twoLotProduct(h, 'TEST-LBL-RBAC')
    const lotSel = twoLotSelection(p)
    const skuSel = { templateId: 'sku-qr-50x25', sheet: 'a4', items: [{ kind: 'sku', productId: p.productId, copies: 1 }] }

    // Printing needs inventory.label.print (owner/pharmacist/stock clerk); cashier/accountant are read-only.
    for (const actor of [s.cashier, s.accountant]) {
      const denied = await request(h.app).post('/api/labels/print').set(authHeaders(actor)).send(lotSel)
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
      expect((await request(h.app).post('/api/labels/preview').set(authHeaders(actor)).send(lotSel)).status).toBe(200)
      expect((await request(h.app).get('/api/labels/history').set(authHeaders(actor))).status).toBe(200)
      expect((await request(h.app).post('/api/labels/resolve').set(authHeaders(actor)).send({ code: lotCanonicalLabelCode(p.lotA) })).status).toBe(200)
    }
    for (const actor of [s.owner, s.pharmacist, s.stock]) {
      expect((await request(h.app).post('/api/labels/print').set(authHeaders(actor)).send(skuSel)).status).toBe(200)
    }
    expect((await request(h.app).post('/api/labels/print').send(lotSel)).status).toBe(401)
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(3)

    // Validation errors are specific and write no print audit rows.
    const auditBefore = auditRows(h, 'inventory.label.printed').length
    const cases: Array<{ body: Record<string, unknown>; status: number; error: string }> = [
      { body: { ...lotSel, templateId: 'nope' }, status: 400, error: 'UNKNOWN_LABEL_TEMPLATE' },
      { body: { ...lotSel, sheet: 'a3' }, status: 400, error: 'INVALID_LABEL_SHEET' },
      { body: { ...lotSel, items: [] }, status: 400, error: 'LABEL_SELECTION_EMPTY' },
      { body: { ...skuSel, items: [{ kind: 'lot', lotId: p.lotA, copies: 1 }] }, status: 400, error: 'LABEL_ITEM_KIND_MISMATCH' },
      { body: { ...skuSel, items: [{ kind: 'sku', copies: 1 }] }, status: 400, error: 'INVALID_LABEL_ITEM' },
      { body: { ...skuSel, items: [{ kind: 'sku', productId: 'missing-product', copies: 1 }] }, status: 404, error: 'LABEL_PRODUCT_NOT_FOUND' },
      { body: { ...lotSel, items: [{ kind: 'lot', lotId: 'missing-lot', copies: 1 }] }, status: 404, error: 'LABEL_LOT_NOT_FOUND' },
      { body: { ...lotSel, items: [{ kind: 'lot', lotId: p.lotA, copies: 0 }] }, status: 400, error: 'INVALID_LABEL_COPIES' },
      { body: { ...lotSel, items: [{ kind: 'lot', lotId: p.lotA, copies: 51 }] }, status: 400, error: 'INVALID_LABEL_COPIES' },
      { body: { ...lotSel, items: [{ kind: 'lot', lotId: p.lotA, copies: 1.5 }] }, status: 400, error: 'INVALID_LABEL_COPIES' },
      { body: { ...lotSel, items: [{ kind: 'lot', lotId: p.lotA, copies: 1 }, { kind: 'lot', lotId: p.lotA, copies: 2 }] }, status: 400, error: 'DUPLICATE_LABEL_ITEM' },
      // 51 items trips the selection-count cap before any duplicate/quantity checks.
      { body: { ...skuSel, items: Array.from({ length: 51 }, () => ({ kind: 'sku', productId: p.productId, copies: 1 })) }, status: 400, error: 'LABEL_SELECTION_LIMIT' },
      { body: { ...lotSel, items: [{ kind: 'lot', lotId: p.lotA, copies: 1 }, { kind: 'lot', lotId: p.lotB, copies: 1, extra: 'ignored' }], sheet: 'single', reprint: true }, status: 400, error: 'REPRINT_REASON_REQUIRED' },
    ]
    for (const c of cases) {
      const res = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send(c.body)
      expect(res.status, JSON.stringify({ expected: c.error, body: res.body })).toBe(c.status)
      expect(res.body.error.code, JSON.stringify({ expected: c.error, body: res.body })).toBe(c.error)
    }
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(auditBefore)

    // Total-label cap (300): seven distinct products × 50 copies each = 350 labels.
    const big = []
    for (let i = 0; i < 7; i++) {
      const extra = twoLotProduct(h, `TEST-LBL-CAP-${i}`, `Cap Product ${i}`)
      big.push({ kind: 'lot', lotId: extra.lotA, copies: 50 })
    }
    const overCap = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send({ templateId: 'lot-qr-50x35', sheet: 'a4', items: big })
    expect(overCap.status).toBe(400)
    expect(overCap.body.error.code).toBe('LABEL_COUNT_LIMIT')
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(auditBefore)

    // Archived products cannot receive new SKU shelf labels.
    h.db.prepare("UPDATE products SET status = 'archived' WHERE id = ?").run(p.productId)
    const archived = await request(h.app).post('/api/labels/print').set(authHeaders(s.stock)).send(skuSel)
    expect(archived.status).toBe(409)
    expect(archived.body.error.code).toBe('PRODUCT_ARCHIVED')
    expect(auditRows(h, 'inventory.label.printed')).toHaveLength(auditBefore)
  })
})
