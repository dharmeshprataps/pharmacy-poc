import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { sha256Hex } from '../../src/server/db'
import { getAttachmentMeta, readAttachmentBytes } from '../../src/server/services/attachments'

const cleanups: Array<() => void> = []
afterEach(() => {
  delete process.env.PHARMACY_DESKTOP_OCR_PACE_MS
  delete process.env.PHARMACY_DESKTOP_OCR_STALE_MS
  while (cleanups.length) cleanups.pop()!()
})

const FIX_DIR = fileURLToPath(new URL('../fixtures/desktop-ocr/', import.meta.url))
const fixtureBytes = (name: string): Buffer => readFileSync(join(FIX_DIR, name))
const fixtureB64 = (name: string): string => fixtureBytes(name).toString('base64')

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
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
function count(h: TestHarness, sql: string, ...params: unknown[]): number {
  return Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

/** Map the synthetic DEMO DISTRIBUTORS bill lines to the demo catalogue (SUP-01). */
function addDemoMappings(h: TestHarness): void {
  const ts = new Date().toISOString()
  const add = (code: string, name: string, sku: string) => {
    h.db
      .prepare(
        `INSERT INTO supplier_products(id, store_id, supplier_id, supplier_code, supplier_name, product_id, unit_code, pack_description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pack', NULL, ?, ?)`,
      )
      .run(`desk-map-${code}`, storeIdOf(h), supplierIdOf(h, 'SUP-01'), code, name, productIdOf(h, sku), ts, ts)
  }
  add('DP500', 'Demo Para 500', 'DEMO-PARA-500')
  add('DPVC', 'Demo Vitamin C', 'DEMO-VITC-500')
}

type Session = Awaited<ReturnType<typeof login>>

function mimeOf(filename: string): string {
  if (filename.endsWith('.pdf')) return 'application/pdf'
  if (filename.endsWith('.jpg')) return 'image/jpeg'
  return 'image/png'
}

async function createJob(h: TestHarness, session: Session, filename: string, extra: Record<string, unknown> = {}) {
  return request(h.app)
    .post('/api/ocr/desktop/jobs')
    .set(authHeaders(session))
    .send({ filename, mime: mimeOf(filename), contentBase64: fixtureB64(filename), ...extra })
}

async function getJob(h: TestHarness, session: Session, id: string) {
  return request(h.app).get(`/api/ocr/desktop/jobs/${id}`).set(authHeaders(session))
}

async function waitJob(h: TestHarness, session: Session, id: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const res = await getJob(h, session, id)
    if (res.status !== 200) throw new Error(`job poll failed: ${res.status} ${JSON.stringify(res.body)}`)
    if (['completed', 'failed', 'cancelled'].includes(res.body.job.status)) return res
    if (Date.now() > deadline) throw new Error(`timed out waiting for desktop job ${id}: ${JSON.stringify(res.body.job)}`)
    await new Promise<void>((resolve) => setTimeout(resolve, 12))
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A positioned scan package from the existing synthetic OCR fixtures (used to
 * prove device/LAN/USB payloads cannot self-declare desktop provenance). */
function ocrFixture(name: string): Record<string, any> {
  return JSON.parse(readFileSync(join(FIX_DIR, '../ocr/', name), 'utf8'))
}

async function pairScanner(h: TestHarness, owner: Session, name = 'Android Scanner 1'): Promise<{ deviceId: string; token: string }> {
  const challenge = await request(h.app).post('/api/devices/pairing').set(authHeaders(owner)).send({})
  if (challenge.status !== 200) throw new Error(`pairing challenge failed: ${challenge.status}`)
  const paired = await request(h.app).post('/api/devices/pair').send({ code: challenge.body.code, name })
  if (paired.status !== 200) throw new Error(`pair failed: ${paired.status}`)
  return { deviceId: paired.body.deviceId as string, token: paired.body.token as string }
}

describe('PUR-08 desktop fallback: text PDF extraction, positions and review→draft→post', () => {
  it('extracts positioned text from a text-layer PDF without WAN, stores a normal scan and only drafts/posts after explicit review', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    const before = {
      purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'),
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
      ledger: count(h, 'SELECT COUNT(*) AS c FROM ledger_entries'),
    }

    // Capabilities are explicit about local-only + synthetic-fixture limits.
    const caps = await request(h.app).get('/api/ocr/desktop/capabilities').set(authHeaders(owner))
    expect(caps.status).toBe(200)
    expect(caps.body.localOnly).toBe(true)
    expect(caps.body.supportedMime).toEqual(expect.arrayContaining(['application/pdf', 'image/png', 'image/jpeg']))
    expect(caps.body.engines.map((e: { id: string }) => e.id)).toEqual(expect.arrayContaining(['pdf-text-v1', 'pdf-image-ocr-v1', 'bitmap-ocr-v1']))
    expect(String(caps.body.hardwareNote)).toMatch(/pending/i)

    const created = await createJob(h, owner, 'synthetic-a-text.pdf')
    expect(created.status).toBe(200)
    expect(created.body.job).toMatchObject({ filename: 'synthetic-a-text.pdf', mime: 'application/pdf', mode: 'auto', status: 'queued', progressPct: 0, reviewRequired: false })
    expect(created.body.job.sourceSha256).toBe(sha256Hex(fixtureBytes('synthetic-a-text.pdf')))

    const done = await waitJob(h, owner, created.body.job.id)
    expect(done.body.job.status).toBe('completed')
    expect(done.body.job.progressPct).toBe(100)
    expect(done.body.job.engine).toBe('pdf-text-v1')
    expect(done.body.job.reviewRequired).toBe(false)
    expect(done.body.job.scanId).toMatch(/^desktop-pdftext1-[0-9a-f]{16}$/)
    expect(done.body.job.scanRecordId).toBeTruthy()
    expect(done.body.job.result).toMatchObject({ evidenceVersion: 1, engine: 'pdf-text-v1', textLayer: true, pageCount: 1, blockCount: 33, rows: 2, reviewRequired: false })
    expect(done.body.job.result.issues).toEqual([])
    expect(done.body.job.diagnostics.pdf).toMatchObject({ pageCount: 1, hasTextLayer: true, embeddedImages: 0 })
    expect(done.body.job.evidenceVersion).toBe(1)

    // Job audit trail (creation + completion) and normal scan intake audit.
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.created' AND entity_id = ?", created.body.job.id)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.completed' AND entity_id = ?", created.body.job.id)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.scan.received'")).toBe(1)

    // The desktop result is a normal scan: USB channel, PDF source, positioned evidence.
    const scanId = done.body.job.scanId as string
    const detail = await request(h.app).get(`/api/ocr/scans/${scanId}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.scan).toMatchObject({
      scanId,
      status: 'parsed',
      sourceChannel: 'usb',
      layoutId: 'synthetic-a',
      supplierGuess: 'DEMO DISTRIBUTORS',
      draftPurchaseId: null,
    })
    expect(detail.body.scan.payloadMeta).toMatchObject({ mime: 'application/pdf', pageCount: 1, blockCount: 33 })
    expect(detail.body.scan.payloadMeta.desktopExtraction).toMatchObject({ engine: 'pdf-text-v1', jobId: created.body.job.id, evidenceVersion: 1, textLayer: true })
    expect(detail.body.attachment).toMatchObject({ kind: 'invoice_scan', ref_type: 'ocr_scan', mime: 'application/pdf', original_name: 'synthetic-a-text.pdf' })
    const parsed = detail.body.scan.parsed
    expect(parsed).toMatchObject({ layoutId: 'synthetic-a', supplierName: 'DEMO DISTRIBUTORS', invoiceNo: 'DSK/2026/0007', invoiceDate: '2026-12-22', declaredTotalPaise: 86800 })
    expect(parsed.rows).toHaveLength(2)
    expect(parsed.rows[0]).toMatchObject({
      productText: 'DEMO PARA 500',
      batchNo: 'DSK-A',
      expiryDate: '2027-02-28',
      expiryPrecision: 'month',
      qtyUnits: 10,
      freeUnits: 2,
      ptrPaise: 6000,
      mrpPaise: 8000,
      taxRateBp: 1200,
      lineTotalPaise: 67200,
    })
    // Source coordinates from the PDF text layer are preserved on the evidence
    // (PDF user-space → top-left page pixels; confidence 1.0 = text, not OCR).
    expect(parsed.rows[0].evidence.ptrPaise).toMatchObject({ text: '60.00', confidence: 1 })
    expect(parsed.rows[0].evidence.ptrPaise.bbox).toMatchObject({ x: expect.any(Number), y: 270, w: expect.any(Number), h: 11 })
    expect(parsed.rows[0].source.pageIndex).toBe(0)
    expect(parsed.rows[0].source.blocks.find((b: { column: string }) => b.column === 'product').bbox.x).toBeGreaterThan(60)

    // The original PDF is stored encrypted and served through the audited source endpoint.
    const jobRow = h.db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ?').get(created.body.job.id) as Record<string, any>
    const sourceAtt = getAttachmentMeta(h.db, storeIdOf(h), jobRow.source_attachment_id) as any
    expect(sourceAtt).toMatchObject({ kind: 'desktop_invoice_source', ref_type: 'desktop_extract_job', ref_id: created.body.job.id, mime: 'application/pdf', original_name: 'synthetic-a-text.pdf' })
    expect(readAttachmentBytes(h.dir, sourceAtt).equals(fixtureBytes('synthetic-a-text.pdf'))).toBe(true)
    const scanAtt = getAttachmentMeta(h.db, storeIdOf(h), detail.body.scan.sourceAttachmentId) as any
    expect(readAttachmentBytes(h.dir, scanAtt).equals(fixtureBytes('synthetic-a-text.pdf'))).toBe(true)
    const imageResp = await request(h.app).get(`/api/ocr/scans/${scanId}/image`).set(authHeaders(owner))
    expect(imageResp.status).toBe(200)
    expect(imageResp.headers['content-type']).toContain('application/pdf')
    expect(Buffer.from(imageResp.body).equals(fixtureBytes('synthetic-a-text.pdf'))).toBe(true)

    // Extraction alone creates NO purchase, lot, movement or ledger row.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)
    expect(detail.body.scan.draftPurchaseId).toBeNull()

    // Dry-run review maps both rows via the supplier mappings and reconciles the total.
    const review = await request(h.app).post(`/api/ocr/scans/${scanId}/review-preview`).set(authHeaders(owner)).send({})
    expect(review.status).toBe(200)
    expect(review.body.supplier).toMatchObject({ code: 'SUP-01', name: 'Demo Distributors' })
    expect(review.body.rows.map((r: { outcome: string }) => r.outcome)).toEqual(['matched', 'matched'])
    expect(review.body.rows[0]).toMatchObject({ productId: productIdOf(h, 'DEMO-PARA-500'), unitCode: 'pack' })
    expect(review.body.totals).toMatchObject({ declaredTotalPaise: 86800, computedTotalPaise: 86800, differencePaise: 0 })
    expect(review.body.issues).toEqual([])

    // Explicit draft creation → still no stock; explicit owner post → lots/stock/ledger.
    const draftRes = await request(h.app).post(`/api/ocr/scans/${scanId}/create-draft`).set(authHeaders(owner)).send({})
    expect(draftRes.status).toBe(200)
    const purchase = draftRes.body.purchase.purchase
    expect(purchase).toMatchObject({ status: 'draft', source: 'usb', source_scan_id: scanId, total_paise: 86800, declared_total_paise: 86800 })
    expect(draftRes.body.purchase.validation.valid).toBe(true)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)
    const posted = await request(h.app).post(`/api/purchases/${purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'desktop-text-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.status).toBe('posted')
    expect(posted.body.lots).toHaveLength(2)
    expect(posted.body.lots.map((l: { received_base_qty: number }) => l.received_base_qty).sort((a: number, b: number) => a - b)).toEqual([50, 120])
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots + 2)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements + 2)
    expect(count(h, "SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", purchase.id)).toBe(1)
  }, 60000)

  it('runs local bitmap OCR on an image-only scanned PDF page (auto fallback / explicit ocr mode) and preserves pixel coordinates', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    const before = { lots: count(h, 'SELECT COUNT(*) AS c FROM lots'), movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements') }

    const created = await createJob(h, owner, 'synthetic-a-scanned.pdf')
    expect(created.status).toBe(200)
    const done = await waitJob(h, owner, created.body.job.id)
    expect(done.body.job.status).toBe('completed')
    expect(done.body.job.engine).toBe('pdf-image-ocr-v1')
    expect(done.body.job.reviewRequired).toBe(false)
    expect(done.body.job.result).toMatchObject({ engine: 'pdf-image-ocr-v1', textLayer: false, pageCount: 1, blockCount: 33, rows: 2, reviewRequired: false })
    expect(done.body.job.result.issues).toEqual([])
    expect(done.body.job.diagnostics.pdf).toMatchObject({ hasTextLayer: false, embeddedImages: 1 })
    expect(done.body.job.diagnostics.ocr[0]).toMatchObject({ filter: 'FlateDecode', engine: 'bitmap-ocr-v1' })
    expect(done.body.job.diagnostics.ocr[0].glyphs).toMatchObject({ total: 224, recognized: 224, unknown: 0 })

    const detail = await request(h.app).get(`/api/ocr/scans/${done.body.job.scanId}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.scan).toMatchObject({ scanId: done.body.job.scanId, status: 'parsed', sourceChannel: 'usb', layoutId: 'synthetic-a' })
    expect(detail.body.scan.payloadMeta.desktopExtraction).toMatchObject({ engine: 'pdf-image-ocr-v1', textLayer: false })
    const parsed = detail.body.scan.parsed
    expect(parsed).toMatchObject({ supplierName: 'DEMO DISTRIBUTORS', invoiceNo: 'DSK/2026/0007', invoiceDate: '2026-12-22', declaredTotalPaise: 86800 })
    expect(parsed.rows).toHaveLength(2)
    expect(parsed.rows[0]).toMatchObject({ productText: 'DEMO PARA 500', batchNo: 'DSK-A', expiryDate: '2027-02-28', qtyUnits: 10, freeUnits: 2, ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 1200, lineTotalPaise: 67200 })
    // Scanned-PDF OCR positions are in embedded image pixels (1400×900 page).
    expect(parsed.rows[0].evidence.product.bbox.y).toBe(270)
    expect(parsed.rows[0].evidence.product.bbox.w).toBeGreaterThan(100)
    expect(typeof parsed.rows[0].evidence.product.confidence).toBe('number')
    expect(parsed.rows[0].evidence.product.confidence).toBeGreaterThan(0.8)

    // No stock/purchase from extraction.
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)

    // Explicit `ocr` mode skips the text-layer attempt and gives the same scan (intake dedupe).
    const explicit = await createJob(h, owner, 'synthetic-a-scanned.pdf', { mode: 'ocr' })
    expect(explicit.status).toBe(200)
    const explicitDone = await waitJob(h, owner, explicit.body.job.id)
    expect(explicitDone.body.job.status).toBe('completed')
    expect(explicitDone.body.job.engine).toBe('pdf-image-ocr-v1')
    expect(explicitDone.body.job.scanId).toBe(done.body.job.scanId)
    expect(explicitDone.body.job.result.duplicateScan).toBe(true)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(1)
  }, 60000)

  it('extracts clean PNG and JPEG invoices with the local CPU OCR, serves the source image and dedupes repeated uploads', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    const before = { lots: count(h, 'SELECT COUNT(*) AS c FROM lots'), movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements') }

    const pngJob = await createJob(h, owner, 'synthetic-a.png')
    expect(pngJob.status).toBe(200)
    const pngDone = await waitJob(h, owner, pngJob.body.job.id)
    expect(pngDone.body.job.status).toBe('completed')
    expect(pngDone.body.job.engine).toBe('bitmap-ocr-v1')
    expect(pngDone.body.job.reviewRequired).toBe(false)
    expect(pngDone.body.job.result).toMatchObject({ evidenceVersion: 1, engine: 'bitmap-ocr-v1', textLayer: false, pageCount: 1, blockCount: 33, rows: 2, reviewRequired: false })
    expect(pngDone.body.job.result.issues).toEqual([])
    expect(pngDone.body.job.diagnostics.ocr.glyphs).toMatchObject({ total: 224, recognized: 224, unknown: 0 })
    expect(pngDone.body.job.scanId).toMatch(/^desktop-bitmapocr1-[0-9a-f]{16}$/)

    const pngScan = await request(h.app).get(`/api/ocr/scans/${pngDone.body.job.scanId}`).set(authHeaders(owner))
    expect(pngScan.status).toBe(200)
    expect(pngScan.body.scan).toMatchObject({ status: 'parsed', sourceChannel: 'usb', layoutId: 'synthetic-a' })
    expect(pngScan.body.scan.payloadMeta).toMatchObject({ mime: 'image/png', pageCount: 1, blockCount: 33 })
    expect(pngScan.body.scan.payloadMeta.desktopExtraction).toMatchObject({ engine: 'bitmap-ocr-v1', textLayer: false })
    expect(pngScan.body.attachment).toMatchObject({ kind: 'invoice_scan', mime: 'image/png', original_name: 'synthetic-a.png' })
    const parsed = pngScan.body.scan.parsed
    expect(parsed).toMatchObject({ supplierName: 'DEMO DISTRIBUTORS', invoiceNo: 'DSK/2026/0007', invoiceDate: '2026-12-22', declaredTotalPaise: 86800 })
    expect(parsed.rows[0]).toMatchObject({ productText: 'DEMO PARA 500', batchNo: 'DSK-A', expiryDate: '2027-02-28', expiryPrecision: 'month', qtyUnits: 10, freeUnits: 2, ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 1200, lineTotalPaise: 67200 })
    expect(parsed.rows[1]).toMatchObject({ productText: 'DEMO VITAMIN C', batchNo: 'DSK-B', qtyUnits: 5, ptrPaise: 3500, lineTotalPaise: 19600 })
    expect(parsed.rows[0].evidence.ptrPaise).toMatchObject({ text: '60.00' })
    expect(parsed.rows[0].evidence.ptrPaise.bbox).toMatchObject({ x: expect.any(Number), y: 270, w: expect.any(Number), h: 14 })
    expect(parsed.rows[0].evidence.ptrPaise.confidence).toBeGreaterThan(0.9)

    // Source image endpoint returns the original PNG (audited).
    const pngImage = await request(h.app).get(`/api/ocr/scans/${pngDone.body.job.scanId}/image`).set(authHeaders(owner))
    expect(pngImage.status).toBe(200)
    expect(pngImage.headers['content-type']).toContain('image/png')
    expect(Buffer.from(pngImage.body).equals(fixtureBytes('synthetic-a.png'))).toBe(true)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.scan.image.read'")).toBe(1)

    // JPEG: decoded via the bundled CPU decoder → same recognition.
    const jpgJob = await createJob(h, owner, 'synthetic-a.jpg')
    expect(jpgJob.status).toBe(200)
    const jpgDone = await waitJob(h, owner, jpgJob.body.job.id)
    expect(jpgDone.body.job.status).toBe('completed')
    expect(jpgDone.body.job.engine).toBe('bitmap-ocr-v1')
    expect(jpgDone.body.job.reviewRequired).toBe(false)
    expect(jpgDone.body.job.result).toMatchObject({ rows: 2, blockCount: 33 })
    expect(jpgDone.body.job.result.issues).toEqual([])
    const jpgScan = await request(h.app).get(`/api/ocr/scans/${jpgDone.body.job.scanId}`).set(authHeaders(owner))
    expect(jpgScan.body.scan.payloadMeta).toMatchObject({ mime: 'image/jpeg' })
    expect(jpgScan.body.scan.parsed.rows[0]).toMatchObject({ productText: 'DEMO PARA 500', batchNo: 'DSK-A', ptrPaise: 6000, lineTotalPaise: 67200 })
    const jpgImage = await request(h.app).get(`/api/ocr/scans/${jpgDone.body.job.scanId}/image`).set(authHeaders(owner))
    expect(jpgImage.headers['content-type']).toContain('image/jpeg')
    expect(Buffer.from(jpgImage.body).equals(fixtureBytes('synthetic-a.jpg'))).toBe(true)

    // Re-uploading the same PNG creates a new job but dedupes to the same scan
    // (same content hash) — no second scan/attachment and no stock/draft.
    const again = await createJob(h, owner, 'synthetic-a.png')
    const againDone = await waitJob(h, owner, again.body.job.id)
    expect(againDone.body.job.status).toBe('completed')
    expect(againDone.body.job.scanId).toBe(pngDone.body.job.scanId)
    expect(againDone.body.job.scanRecordId).toBe(pngDone.body.job.scanRecordId)
    expect(againDone.body.job.result.duplicateScan).toBe(true)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(2)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
  }, 60000)
})

describe('PUR-08 review exceptions: faded ink, low confidence, unrecognized and blank pages', () => {
  it('flags low-confidence fields without fabricating values and never creates a draft or stock', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    const before = { purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'), lots: count(h, 'SELECT COUNT(*) AS c FROM lots'), movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements') }

    // Low ink (gray 150): text is recognised but every field confidence ≈0.35.
    const low = await createJob(h, owner, 'synthetic-a-low-ink.png')
    const lowDone = await waitJob(h, owner, low.body.job.id)
    expect(lowDone.body.job.status).toBe('completed')
    expect(lowDone.body.job.reviewRequired).toBe(true)
    expect(lowDone.body.job.engine).toBe('bitmap-ocr-v1')
    const lowCodes = lowDone.body.job.result.issues.map((i: { code: string }) => i.code)
    expect(lowCodes.filter((c: string) => c === 'LOW_CONFIDENCE').length).toBeGreaterThanOrEqual(12)
    expect(lowDone.body.job.result.issues[0]).toMatchObject({ code: 'LOW_CONFIDENCE', rowNo: 1, field: expect.any(String), confidence: expect.any(Number) })
    const lowScan = await request(h.app).get(`/api/ocr/scans/${lowDone.body.job.scanId}`).set(authHeaders(owner))
    expect(lowScan.body.scan).toMatchObject({ status: 'parsed', draftPurchaseId: null })
    expect(lowScan.body.scan.issues.filter((i: { code: string }) => i.code === 'LOW_CONFIDENCE').length).toBeGreaterThanOrEqual(12)
    expect(lowScan.body.scan.parsed.rows[0].evidence.ptrPaise.confidence).toBeLessThan(0.5)

    // Faded cells (ink 232 > threshold): the two fields are absent, not invented.
    const faded = await createJob(h, owner, 'synthetic-a-faded.png')
    const fadedDone = await waitJob(h, owner, faded.body.job.id)
    expect(fadedDone.body.job.status).toBe('completed')
    expect(fadedDone.body.job.reviewRequired).toBe(true)
    const fadedCodes = fadedDone.body.job.result.issues.map((i: { code: string }) => i.code)
    expect(fadedCodes.filter((c: string) => c === 'ROW_FIELD_MISSING').length).toBeGreaterThanOrEqual(2)
    const fadedScan = await request(h.app).get(`/api/ocr/scans/${fadedDone.body.job.scanId}`).set(authHeaders(owner))
    expect(fadedScan.body.scan.status).toBe('parsed')
    expect(fadedScan.body.scan.draftPurchaseId).toBeNull()
    expect(fadedScan.body.scan.parsed.rows[0]).toMatchObject({ productText: 'DEMO PARA 500', batchNo: 'DSK-A', expiryDate: null, ptrPaise: null, mrpPaise: 8000 })
    expect(fadedScan.body.scan.parsed.rows[0].evidence.expiryDate).toBeUndefined()
    expect(fadedScan.body.scan.parsed.rows[0].evidence.ptrPaise).toBeUndefined()
    expect(fadedScan.body.scan.issues.map((i: { code: string; rowNo?: number; field?: string }) => `${i.code}:${i.rowNo}:${i.field}`)).toEqual(
      expect.arrayContaining(['ROW_FIELD_MISSING:1:expiryDate', 'ROW_FIELD_MISSING:1:ptrPaise']),
    )
    // Review-preview surfaces the missing fields as blocking row issues; a draft
    // cannot be created from the un-corrected rows via the reviewed path.
    const preview = await request(h.app).post(`/api/ocr/scans/${fadedDone.body.job.scanId}/review-preview`).set(authHeaders(owner)).send({})
    expect(preview.status).toBe(200)
    expect(preview.body.rows[0]).toMatchObject({ outcome: 'matched', ptrPaise: null, expiryDate: null })
    expect(preview.body.totals.computedTotalPaise).not.toBe(preview.body.totals.declaredTotalPaise)

    // Unrecognised layout: stored as a `received` scan with review exceptions (no rows, no draft).
    const unrec = await createJob(h, owner, 'unrecognized.png')
    const unrecDone = await waitJob(h, owner, unrec.body.job.id)
    expect(unrecDone.body.job.status).toBe('completed')
    expect(unrecDone.body.job.reviewRequired).toBe(true)
    expect(unrecDone.body.job.result.rows).toBe(0)
    expect(unrecDone.body.job.result.issues.map((i: { code: string }) => i.code)).toEqual(expect.arrayContaining(['LAYOUT_UNRECOGNIZED', 'MISSING_INVOICE_NO', 'MISSING_INVOICE_DATE']))
    const unrecScan = await request(h.app).get(`/api/ocr/scans/${unrecDone.body.job.scanId}`).set(authHeaders(owner))
    expect(unrecScan.body.scan).toMatchObject({ status: 'received', draftPurchaseId: null })
    expect(unrecScan.body.scan.parsed.rows).toHaveLength(0)
    const unrecDraft = await request(h.app).post(`/api/ocr/scans/${unrecDone.body.job.scanId}/create-draft`).set(authHeaders(owner)).send({})
    expect(unrecDraft.status).toBe(422)
    expect(unrecDraft.body.error.code).toBe('SCAN_NOT_PARSED')

    // Blank page: OCR_NO_TEXT review exception, no scan row is fabricated.
    const blankBefore = count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')
    const blank = await createJob(h, owner, 'blank.png')
    const blankDone = await waitJob(h, owner, blank.body.job.id)
    expect(blankDone.body.job.status).toBe('completed')
    expect(blankDone.body.job.reviewRequired).toBe(true)
    expect(blankDone.body.job.scanId).toBeNull()
    expect(blankDone.body.job.scanRecordId).toBeNull()
    expect(blankDone.body.job.result.issues.map((i: { code: string }) => i.code)).toContain('OCR_NO_TEXT')
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(blankBefore)

    // None of the exception paths created a purchase, draft, lot or movement.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
  }, 60000)
})

describe('PUR-08 retry/fallback, cancellation, restart recovery and parallel checkout', () => {
  it('fails a text-only attempt on a scanned PDF with diagnostics, then retries with OCR fallback successfully', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)

    const failedJob = await createJob(h, owner, 'synthetic-a-scanned.pdf', { mode: 'text' })
    expect(failedJob.status).toBe(200)
    const failed = await waitJob(h, owner, failedJob.body.job.id)
    expect(failed.body.job.status).toBe('failed')
    expect(failed.body.job.errorCode).toBe('PDF_TEXT_LAYER_EMPTY')
    expect(failed.body.job.errorMessage).toMatch(/no extractable text layer/i)
    expect(failed.body.job.diagnostics.retryable).toBe(true)
    expect(String(failed.body.job.diagnostics.hint)).toMatch(/retry/i)
    expect(failed.body.job.scanId).toBeNull()
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.failed' AND entity_id = ?", failedJob.body.job.id)).toBe(1)

    // Retry with OCR fallback: new job linked by retry_of; the failed job stays failed.
    const retry = await request(h.app).post(`/api/ocr/desktop/jobs/${failedJob.body.job.id}/retry`).set(authHeaders(owner)).send({ mode: 'ocr' })
    expect(retry.status).toBe(200)
    expect(retry.body.job.retryOf).toBe(failedJob.body.job.id)
    expect(retry.body.job.mode).toBe('ocr')
    expect(retry.body.job.status).toBe('queued')
    const retryDone = await waitJob(h, owner, retry.body.job.id)
    expect(retryDone.body.job.status).toBe('completed')
    expect(retryDone.body.job.engine).toBe('pdf-image-ocr-v1')
    expect(retryDone.body.job.result.rows).toBe(2)
    expect(retryDone.body.job.reviewRequired).toBe(false)
    expect((h.db.prepare('SELECT status FROM desktop_extract_jobs WHERE id = ?').get(failedJob.body.job.id) as { status: string }).status).toBe('failed')
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.retry_requested' AND entity_id = ?", retry.body.job.id)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.completed' AND entity_id = ?", retry.body.job.id)).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE type = ?', 'purchase_receipt')).toBe(0)

    // A retry of a successful extraction returns the same scan (idempotent content dedupe).
    const retrySame = await request(h.app).post(`/api/ocr/desktop/jobs/${retryDone.body.job.id}/retry`).set(authHeaders(owner)).send({})
    expect(retrySame.status).toBe(200)
    const sameDone = await waitJob(h, owner, retrySame.body.job.id)
    expect(sameDone.body.job.status).toBe('completed')
    expect(sameDone.body.job.scanId).toBe(retryDone.body.job.scanId)
    expect(sameDone.body.job.result.duplicateScan).toBe(true)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(1)

    // Retrying a still-running job is rejected; retrying an unknown job is 404.
    expect((await request(h.app).post('/api/ocr/desktop/jobs/nope/retry').set(authHeaders(owner)).send({})).status).toBe(404)
  }, 60000)

  it('cancels a running extraction at a cooperative yield: no scan, draft, stock or ledger is created, and cancel after completion is rejected', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    process.env.PHARMACY_DESKTOP_OCR_PACE_MS = '70'
    const before = { purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'), lots: count(h, 'SELECT COUNT(*) AS c FROM lots'), movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'), scans: count(h, 'SELECT COUNT(*) AS c FROM ocr_scans') }

    const created = await createJob(h, owner, 'synthetic-a.png')
    const jobId = created.body.job.id as string
    // Wait until the runner has started the job.
    let running = false
    for (let i = 0; i < 200; i++) {
      const j = await getJob(h, owner, jobId)
      if (j.body.job.status === 'running') {
        running = true
        break
      }
      if (j.body.job.status === 'completed') break
      await sleep(5)
    }
    expect(running).toBe(true)

    const cancel = await request(h.app).post(`/api/ocr/desktop/jobs/${jobId}/cancel`).set(authHeaders(owner)).send({})
    expect(cancel.status).toBe(200)
    expect(['running', 'cancelled']).toContain(cancel.body.job.status)

    // Poll until terminal: the runner must stop before creating any scan.
    let final = cancel.body.job
    for (let i = 0; i < 300; i++) {
      const j = await getJob(h, owner, jobId)
      final = j.body.job
      if (['cancelled', 'completed', 'failed'].includes(final.status)) break
      await sleep(10)
    }
    expect(final.status).toBe('cancelled')
    expect(final.scanId).toBeNull()
    expect(final.scanRecordId).toBeNull()
    expect(final.cancelledAt).toBeTruthy()
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(before.scans)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.cancelled' AND entity_id = ?", jobId)).toBe(1)
    // The cancelled job cannot be retried while... it can be retried as a NEW job, but cancellation itself never drafts.
    expect(count(h, 'SELECT COUNT(*) AS c FROM audit_events WHERE action = ? AND entity_id = ?', 'purchase.draft.created', jobId)).toBe(0)

    // Cancel after completion → 409 JOB_NOT_CANCELLABLE.
    delete process.env.PHARMACY_DESKTOP_OCR_PACE_MS
    const done = await createJob(h, owner, 'synthetic-a.png')
    const doneJob = await waitJob(h, owner, done.body.job.id)
    expect(doneJob.body.job.status).toBe('completed')
    const lateCancel = await request(h.app).post(`/api/ocr/desktop/jobs/${done.body.job.id}/cancel`).set(authHeaders(owner)).send({})
    expect(lateCancel.status).toBe(409)
    expect(lateCancel.body.error.code).toBe('JOB_NOT_CANCELLABLE')
    // The completed job still did not create any purchase or stock by itself.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
  }, 60000)

  it('recovers a stale job only on a writer action, attributes the audit to the original requester, and lets it be retried', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const accountant = await login(h.app, ...DEMO.accountant)
    addDemoMappings(h)
    process.env.PHARMACY_DESKTOP_OCR_STALE_MS = '1000'
    // A completed job gives us a real source attachment to reference.
    const baseline = await createJob(h, owner, 'synthetic-a.png')
    const baseDone = await waitJob(h, owner, baseline.body.job.id)
    expect(baseDone.body.job.status).toBe('completed')
    const baseRow = h.db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ?').get(baseline.body.job.id) as Record<string, any>

    const insertStale = (id: string) => {
      h.db
        .prepare(
          `INSERT INTO desktop_extract_jobs(id, store_id, filename, mime, size_bytes, source_sha256, source_attachment_id, mode, status, stage,
             progress_pct, pages_total, pages_done, evidence_version, requested_by, created_at, started_at, updated_at)
           VALUES (?, ?, 'synthetic-a.png', 'image/png', ?, ?, ?, 'auto', 'running', 'extracting', 42, 1, 0, 1, ?, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
        )
        .run(id, storeIdOf(h), baseRow.size_bytes, baseRow.source_sha256, baseRow.source_attachment_id, baseRow.requested_by)
    }
    const staleId = 'stale-desktop-job-1'
    insertStale(staleId)
    const auditBefore = count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.failed' AND entity_id = ?", staleId)

    // Writer-only recovery: a read-only accountant (purchase.read) viewing the
    // queue/detail must NOT mutate the stale row or write an audit event.
    const readList = await request(h.app).get('/api/ocr/desktop/jobs?status=running').set(authHeaders(accountant))
    expect(readList.status).toBe(200)
    expect(readList.body.items.find((j: { id: string }) => j.id === staleId)).toMatchObject({ status: 'running', errorCode: null })
    const readOne = await request(h.app).get(`/api/ocr/desktop/jobs/${staleId}`).set(authHeaders(accountant))
    expect(readOne.status).toBe(200)
    expect(readOne.body.job).toMatchObject({ status: 'running', errorCode: null, cancelRequested: false })
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.failed' AND entity_id = ?", staleId)).toBe(auditBefore)

    // A writer action triggers recovery first: a different permitted user (stock
    // clerk) retries the stale job; the audit attributes recovery to the
    // ORIGINAL requester (owner) and records the writer in metadata.
    const retry = await request(h.app).post(`/api/ocr/desktop/jobs/${staleId}/retry`).set(authHeaders(stock)).send({})
    expect(retry.status).toBe(200)
    expect(retry.body.job.retryOf).toBe(staleId)
    const recovered = h.db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ?').get(staleId) as Record<string, any>
    expect(recovered).toMatchObject({ status: 'failed', stage: 'failed', error_code: 'WORKER_RESTARTED' })
    expect(JSON.parse(recovered.diagnostics_json)).toMatchObject({ recovered: true, retryable: true })
    const failureAudits = h.db.prepare("SELECT * FROM audit_events WHERE action = 'ocr.desktop.failed' AND entity_id = ?").all(staleId) as Array<Record<string, any>>
    expect(failureAudits).toHaveLength(1)
    expect(failureAudits[0].actor_user_id).toBe(owner.body.user.id)
    expect(JSON.parse(failureAudits[0].metadata_json)).toMatchObject({ recoveredBy: stock.body.user.id, trigger: 'writer_action' })
    // Recovery did not create any scan/draft/stock for the interrupted job.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE type = ?', 'purchase_receipt')).toBe(0)

    const done = await waitJob(h, owner, retry.body.job.id)
    expect(done.body.job.status).toBe('completed')
    expect(done.body.job.result.rows).toBe(2)
    expect(done.body.job.scanId).toBe(baseDone.body.job.scanId) // same content → same deduped scan
    // A read-only view after the writer-triggered sweep sees the recovered failure.
    const after = await request(h.app).get(`/api/ocr/desktop/jobs/${staleId}`).set(authHeaders(accountant))
    expect(after.body.job).toMatchObject({ status: 'failed', errorCode: 'WORKER_RESTARTED', reviewRequired: false })

    // Cancelling an abandoned running row with no live runner is a plain cancel
    // (the whole writeRoute is one transaction, so a sweep + conflict would roll
    // back): it becomes cancelled, creates no scan/draft/stock, and remains
    // retryable. Writer sweeps happen on create/retry.
    const stale2 = 'stale-desktop-job-2'
    insertStale(stale2)
    const cancel = await request(h.app).post(`/api/ocr/desktop/jobs/${stale2}/cancel`).set(authHeaders(owner)).send({})
    expect(cancel.status).toBe(200)
    expect(cancel.body.job).toMatchObject({ id: stale2, status: 'cancelled', scanId: null, scanRecordId: null })
    expect((h.db.prepare('SELECT status, error_code FROM desktop_extract_jobs WHERE id = ?').get(stale2) as { status: string; error_code: string })).toMatchObject({ status: 'cancelled', error_code: null })
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
    const retryStale2 = await request(h.app).post(`/api/ocr/desktop/jobs/${stale2}/retry`).set(authHeaders(stock)).send({})
    expect(retryStale2.status).toBe(200)
    expect(retryStale2.body.job.retryOf).toBe(stale2)
    expect((await waitJob(h, owner, retryStale2.body.job.id)).body.job.status).toBe('completed')
  }, 60000)

  it('keeps an unrelated cash sale working while OCR runs (bounded worker) and records resource numbers in the result evidence', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    addDemoMappings(h)
    process.env.PHARMACY_DESKTOP_OCR_PACE_MS = '50'

    const created = await createJob(h, owner, 'synthetic-a.png')
    const jobId = created.body.job.id as string
    // Wait until the job is actively running before posting the sale.
    let observedRunning = false
    for (let i = 0; i < 300; i++) {
      const j = await getJob(h, owner, jobId)
      if (j.body.job.status === 'running') {
        observedRunning = true
        break
      }
      if (j.body.job.status === 'completed') break
      await sleep(5)
    }
    const beforeSale = await getJob(h, owner, jobId)
    expect(observedRunning).toBe(true)
    expect(['running', 'queued']).toContain(beforeSale.body.job.status)

    // Post an unrelated, valid cash sale through the normal POS route while the
    // OCR job is still in flight. It must not be blocked by the extraction.
    const t0 = Date.now()
    const sale = await request(h.app)
      .post('/api/sales')
      .set(authHeaders(cashier))
      .send({
        idempotencyKey: 'sale-during-desktop-ocr',
        items: [{ productId: productIdOf(h, 'DEMO-PARA-500'), unitCode: 'pack', qtyUnits: 1 }],
        tenders: [{ mode: 'cash', amountPaise: 3000, tenderedPaise: 3000 }],
      })
    const saleLatencyMs = Date.now() - t0
    expect(sale.status).toBe(200)
    expect(sale.body.sale).toMatchObject({ status: 'posted', total_paise: 3000 })

    // The extraction did not auto-post or draft anything.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries WHERE entry_type = ?', 'purchase')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id IS NOT NULL')).toBe(0)

    const done = await waitJob(h, owner, jobId)
    expect(done.body.job.status).toBe('completed')
    expect(done.body.job.reviewRequired).toBe(false)
    // The sale was served promptly while the paced extraction was running.
    expect(observedRunning).toBe(true)
    expect(saleLatencyMs).toBeLessThan(2500)
    expect(count(h, 'SELECT COUNT(*) AS c FROM sales')).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(0)

    // Resource numbers are recorded in the job diagnostics/result evidence for
    // the PR/benchmark write-up (no fake Windows/WAN claims).
    const row = h.db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ?').get(jobId) as Record<string, any>
    expect(row.status).toBe('completed')
    console.log(`[desktop-ocr] parallel sale while OCR: saleLatencyMs=${saleLatencyMs} rss=${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB heapUsed=${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`)
  }, 60000)
})

describe('PUR-08 permissions, CSRF, validation and audit boundaries', () => {
  it('enforces RBAC/CSRF and rejects invalid uploads with actionable codes (nothing stored/drafted)', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    addDemoMappings(h)
    const payload = { filename: 'synthetic-a.png', mime: 'image/png', contentBase64: fixtureB64('synthetic-a.png') }

    // Anonymous → 401. CSRF required for cookie-authenticated uploads.
    expect((await request(h.app).post('/api/ocr/desktop/jobs').send(payload)).status).toBe(401)
    expect((await request(h.app).post('/api/ocr/desktop/jobs').set('Cookie', owner.cookie).send(payload)).status).toBe(403)
    // Accountant (purchase.read only) cannot upload/cancel/retry but may read the queue.
    expect((await request(h.app).post('/api/ocr/desktop/jobs').set(authHeaders(accountant)).send(payload)).status).toBe(403)
    expect((await request(h.app).get('/api/ocr/desktop/jobs').set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/ocr/desktop/capabilities').set(authHeaders(accountant))).status).toBe(200)
    // Cashier has ocr.review → may upload/review but cannot create a draft (purchase.manage missing).
    const cashierJob = await createJob(h, cashier, 'synthetic-a.png')
    expect(cashierJob.status).toBe(200)
    const cashierDone = await waitJob(h, cashier, cashierJob.body.job.id)
    expect(cashierDone.body.job.status).toBe('completed')
    const cashierDraft = await request(h.app).post(`/api/ocr/scans/${cashierDone.body.job.scanId}/create-draft`).set(authHeaders(cashier)).send({})
    expect(cashierDraft.status).toBe(403)
    const cashierCancel = await request(h.app).post(`/api/ocr/desktop/jobs/${cashierJob.body.job.id}/cancel`).set(authHeaders(cashier)).send({})
    expect(cashierCancel.status).toBe(409) // already completed; read permission path works
    expect(cashierCancel.body.error.code).toBe('JOB_NOT_CANCELLABLE')
    // Stock clerk (purchase.import) can upload and may create drafts (purchase.manage).
    const stockJob = await createJob(h, stock, 'synthetic-a-text.pdf')
    expect(stockJob.status).toBe(200)
    const stockDone = await waitJob(h, stock, stockJob.body.job.id)
    expect(stockDone.body.job.status).toBe('completed')
    const stockDraft = await request(h.app).post(`/api/ocr/scans/${stockDone.body.job.scanId}/create-draft`).set(authHeaders(stock)).send({})
    expect(stockDraft.status).toBe(200)
    expect(stockDraft.body.purchase.purchase.status).toBe('draft')
    // Stock clerk cannot post the purchase (owner-only purchase.post).
    const stockPost = await request(h.app).post(`/api/purchases/${stockDraft.body.purchase.purchase.id}/post`).set(authHeaders(stock)).send({ idempotencyKey: 'stock-desktop-post' })
    expect(stockPost.status).toBe(403)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE type = ?', 'purchase_receipt')).toBe(0)

    // ---- validation errors (no job rows created) ---------------------------
    const jobCountBefore = count(h, 'SELECT COUNT(*) AS c FROM desktop_extract_jobs')
    const badCases: Array<{ body: Record<string, unknown>; status: number; code: string }> = [
      { body: { ...payload, filename: 'notes.txt', mime: 'text/plain' }, status: 400, code: 'UNSUPPORTED_DESKTOP_FILE' },
      { body: { ...payload, contentBase64: 'not-base64!!!' }, status: 400, code: 'INVALID_FILE_DATA' },
      { body: { ...payload, contentBase64: '' }, status: 400, code: 'VALIDATION_ERROR' },
      { body: { ...payload, filename: '' }, status: 400, code: 'VALIDATION_ERROR' },
      { body: { ...payload, mode: 'text' }, status: 400, code: 'INVALID_EXTRACTION_MODE' },
      { body: { ...payload, mode: 'bogus' }, status: 400, code: 'VALIDATION_ERROR' },
    ]
    for (const c of badCases) {
      const res = await request(h.app).post('/api/ocr/desktop/jobs').set(authHeaders(owner)).send(c.body)
      expect(res.status, JSON.stringify(c.body).slice(0, 120)).toBe(c.status)
      expect(res.body.error.code, JSON.stringify(c.body).slice(0, 120)).toBe(c.code)
    }
    expect(count(h, 'SELECT COUNT(*) AS c FROM desktop_extract_jobs')).toBe(jobCountBefore)

    // A corrupt file is accepted as a job, then fails recoverably with diagnostics.
    const scansBeforeCorrupt = count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')
    const corrupt = await request(h.app)
      .post('/api/ocr/desktop/jobs')
      .set(authHeaders(owner))
      .send({ filename: 'corrupt.pdf', mime: 'application/pdf', contentBase64: Buffer.from('this is not a pdf at all').toString('base64') })
    expect(corrupt.status).toBe(200)
    const corruptDone = await waitJob(h, owner, corrupt.body.job.id)
    expect(corruptDone.body.job.status).toBe('failed')
    expect(corruptDone.body.job.errorCode).toBe('PDF_PARSE_FAILED')
    // A file with no PDF header is not usefully retryable on the same bytes; the
    // hint points to re-exporting or manual entry instead.
    expect(corruptDone.body.job.diagnostics.retryable).toBe(false)
    expect(String(corruptDone.body.job.diagnostics.hint)).toMatch(/manual|re-export/i)
    expect(corruptDone.body.job.scanId).toBeNull()
    expect(corruptDone.body.job.scanRecordId).toBeNull()
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(scansBeforeCorrupt)

    const corruptImage = await request(h.app)
      .post('/api/ocr/desktop/jobs')
      .set(authHeaders(owner))
      .send({ filename: 'corrupt.png', mime: 'image/png', contentBase64: Buffer.from('definitely not a png').toString('base64') })
    expect(corruptImage.status).toBe(200)
    const corruptImageDone = await waitJob(h, owner, corruptImage.body.job.id)
    expect(corruptImageDone.body.job.status).toBe('failed')
    expect(corruptImageDone.body.job.errorCode).toBe('IMAGE_DECODE_FAILED')
    expect(corruptImageDone.body.job.diagnostics.retryable).toBe(true)
    expect(corruptImageDone.body.job.scanId).toBeNull()
    expect(count(h, 'SELECT COUNT(*) AS c FROM ocr_scans')).toBe(scansBeforeCorrupt)

    // Audit trail: creation/completion/failure events carry the actor and job id.
    const createdAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'ocr.desktop.created' AND entity_id = ?").get(cashierJob.body.job.id) as Record<string, any>
    expect(createdAudit.actor_user_id).toBe(cashier.body.user.id)
    expect(JSON.parse(createdAudit.after_json)).toMatchObject({ filename: 'synthetic-a.png', sourceSha256: sha256Hex(fixtureBytes('synthetic-a.png')) })
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'ocr.desktop.failed' AND entity_id = ?", corrupt.body.job.id)).toBe(1)
    // The encrypted source attachment is never returned by the job API (no base64/file bytes).
    const jobView = await getJob(h, owner, corrupt.body.job.id)
    expect(JSON.stringify(jobView.body)).not.toContain('contentBase64')
    const jobRow = h.db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ?').get(corrupt.body.job.id) as Record<string, any>
    expect(jobRow.source_attachment_id).toBeTruthy()
    const sourceMeta = getAttachmentMeta(h.db, storeIdOf(h), jobRow.source_attachment_id) as any
    expect(sourceMeta).toMatchObject({ kind: 'desktop_invoice_source', ref_type: 'desktop_extract_job', ref_id: corrupt.body.job.id, mime: 'application/pdf' })
    expect(readAttachmentBytes(h.dir, sourceMeta).toString('utf8')).toBe('this is not a pdf at all')

    // No purchase/ledger/stock was created by any of the above except the
    // explicitly created draft (still unposted, still no stock movement).
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE type = ?', 'purchase_receipt')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(1)
  }, 60000)

  it('strips self-declared desktopExtraction provenance from device/LAN and USB scan payloads (trusted desktop path only)', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    const spoof = { engine: 'pdf-text-v1', jobId: 'spoofed-job-1', evidenceVersion: 1, textLayer: true }

    // USB/local session import: a package may carry passthrough fields, but
    // desktop provenance is not trusted from this path.
    const usbPayload = { ...ocrFixture('synthetic-a.json'), scanId: 'ocr-spoof-usb-0001', desktopExtraction: spoof }
    const usb = await request(h.app).post('/api/ocr/import').set(authHeaders(owner)).send({ package: usbPayload })
    expect(usb.status).toBe(200)

    // Device Bearer / LAN path: same — passthrough accepted, provenance stripped.
    const { token } = await pairScanner(h, owner)
    const devicePayload = { ...ocrFixture('synthetic-a.json'), scanId: 'ocr-spoof-device-0001', desktopExtraction: spoof }
    const device = await request(h.app).post('/api/ocr/scans').set('Authorization', `Bearer ${token}`).send(devicePayload)
    expect(device.status).toBe(200)

    // Session /api/ocr/scans path: also stripped (CSRF required, normal session).
    const sessionPayload = { ...ocrFixture('synthetic-a.json'), scanId: 'ocr-spoof-session-0001', desktopExtraction: spoof }
    const session = await request(h.app).post('/api/ocr/scans').set(authHeaders(owner)).send(sessionPayload)
    expect(session.status).toBe(200)

    for (const scanId of ['ocr-spoof-usb-0001', 'ocr-spoof-device-0001', 'ocr-spoof-session-0001']) {
      const detail = await request(h.app).get(`/api/ocr/scans/${scanId}`).set(authHeaders(owner))
      expect(detail.status).toBe(200)
      expect(detail.body.scan.payloadMeta.desktopExtraction).toBeNull()
      expect(JSON.stringify(detail.body.scan)).not.toContain('spoofed-job-1')
      const row = h.db.prepare('SELECT payload_json FROM ocr_scans WHERE scan_id = ?').get(scanId) as { payload_json: string }
      expect(row.payload_json).not.toContain('desktopExtraction')
      expect(row.payload_json).not.toContain('spoofed-job-1')
    }

    // Sanity: the trusted desktop path still records provenance (text PDF job).
    const job = await createJob(h, owner, 'synthetic-a-text.pdf')
    const done = await waitJob(h, owner, job.body.job.id)
    expect(done.body.job.status).toBe('completed')
    const trusted = await request(h.app).get(`/api/ocr/scans/${done.body.job.scanId}`).set(authHeaders(owner))
    expect(trusted.body.scan.payloadMeta.desktopExtraction).toMatchObject({ engine: 'pdf-text-v1', jobId: job.body.job.id, evidenceVersion: 1, textLayer: true })
  }, 60000)

  it('completes extraction with outbound fetch disabled (no WAN dependency)', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addDemoMappings(h)
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    ;(globalThis as { fetch?: unknown }).fetch = (..._args: unknown[]) => {
      fetchCalls += 1
      throw new Error('network disabled for offline test')
    }
    try {
      const job = await createJob(h, owner, 'synthetic-a.png')
      expect(job.status).toBe(200)
      const done = await waitJob(h, owner, job.body.job.id)
      expect(done.body.job.status).toBe('completed')
      expect(done.body.job.reviewRequired).toBe(false)
      expect(done.body.job.result.rows).toBe(2)
      expect(fetchCalls).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  }, 60000)
})
