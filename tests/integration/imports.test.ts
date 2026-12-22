import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import {
  IMPORT_DATASETS,
  IMPORT_TEMPLATES,
  renderImportTemplateCsv,
  type ImportDataset,
  type ImportPreview,
  type PreviewRow,
} from '../../src/server/services/imports'
import { planSaleAllocations } from '../../src/server/services/inventory-core'
import { openingLotReconciliationText } from '../../src/client/format'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function storeIdOf(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id
}

function count(h: TestHarness, table: string): number {
  return Number((h.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c)
}

function countWhere(h: TestHarness, table: string, where: string, ...params: unknown[]): number {
  return Number((h.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...(params as never[])) as { c: number }).c)
}

function one<T = Record<string, unknown>>(h: TestHarness, sql: string, ...params: unknown[]): T {
  return h.db.prepare(sql).get(...(params as never[])) as T
}

function all<T = Record<string, unknown>>(h: TestHarness, sql: string, ...params: unknown[]): T[] {
  return h.db.prepare(sql).all(...(params as never[])) as T[]
}

function esc(value: unknown): string {
  const s = String(value ?? '')
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** Build a CSV from objects keyed by template column key (all template columns present; missing = blank). */
function datasetCsv(dataset: ImportDataset, rows: Array<Record<string, unknown>>): string {
  const def = IMPORT_TEMPLATES[dataset]
  const lines = [def.columns.map((c) => esc(c.label)).join(',')]
  for (const row of rows) lines.push(def.columns.map((c) => esc(row[c.key] ?? '')).join(','))
  return `${lines.join('\r\n')}\r\n`
}

function fileOf(dataset: ImportDataset, rowsOrText: Array<Record<string, unknown>> | string, filename?: string) {
  const content = typeof rowsOrText === 'string' ? rowsOrText : datasetCsv(dataset, rowsOrText)
  return { dataset, filename: filename ?? `${dataset}.csv`, contentBase64: Buffer.from(content, 'utf8').toString('base64') }
}

type Session = Awaited<ReturnType<typeof login>>

function stage(h: TestHarness, session: Session, files: Array<{ dataset: string; filename: string; contentBase64: string }>, extra: Record<string, unknown> = {}) {
  return request(h.app).post('/api/imports').set(authHeaders(session)).send({ files, ...extra })
}

function getBatch(h: TestHarness, session: Session, batchId: string) {
  return request(h.app).get(`/api/imports/${batchId}`).set(authHeaders(session))
}

function patchMapping(h: TestHarness, session: Session, batchId: string, mapping: Record<string, unknown>) {
  return request(h.app).patch(`/api/imports/${batchId}/mapping`).set(authHeaders(session)).send({ mapping })
}

function approve(h: TestHarness, session: Session, batchId: string, key?: string, viaHeader = false) {
  const req = request(h.app).post(`/api/imports/${batchId}/approve`).set(authHeaders(session))
  if (key !== undefined && viaHeader) return req.set('Idempotency-Key', key).send({})
  return req.send(key === undefined ? {} : { idempotencyKey: key })
}

function csvIds(h: TestHarness, dataset: ImportDataset) {
  return all<{ id: string; source_id: string | null; row_no: number; raw_json: string }>(h, 'SELECT id, source_id, row_no, raw_json FROM import_rows WHERE dataset = ? ORDER BY row_no', dataset)
}

const BASE_OPENING_REF = 'OPEN-2026-SUP-01'

/** Template-generated files: the full synthetic starter import (2 products, 4 lots, 1 supplier, 2 customers, 2 balances). */
function templateFiles() {
  return IMPORT_DATASETS.map((dataset) => ({ dataset, filename: `${dataset}-template.csv`, contentBase64: Buffer.from(renderImportTemplateCsv(dataset), 'utf8').toString('base64') }))
}

describe('ON-02 happy path: template-generated opening catalogue, parties, lots and balances', () => {
  it('stages, previews without posting, approves atomically and reconciles opening stock, ledger dues and audit', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const before = {
      products: count(h, 'products'),
      suppliers: count(h, 'suppliers'),
      customers: count(h, 'customers'),
      lots: count(h, 'lots'),
      movements: count(h, 'stock_movements'),
      ledger: count(h, 'ledger_entries'),
      audit: count(h, 'audit_events'),
      applied: count(h, 'import_applied_items'),
    }
    const summaryBefore = (await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))).body

    // Stage all five template files as the stock clerk (purchase.import); owner approves later.
    const staged = await stage(h, stock, templateFiles(), { sourceLabel: 'Opening migration — synthetic template fixture', notes: 'ON-02 acceptance fixture' })
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const batch = staged.body.batch
    const preview = staged.body.preview
    expect(batch.status).toBe('staged')
    expect(batch.rowCount).toBe(11)
    expect(batch.files).toHaveLength(5)
    expect(batch.files.map((f: { dataset: string }) => f.dataset)).toEqual(IMPORT_DATASETS)
    expect(batch.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(preview.summary).toMatchObject({ totalRows: 11, validRows: 11, mappedRows: 0, blockingRows: 0, canApprove: true })
    expect(preview.datasets.products.counts).toMatchObject({ total: 2, valid: 2, error: 0, duplicate: 0, unmatched: 0 })
    expect(preview.datasets.suppliers.counts).toMatchObject({ total: 1, valid: 1 })
    expect(preview.datasets.customers.counts).toMatchObject({ total: 2, valid: 2 })
    expect(preview.datasets.opening_lots.counts).toMatchObject({ total: 4, valid: 4 })
    expect(preview.datasets.opening_balances.counts).toMatchObject({ total: 2, valid: 2 })

    // Reconciliation preview: exact expected opening quantities, valuation and dues.
    const rec = preview.reconciliation
    expect(rec.products.created.map((p: { skuCode: string }) => p.skuCode).sort()).toEqual(['OPEN-DEMO-A-10', 'OPEN-DEMO-B-20'])
    expect(rec.suppliers.created.map((s: { code: string }) => s.code)).toEqual(['SUP-OPEN-1'])
    expect(rec.customers.created.map((c: { name: string }) => c.name).sort()).toEqual(['Opening Demo Clinic', 'Opening Demo Customer'])
    expect(rec.openingLots).toMatchObject({ count: 4, qtyBase: 390, totalCostPaise: 229500, valuationPaise: 229500 })
    expect(rec.openingBalances).toMatchObject({
      count: 2,
      supplierPayablePaise: 1250000,
      supplierAdvancePaise: 0,
      customerReceivablePaise: 240000,
      customerAdvancePaise: 0,
      totalDebitPaise: 1490000,
      totalCreditPaise: 0,
    })
    // Preview target IDs for not-yet-created rows are null; mapped/reused only carry real IDs.
    expect(preview.datasets.opening_lots.rows.every((r: { outcome: string; targetId: string | null }) => r.outcome === 'valid' && r.targetId === null)).toBe(true)
    // The reconciliation sentence shown on the screen is derived from these actual preview rows (not a hardcoded example).
    expect(openingLotReconciliationText({ rows: preview.datasets.opening_lots.rows, qtyBase: rec.openingLots.qtyBase, lotCount: rec.openingLots.count, approved: false })).toBe(
      'Will post as opening movements (type opening, is_opening=1). This batch: 12 packs × 10 = 120 base units; 5 packs × 10 = 50 base units; 6 packs × 20 = 120 base units; 1 box × 100 = 100 base units.',
    )

    // Preview/re-fetch never posts: only staging rows + one staging audit event exist.
    const reread = await getBatch(h, stock, batch.id)
    expect(reread.status).toBe(200)
    expect(reread.body.preview.summary.canApprove).toBe(true)
    expect(count(h, 'products')).toBe(before.products)
    expect(count(h, 'suppliers')).toBe(before.suppliers)
    expect(count(h, 'customers')).toBe(before.customers)
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'stock_movements')).toBe(before.movements)
    expect(count(h, 'ledger_entries')).toBe(before.ledger)
    expect(count(h, 'audit_events')).toBe(before.audit + 1)
    expect(countWhere(h, 'audit_events', "action = 'import.batch_staged'")).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(0)
    expect(count(h, 'import_applied_items')).toBe(before.applied)
    expect(one(h, "SELECT status FROM import_batches WHERE id = ?", batch.id)).toEqual({ status: 'staged' })

    // Approval is owner-only and requires an idempotency key.
    expect((await approve(h, stock, batch.id, 'stock-key')).status).toBe(403)
    expect((await approve(h, await login(h.app, ...DEMO.pharmacist), batch.id, 'ph-key')).status).toBe(403)
    expect((await approve(h, await login(h.app, ...DEMO.cashier), batch.id, 'cash-key')).status).toBe(403)
    expect((await approve(h, owner, batch.id)).status).toBe(400)
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'ledger_entries')).toBe(before.ledger)

    // Approve once (key via Idempotency-Key header to prove the API convention).
    const approved = await approve(h, owner, batch.id, 'opening-import-happy-1', true)
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.batch.status).toBe('approved')
    expect(approved.body.preview.result).toMatchObject({ batchId: batch.id, approvedBy: (owner.body as { user: { id: string } }).user.id })
    expect(approved.body.preview.result.counts).toEqual(preview.counts)
    // Preview-created target IDs are null (dry-run); after approval the reconciliation carries real target IDs.
    expect(approved.body.preview.result.reconciliation.openingLots).toMatchObject({ count: 4, qtyBase: 390, totalCostPaise: 229500, valuationPaise: 229500 })
    expect(approved.body.preview.result.reconciliation.openingBalances).toMatchObject({
      count: 2,
      supplierPayablePaise: 1250000,
      customerReceivablePaise: 240000,
    })
    expect(approved.body.preview.result.reconciliation.products.created.map((p: { skuCode: string; productId: string }) => [p.skuCode, typeof p.productId])).toEqual([['OPEN-DEMO-A-10', 'string'], ['OPEN-DEMO-B-20', 'string']])
    expect(approved.body.preview.result.reconciliation.openingLots.items.every((l: { lotId: string; sourceId: string }) => typeof l.lotId === 'string' && l.sourceId.startsWith('LOT-OPEN-'))).toBe(true)
    expect(approved.body.preview.result.auditEventId).toBeTruthy()
    expect(approved.body.batch.reconciliation.openingLots).toMatchObject({ count: 4, qtyBase: 390, valuationPaise: 229500 })
    // Approved preview rows now carry real target IDs.
    expect(approved.body.preview.datasets.opening_lots.rows.every((r: { outcome: string; targetId: string | null }) => r.outcome === 'valid' && typeof r.targetId === 'string')).toBe(true)

    // Business rows exist exactly once.
    expect(count(h, 'products')).toBe(before.products + 2)
    expect(count(h, 'suppliers')).toBe(before.suppliers + 1)
    expect(count(h, 'customers')).toBe(before.customers + 2)
    expect(count(h, 'lots')).toBe(before.lots + 4)
    expect(count(h, 'stock_movements')).toBe(before.movements + 4)
    expect(count(h, 'ledger_entries')).toBe(before.ledger + 2)
    expect(count(h, 'import_applied_items')).toBe(11)
    expect(countWhere(h, 'import_applied_items', 'batch_id = ?', batch.id)).toBe(11)

    // Products / units / effective classification.
    const prodA = one<{ id: string; sku_code: string; name: string; pack_size_base: number }>(h, "SELECT id, sku_code, name, pack_size_base FROM products WHERE sku_code = 'OPEN-DEMO-A-10'")
    const prodB = one<{ id: string; sku_code: string; name: string; pack_size_base: number }>(h, "SELECT id, sku_code, name, pack_size_base FROM products WHERE sku_code = 'OPEN-DEMO-B-20'")
    expect(prodA.name).toBe('Opening Demo A 10mg')
    expect(prodA.pack_size_base).toBe(10)
    expect(prodB.pack_size_base).toBe(20)
    const units = all<{ code: string; factor_to_base: number; can_sell: number; can_purchase: number }>(h, 'SELECT code, factor_to_base, can_sell, can_purchase FROM product_units WHERE product_id = ? ORDER BY factor_to_base', prodB.id)
    expect(units.map((u) => [u.code, u.factor_to_base, u.can_sell, u.can_purchase])).toEqual([
      ['tablet', 1, 1, 1],
      ['pack', 20, 1, 1],
      ['box', 100, 1, 1],
    ])
    const rule = one<{ hsn: string; gst_rate_bp: number; schedule: string; classification_verified: number; effective_from: string }>(h, 'SELECT hsn, gst_rate_bp, schedule, classification_verified, effective_from FROM product_rules WHERE product_id = ?', prodA.id)
    expect(rule).toMatchObject({ hsn: '30049099', gst_rate_bp: 1200, schedule: 'otc', classification_verified: 1, effective_from: '2026-12-22' })
    expect(all(h, 'SELECT alias FROM product_aliases WHERE product_id = ? ORDER BY alias', prodA.id).map((a) => (a as { alias: string }).alias)).toEqual(['Open A 10', 'Opening Alt A'])

    // Opening lots: exact expiry precision, base quantity conversion, MRP, cost micros, rack, supplier and opening flag.
    const lots = all<Record<string, unknown>>(h, 'SELECT * FROM lots WHERE is_opening = 1 AND batch_no LIKE ? ORDER BY batch_no', 'OPEN-%')
    expect(lots).toHaveLength(4)
    const byBatch = new Map(lots.map((lot) => [String(lot.batch_no), lot]))
    const a1 = byBatch.get('OPEN-A-1')!
    expect(a1).toMatchObject({ product_id: prodA.id, expiry_date: '2027-06-30', expiry_precision: 'day', mrp_paise: 8000, pack_size_base: 10, rack: 'A-10', landed_cost_micros: 500_000_000, received_base_qty: 120, is_opening: 1 })
    expect(byBatch.get('OPEN-A-2')).toMatchObject({ product_id: prodA.id, expiry_date: '2027-10-31', expiry_precision: 'month', mrp_paise: 8200, received_base_qty: 50, landed_cost_micros: 550_000_000 })
    expect(byBatch.get('OPEN-B-1')).toMatchObject({ product_id: prodB.id, expiry_date: '2027-08-31', expiry_precision: 'day', received_base_qty: 120, landed_cost_micros: 350_000_000 })
    expect(byBatch.get('OPEN-B-2')).toMatchObject({ product_id: prodB.id, expiry_date: '2027-09-30', expiry_precision: 'day', received_base_qty: 100, landed_cost_micros: 1_000_000_000 })
    const supplierRow = one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'SUP-OPEN-1'")
    expect(lots.every((lot) => lot.supplier_id === supplierRow.id)).toBe(true)

    // Opening movements are traceable, append-only and exactly one per lot.
    const movements = all<Record<string, unknown>>(h, "SELECT * FROM stock_movements WHERE type = 'opening' AND source_type = 'import_opening' ORDER BY qty_delta")
    expect(movements).toHaveLength(4)
    expect(movements.every((m) => m.source_id === batch.id && m.state === 'saleable' && m.actor_user_id === (owner.body as { user: { id: string } }).user.id && m.business_date === '2026-12-22')).toBe(true)
    expect(movements.map((m) => m.qty_delta).sort((a, b) => Number(a) - Number(b))).toEqual([50, 100, 120, 120])
    expect(String(movements[0].reason)).toContain('Opening stock import')
    expect(countWhere(h, 'stock_movements', 'lot_id IN (SELECT id FROM lots WHERE is_opening = 1 AND batch_no LIKE ?)', 'OPEN-%')).toBe(4)

    // Sale-time availability/FEFO sees the opening lots in expiry order and converts pack/box stock correctly.
    const availabilityA = await request(h.app).get(`/api/products/${prodA.id}/availability`).set(authHeaders(owner))
    expect(availabilityA.body.totalEligibleBase).toBe(170)
    expect(availabilityA.body.lots.map((l: { batchNo: string; saleableBase: number }) => [l.batchNo, l.saleableBase])).toEqual([['OPEN-A-1', 120], ['OPEN-A-2', 50]])
    const availabilityB = await request(h.app).get(`/api/products/${prodB.id}/availability`).set(authHeaders(owner))
    expect(availabilityB.body.totalEligibleBase).toBe(220)
    expect(planSaleAllocations(h.db, { storeId: storeIdOf(h), productId: prodA.id, qtyBase: 170, businessDate: '2026-12-22' }).map((p) => [p.lot.batch_no, p.qtyBase])).toEqual([['OPEN-A-1', 120], ['OPEN-A-2', 50]])
    expect(planSaleAllocations(h.db, { storeId: storeIdOf(h), productId: prodB.id, qtyBase: 220, businessDate: '2026-12-22' }).map((p) => [p.lot.batch_no, p.qtyBase])).toEqual([['OPEN-B-1', 120], ['OPEN-B-2', 100]])

    // Inventory summary reflects the opening quantities/value exactly once.
    const summaryAfter = (await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))).body
    expect(summaryAfter.totals.saleableQtyBase).toBe(summaryBefore.totals.saleableQtyBase + 390)
    expect(summaryAfter.totals.qtyBase).toBe(summaryBefore.totals.qtyBase + 390)
    expect(summaryAfter.totals.saleableValuePaise).toBe(summaryBefore.totals.saleableValuePaise + 229500)
    expect(summaryAfter.totals.lotCount).toBe(summaryBefore.totals.lotCount + 4)
    expect(summaryAfter.totals.productCount).toBe(summaryBefore.totals.productCount + 2)
    // Lot list shows per-lot balances and location for the imported stock.
    const lotList = await request(h.app).get(`/api/inventory/lots?productId=${prodA.id}`).set(authHeaders(owner))
    expect(lotList.body.total).toBe(2)
    expect(lotList.body.items.map((l: { batchNo: string; balances: { saleable: number }; rackDisplay: string }) => [l.batchNo, l.balances.saleable, l.rackDisplay])).toEqual([
      ['OPEN-A-1', 120, 'A-10'],
      ['OPEN-A-2', 50, 'A-10'],
    ])

    // Opening dues: dated append-only ledger entries; no cash movement or payment created.
    expect(count(h, 'payments')).toBe(0)
    expect(count(h, 'cash_movements')).toBe(0)
    const entries = all<Record<string, unknown>>(h, "SELECT * FROM ledger_entries WHERE doc_type = 'opening' ORDER BY amount_paise DESC")
    expect(entries).toHaveLength(2)
    const supEntry = entries.find((e) => e.party_type === 'supplier')!
    expect(supEntry).toMatchObject({ entry_type: 'opening', doc_type: 'opening', doc_id: batch.id, doc_no: BASE_OPENING_REF, doc_date: '2026-12-22', amount_paise: 1250000, party_id: supplierRow.id })
    expect(String(supEntry.description)).toContain('Opening supplier balance import')
    const custEntry = entries.find((e) => e.party_type === 'customer')!
    const custRow = one<{ id: string }>(h, "SELECT id FROM customers WHERE name = 'Opening Demo Customer'")
    expect(custEntry).toMatchObject({ entry_type: 'opening', doc_type: 'opening', doc_id: batch.id, doc_no: 'OPEN-2026-CUST-01', doc_date: '2026-12-22', amount_paise: 240000, party_id: custRow.id })
    const supplierLedger = await request(h.app).get(`/api/ledger/supplier/${supplierRow.id}`).set(authHeaders(owner))
    expect(supplierLedger.status).toBe(200)
    expect(supplierLedger.body.totalBalancePaise).toBe(1250000)
    expect(supplierLedger.body.totalOutstandingPaise).toBe(1250000)
    expect(supplierLedger.body.entries[0]).toMatchObject({ entryType: 'opening', docType: 'opening', docNo: BASE_OPENING_REF, docDate: '2026-12-22', amountPaise: 1250000, outstandingPaise: 1250000 })
    const customerLedger = await request(h.app).get(`/api/ledger/customer/${custRow.id}`).set(authHeaders(owner))
    expect(customerLedger.body.totalBalancePaise).toBe(240000)
    expect(customerLedger.body.entries[0]).toMatchObject({ entryType: 'opening', docType: 'opening', docNo: 'OPEN-2026-CUST-01', amountPaise: 240000 })

    // Audit: staging, mapping (none), approval and each master creation; approval carries reconciliation evidence.
    const approvals = all<{ id: string; after_json: string; before_json: string }>(h, "SELECT id, after_json, before_json FROM audit_events WHERE action = 'import.approved'")
    expect(approvals).toHaveLength(1)
    expect(approvals[0].id).toBe(approved.body.preview.result.auditEventId)
    const auditAfter = JSON.parse(approvals[0].after_json)
    expect(auditAfter).toMatchObject({ status: 'approved', counts: preview.counts })
    expect(auditAfter.reconciliation.openingLots).toMatchObject({ count: 4, qtyBase: 390, valuationPaise: 229500 })
    expect(auditAfter.openingMovementSource).toEqual({ sourceType: 'import_opening', sourceId: batch.id, type: 'opening' })
    expect(auditAfter.openingLedger).toEqual({ entryType: 'opening', docType: 'opening', docId: batch.id })
    expect(JSON.parse(approvals[0].before_json)).toMatchObject({ status: 'staged', contentHash: batch.contentHash })
    expect(countWhere(h, 'audit_events', "action = 'catalog.product.created'")).toBe(2)
    expect(countWhere(h, 'audit_events', "action = 'supplier.created'")).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'customer.created'")).toBe(2)
    expect(countWhere(h, 'audit_events', "action = 'import.batch_staged'")).toBe(1)

    // Retry with the same idempotency key replays the original response without new rows/audit.
    const snapshot = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }
    const replay = await approve(h, owner, batch.id, 'opening-import-happy-1', true)
    expect(replay.status).toBe(200)
    expect(replay.body.batch.status).toBe('approved')
    expect(replay.body.preview.result.auditEventId).toBe(approved.body.preview.result.auditEventId)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }).toEqual(snapshot)

    // Re-approving with a different key is rejected; no duplicate posting.
    const differentKey = await approve(h, owner, batch.id, 'opening-import-different-key')
    expect(differentKey.status).toBe(409)
    expect(differentKey.body.error.code).toBe('BATCH_ALREADY_APPROVED')

    // Re-upload the exact same files: new batch is flagged as a duplicate and approval is refused.
    const reupload = await stage(h, stock, templateFiles())
    expect(reupload.status).toBe(200)
    expect(reupload.body.batch.status).toBe('staged')
    expect(reupload.body.batch.duplicates.approvedBatchId).toBe(batch.id)
    expect(reupload.body.preview.duplicates.approvedBatchId).toBe(batch.id)
    expect(reupload.body.preview.summary.canApprove).toBe(false)
    expect(reupload.body.preview.batchIssues.map((i: { code: string }) => i.code)).toContain('DUPLICATE_IMPORT')
    expect(count(h, 'lots')).toBe(snapshot.lots)
    expect(count(h, 'ledger_entries')).toBe(snapshot.ledger)
    const dupApprove = await approve(h, owner, reupload.body.batch.id, 'opening-import-duplicate-key')
    expect(dupApprove.status).toBe(409)
    expect(dupApprove.body.error.code).toBe('DUPLICATE_IMPORT')
    expect(dupApprove.body.error.details.approvedBatchId).toBe(batch.id)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items') }).toEqual({ products: snapshot.products, lots: snapshot.lots, movements: snapshot.movements, ledger: snapshot.ledger, applied: 11 })
    // The duplicate batch stays staged (not silently approved); it can be cancelled.
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', reupload.body.batch.id)).toEqual({ status: 'staged' })
    const cancelDup = await request(h.app).post(`/api/imports/${reupload.body.batch.id}/cancel`).set(authHeaders(owner)).send({ reason: 'duplicate re-upload' })
    expect(cancelDup.status).toBe(200)
    expect(cancelDup.body.batch.status).toBe('cancelled')

    // Batch list and validation.
    const list = await request(h.app).get('/api/imports').set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect(list.body.items.find((b: { id: string }) => b.id === batch.id).status).toBe('approved')
    expect((await request(h.app).get('/api/imports?status=approved').set(authHeaders(owner))).body.total).toBe(1)
    expect((await request(h.app).get('/api/imports?status=bogus').set(authHeaders(owner))).status).toBe(400)
  })
})

describe('ON-02 source-ID mapping: reuse existing SKU/supplier/customer without overwriting masters', () => {
  it('shows duplicate/unmatched rows with suggestions, resolves mapping, and posts opening stock/balances against existing masters', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const para500 = one<{ id: string; name: string }>(h, "SELECT id, name FROM products WHERE sku_code = 'DEMO-PARA-500'")
    const sup01 = one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'SUP-01'")
    const demoCustomer = one<{ id: string }>(h, "SELECT id FROM customers WHERE phone = '9000000101'")
    const before = { products: count(h, 'products'), suppliers: count(h, 'suppliers'), customers: count(h, 'customers'), lots: count(h, 'lots'), movements: count(h, 'stock_movements') }

    const files = [
      fileOf('products', [
        { sourceId: 'ERP-PARA-500', skuCode: 'DEMO-PARA-500', name: 'Existing Para (mapped row must not overwrite)', packSizeBase: '10', packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc', classificationVerified: 'Yes', classificationSource: 'synthetic mapping test', defaultRack: 'X-01' },
      ]),
      fileOf('opening_lots', [
        { lotSourceId: 'MAP-LOT-1', productSourceId: 'ERP-PARA-500', batchNo: 'ERP-B1', expiry: '31/12/2027', qtyUnits: '3', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '150.00', rack: 'M-01', supplierSourceId: 'ERP-SUP-01' },
      ]),
      fileOf('opening_balances', [
        { sourceId: 'MAP-BAL-1', partyType: 'supplier', partySourceId: 'ERP-SUP-01', balancePaise: '500.00', asOfDate: '2026-12-21', reference: 'MAP-OPEN-1', notes: 'Mapped supplier opening payable' },
        { sourceId: 'MAP-BAL-2', partyType: 'customer', partySourceId: 'ERP-CUST-01', balancePaise: '-100.00', asOfDate: '2026-12-21', reference: 'MAP-ADV-1', notes: 'Mapped customer advance' },
      ]),
    ]
    const staged = await stage(h, stock, files)
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const batchId = staged.body.batch.id
    let preview = staged.body.preview
    expect(preview.summary.canApprove).toBe(false)
    expect(preview.summary.blockingRows).toBe(4)

    // Duplicate product row is never silently merged: explicit mapping suggestion + reason.
    const prodRow = preview.datasets.products.rows[0]
    expect(prodRow.outcome).toBe('duplicate')
    expect(prodRow.issues[0].code).toBe('SKU_EXISTS')
    expect(prodRow.suggestedMapping).toMatchObject({ dataset: 'products', sourceId: 'ERP-PARA-500', targetId: para500.id, matchedOn: 'sku' })
    expect(preview.datasets.opening_lots.rows[0].outcome).toBe('unmatched')
    expect(preview.datasets.opening_lots.rows[0].issues[0].code).toBe('UNMATCHED_PRODUCT')
    expect(preview.datasets.opening_balances.rows[0].issues[0].code).toBe('UNMATCHED_PARTY')
    expect(preview.datasets.opening_balances.rows[1].issues[0].details.partyType).toBe('customer')

    // Invalid mapping targets are rejected at the boundary, never stored.
    for (const [dataset, target] of [['products', 'NO-SUCH-SKU'], ['suppliers', 'NO-SUCH-SUPPLIER'], ['customers', 'NO-SUCH-CUSTOMER']] as const) {
      const key = dataset === 'products' ? 'ERP-PARA-500' : dataset === 'suppliers' ? 'ERP-SUP-01' : 'ERP-CUST-01'
      const bad = await patchMapping(h, stock, batchId, { [dataset]: { [key]: target } })
      expect(bad.status).toBe(400)
      expect(bad.body.error.code).toBe('INVALID_MAPPING')
    }
    expect(one<{ mapping_json: string }>(h, 'SELECT mapping_json FROM import_batches WHERE id = ?', batchId).mapping_json).toBe('{}')

    // Map the product by manual SKU → existing product; the lot now resolves the product but still has unknown supplier.
    const afterProduct = await patchMapping(h, stock, batchId, { products: { 'ERP-PARA-500': 'DEMO-PARA-500' } })
    expect(afterProduct.status, JSON.stringify(afterProduct.body)).toBe(200)
    preview = afterProduct.body.preview
    expect(preview.datasets.products.rows[0]).toMatchObject({ outcome: 'mapped', action: 'reuse', targetId: para500.id })
    expect(preview.datasets.products.counts).toMatchObject({ total: 1, mapped: 1, duplicate: 0, error: 0 })
    const lotAfterProduct = preview.datasets.opening_lots.rows[0]
    expect(lotAfterProduct.outcome).toBe('error')
    expect(lotAfterProduct.issues[0].code).toBe('UNKNOWN_SUPPLIER')
    expect(lotAfterProduct.resolved).toBeNull()
    expect(preview.datasets.opening_balances.rows[0].outcome).toBe('unmatched')
    expect(preview.reconciliation.products).toMatchObject({ created: [], reused: [{ sourceId: 'ERP-PARA-500', productId: para500.id, skuCode: 'DEMO-PARA-500' }] })

    // Map supplier by code and customer by phone; everything is now valid.
    const afterSupplier = await patchMapping(h, stock, batchId, { suppliers: { 'ERP-SUP-01': 'SUP-01' } })
    expect(afterSupplier.status, JSON.stringify(afterSupplier.body)).toBe(200)
    preview = afterSupplier.body.preview
    expect(preview.datasets.opening_lots.rows[0].outcome).toBe('valid')
    expect(preview.datasets.opening_lots.rows[0].resolved).toMatchObject({ productId: para500.id, supplierId: sup01.id, unitCode: 'pack', qtyUnits: 3, qtyBase: 30, totalCostPaise: 15000, valuationPaise: 15000, landedCostMicros: 500_000_000 })
    // The screen's reconciliation sentence must state this batch's 3 packs × 10 = 30, never the 12-strip example.
    const mappedReconText = openingLotReconciliationText({ rows: preview.datasets.opening_lots.rows, qtyBase: preview.reconciliation.openingLots.qtyBase, lotCount: preview.reconciliation.openingLots.count, approved: false })
    expect(mappedReconText).toBe('Will post as opening movements (type opening, is_opening=1). This batch: 3 packs × 10 = 30 base units.')
    expect(mappedReconText).not.toContain('12 strips')
    expect(preview.datasets.opening_balances.rows[0].outcome).toBe('valid')
    expect(preview.datasets.opening_balances.rows[1].outcome).toBe('unmatched')
    expect(preview.summary.canApprove).toBe(false)

    const afterCustomer = await patchMapping(h, stock, batchId, { customers: { 'ERP-CUST-01': '9000000101' } })
    expect(afterCustomer.status, JSON.stringify(afterCustomer.body)).toBe(200)
    preview = afterCustomer.body.preview
    expect(preview.summary).toMatchObject({ totalRows: 4, validRows: 3, mappedRows: 1, blockingRows: 0, canApprove: true })
    expect(preview.reconciliation.products.created).toEqual([])
    expect(preview.reconciliation.suppliers.created).toEqual([])
    expect(preview.reconciliation.customers.created).toEqual([])
    expect(preview.reconciliation.openingLots).toMatchObject({ count: 1, qtyBase: 30, totalCostPaise: 15000, valuationPaise: 15000 })
    expect(preview.reconciliation.openingBalances).toMatchObject({ count: 2, supplierPayablePaise: 50000, customerAdvancePaise: 10000, customerReceivablePaise: 0, supplierAdvancePaise: 0, totalDebitPaise: 50000, totalCreditPaise: 10000 })
    // Mapping is persisted normalized to internal IDs (phone → customer id).
    expect(afterCustomer.body.batch.mapping).toEqual({ products: { 'erp-para-500': para500.id }, suppliers: { 'erp-sup-01': sup01.id }, customers: { 'erp-cust-01': demoCustomer.id } })
    // Mapping edits audit before/after; preview writes nothing.
    expect(countWhere(h, 'audit_events', "action = 'import.mapping_updated'")).toBe(3)
    expect(count(h, 'products')).toBe(before.products)
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'ledger_entries')).toBe(0)

    // Approve: reuse existing masters, create the opening lot + opening ledger entries only.
    const approved = await approve(h, owner, batchId, 'opening-import-mapping-1')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.preview.result.reconciliation).toMatchObject({
      products: { created: [], reused: [{ sourceId: 'ERP-PARA-500', productId: para500.id }] },
      suppliers: { created: [], reused: [] },
      customers: { created: [], reused: [] },
      openingLots: { count: 1, items: [{ sourceId: 'MAP-LOT-1', productId: para500.id, supplierId: sup01.id, qtyBase: 30 }] },
      openingBalances: {
        count: 2,
        items: [
          { sourceId: 'MAP-BAL-1', partyType: 'supplier', partyId: sup01.id, amountPaise: 50000 },
          { sourceId: 'MAP-BAL-2', partyType: 'customer', partyId: demoCustomer.id, amountPaise: -10000 },
        ],
      },
    })
    expect(approved.body.preview.datasets.products.rows[0].targetId).toBe(para500.id)
    expect(approved.body.preview.datasets.opening_lots.rows[0].targetId).toMatch(/^[0-9a-f-]{36}$/)
    const approvedReconText = openingLotReconciliationText({ rows: approved.body.preview.datasets.opening_lots.rows, qtyBase: approved.body.preview.reconciliation.openingLots.qtyBase, lotCount: approved.body.preview.reconciliation.openingLots.count, approved: true })
    expect(approvedReconText).toBe('Posted as opening movements (type opening, is_opening=1). This batch: 3 packs × 10 = 30 base units.')
    expect(approvedReconText).not.toContain('120 base units')

    expect(count(h, 'products')).toBe(before.products)
    expect(count(h, 'suppliers')).toBe(before.suppliers)
    expect(count(h, 'customers')).toBe(before.customers)
    expect(count(h, 'lots')).toBe(before.lots + 1)
    expect(count(h, 'stock_movements')).toBe(before.movements + 1)
    expect(count(h, 'ledger_entries')).toBe(2)
    // Existing master fields are not overwritten by the mapped product row.
    expect(one(h, 'SELECT name, default_rack FROM products WHERE id = ?', para500.id)).toEqual({ name: 'Demo Para 500', default_rack: 'A-01' })
    // Opening lot is attached to the existing product (and keeps its own rack/supplier/cost).
    const lot = one<Record<string, unknown>>(h, "SELECT * FROM lots WHERE batch_no = 'ERP-B1'")
    expect(lot).toMatchObject({ product_id: para500.id, supplier_id: sup01.id, rack: 'M-01', expiry_date: '2027-12-31', expiry_precision: 'day', mrp_paise: 8000, received_base_qty: 30, landed_cost_micros: 500_000_000, is_opening: 1, pack_size_base: 10 })
    const movement = one<Record<string, unknown>>(h, 'SELECT * FROM stock_movements WHERE lot_id = ?', lot.id)
    expect(movement).toMatchObject({ product_id: para500.id, type: 'opening', state: 'saleable', qty_delta: 30, source_type: 'import_opening', source_id: batchId })
    // Existing seeded quantity (220) plus opening 30 = 250 eligible; FEFO keeps the earlier seeded lots first.
    const availability = await request(h.app).get(`/api/products/${para500.id}/availability`).set(authHeaders(owner))
    expect(availability.body.totalEligibleBase).toBe(250)
    expect(availability.body.lots.map((l: { batchNo: string }) => l.batchNo)).toEqual(['DP500-A', 'DP500-B', 'ERP-B1'])
    expect(planSaleAllocations(h.db, { storeId: storeIdOf(h), productId: para500.id, qtyBase: 250, businessDate: '2026-12-22' }).map((p) => p.lot.batch_no)).toContain('ERP-B1')
    // Dated opening ledger entries reference the existing supplier/customer and keep the imported as-of dates.
    const supEntry = one<Record<string, unknown>>(h, "SELECT * FROM ledger_entries WHERE party_type = 'supplier' AND doc_no = 'MAP-OPEN-1'")
    expect(supEntry).toMatchObject({ party_id: sup01.id, entry_type: 'opening', doc_type: 'opening', doc_id: batchId, doc_date: '2026-12-21', amount_paise: 50000 })
    const custEntry = one<Record<string, unknown>>(h, "SELECT * FROM ledger_entries WHERE party_type = 'customer' AND doc_no = 'MAP-ADV-1'")
    expect(custEntry).toMatchObject({ party_id: demoCustomer.id, entry_type: 'opening', doc_type: 'opening', doc_id: batchId, doc_date: '2026-12-21', amount_paise: -10000 })
    expect((await request(h.app).get(`/api/ledger/supplier/${sup01.id}`).set(authHeaders(owner))).body.totalBalancePaise).toBe(50000)
    expect((await request(h.app).get(`/api/ledger/customer/${demoCustomer.id}`).set(authHeaders(owner))).body.totalBalancePaise).toBe(-10000)
  })
})

function rowBySource(preview: ImportPreview, dataset: ImportDataset, sourceId: string, rowNo?: number): PreviewRow {
  const rows = preview.datasets[dataset]?.rows ?? []
  const row = rows.find((r) => r.sourceId === sourceId && (rowNo === undefined || r.rowNo === rowNo))
  if (!row) throw new Error(`row ${dataset}/${sourceId}/${rowNo ?? ''} not found`)
  return row
}

describe('ON-02 row-level validity/conflicts: preview stays a preview and blocks approval', () => {
  it('reports ambiguous pack, unknown supplier, malformed/expired expiry, duplicates and unmatched rows with reasons; nothing is posted', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const before = { products: count(h, 'products'), suppliers: count(h, 'suppliers'), customers: count(h, 'customers'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items'), audit: count(h, 'audit_events') }
    const productBase = { packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc' }
    const lotBase = { productSourceId: 'P-GOOD', expiry: '30/06/2027', qtyUnits: '2', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '100.00' }

    const files = [
      fileOf('products', [
        { sourceId: 'P-GOOD', skuCode: 'GOOD-SKU-1', name: 'Good Import Product', ...productBase, packSizeBase: '10', boxesPerCase: '10', barcode: '8907777700101', defaultRack: 'G-01' },
        { sourceId: 'P-DUP-SKU', skuCode: 'DEMO-PARA-500', name: 'Duplicate SKU row', ...productBase, packSizeBase: '10' },
        { sourceId: 'P-DUP-BC', skuCode: 'NEW-BC-SKU', name: 'Barcode Clash Product', ...productBase, packSizeBase: '10', barcode: '8900000000011' },
        { sourceId: 'P-GOOD', skuCode: 'ANOTHER-SKU', name: 'Duplicate source row', ...productBase, packSizeBase: '10' },
        { sourceId: 'P-BAD-PACK', skuCode: 'BAD-PACK-SKU', name: 'Bad pack row', ...productBase, packSizeBase: 'ten' },
        { sourceId: 'P-BAD-SCHED', skuCode: 'BAD-SCHED-SKU', name: 'Bad schedule row', packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'magic', packSizeBase: '10' },
      ]),
      fileOf('suppliers', [
        { sourceId: 'SUP-01', name: 'Duplicate Existing Supplier', gstin: '27AAACX5678F1Z2', stateCode: '27' },
        { sourceId: 'SUP-BAD-GST', name: 'Bad GST Supplier', gstin: 'BADGSTIN' },
        { sourceId: 'SUP-BAD-TERMS', name: 'Bad Terms Supplier', paymentTermsDays: '400' },
        { sourceId: 'SUP-GOOD-OK', name: 'Good Opening Supplier', gstin: '27AAACX1234E1Z5', stateCode: '27', paymentTermsDays: '30', returnTermsVerified: 'Yes', returnWindowDays: '45' },
      ]),
      fileOf('opening_lots', [
        { lotSourceId: 'LOT-AMBIG', ...lotBase, batchNo: 'AMB-1', unitCode: '', supplierSourceId: 'SUP-01' },
        { lotSourceId: 'LOT-BAD-EXP', ...lotBase, batchNo: 'BADEXP-1', expiry: '32/13/2027' },
        { lotSourceId: 'LOT-UNKNOWN-SUP', ...lotBase, batchNo: 'UNKSUP-1', supplierSourceId: 'SUP-MISSING' },
        { lotSourceId: 'LOT-NO-PRODUCT', productSourceId: 'NO-SUCH-PRODUCT', batchNo: 'NOPROD-1', expiry: '30/06/2027', qtyUnits: '2', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '100.00' },
        { lotSourceId: 'LOT-EXPIRED', ...lotBase, batchNo: 'EXPIRED-1', expiry: '01/01/2020' },
        { lotSourceId: 'LOT-BAD-UNIT', ...lotBase, batchNo: 'BADUNIT-1', unitCode: 'bottle' },
        { lotSourceId: 'LOT-GOOD', ...lotBase, batchNo: 'GOOD-B1', supplierSourceId: 'SUP-01' },
      ]),
      fileOf('opening_balances', [
        { sourceId: 'B-OK', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '100.00', asOfDate: '2026-12-22', reference: 'REF-DUP' },
        { sourceId: 'B-DUP-REF', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '200.00', asOfDate: '2026-12-22', reference: 'REF-DUP' },
        { sourceId: 'B-UNMATCHED', partyType: 'supplier', partySourceId: 'NO-SUCH-SUP', balancePaise: '50.00' },
        { sourceId: 'B-BAD-TYPE', partyType: 'doctor', partySourceId: 'SUP-01', balancePaise: '10.00' },
        { sourceId: 'B-ZERO', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '0.00' },
        { sourceId: 'B-FUTURE', partyType: 'customer', partySourceId: '9000000101', balancePaise: '100.00', asOfDate: '2027-01-01' },
        { sourceId: 'B-BAD-DATE', partyType: 'customer', partySourceId: '9000000101', balancePaise: '100.00', asOfDate: 'not-a-date' },
        { sourceId: 'B-GOOD-CUST', partyType: 'customer', partySourceId: '9000000101', balancePaise: '50.00' },
      ]),
    ]
    const staged = await stage(h, stock, files)
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const batchId = staged.body.batch.id
    const preview = staged.body.preview
    expect(preview.summary.canApprove).toBe(false)
    expect(preview.counts).toEqual({ total: 25, valid: 5, mapped: 0, error: 13, duplicate: 5, unmatched: 2 })
    expect(preview.summary.blockingRows).toBe(20)
    expect(preview.datasets.products.counts).toEqual({ total: 6, valid: 1, mapped: 0, error: 2, duplicate: 3, unmatched: 0 })
    expect(preview.datasets.suppliers.counts).toEqual({ total: 4, valid: 1, mapped: 0, error: 2, duplicate: 1, unmatched: 0 })
    expect(preview.datasets.opening_lots.counts).toEqual({ total: 7, valid: 1, mapped: 0, error: 5, duplicate: 0, unmatched: 1 })
    expect(preview.datasets.opening_balances.counts).toEqual({ total: 8, valid: 2, mapped: 0, error: 4, duplicate: 1, unmatched: 1 })

    // Product duplicates: explicit suggestions and no silent merging.
    const dupSku = rowBySource(preview, 'products', 'P-DUP-SKU')
    expect(dupSku.outcome).toBe('duplicate')
    expect(dupSku.issues[0].code).toBe('SKU_EXISTS')
    expect(dupSku.suggestedMapping).toMatchObject({ dataset: 'products', targetId: one<{ id: string }>(h, "SELECT id FROM products WHERE sku_code = 'DEMO-PARA-500'").id, matchedOn: 'sku' })
    const dupBarcode = rowBySource(preview, 'products', 'P-DUP-BC')
    expect(dupBarcode.outcome).toBe('duplicate')
    expect(dupBarcode.issues[0].code).toBe('BARCODE_AMBIGUOUS')
    expect(dupBarcode.suggestedMapping).toMatchObject({ dataset: 'products', matchedOn: 'barcode' })
    const dupSource = rowBySource(preview, 'products', 'P-GOOD', 4)
    expect(dupSource.outcome).toBe('duplicate')
    expect(dupSource.issues[0].code).toBe('DUPLICATE_SOURCE_ID')
    expect(rowBySource(preview, 'products', 'P-GOOD', 1).outcome).toBe('valid')
    const badPack = rowBySource(preview, 'products', 'P-BAD-PACK')
    expect(badPack.outcome).toBe('error')
    expect(badPack.issues[0]).toMatchObject({ code: 'INVALID_PACK', field: 'packSizeBase' })
    expect(rowBySource(preview, 'products', 'P-BAD-SCHED').issues[0].code).toBe('INVALID_SCHEDULE')

    // Supplier duplicate/code and validation errors.
    const dupSupplier = rowBySource(preview, 'suppliers', 'SUP-01')
    expect(dupSupplier.outcome).toBe('duplicate')
    expect(dupSupplier.issues[0].code).toBe('SUPPLIER_CODE_EXISTS')
    expect(dupSupplier.suggestedMapping).toMatchObject({ dataset: 'suppliers', targetId: one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'SUP-01'").id, matchedOn: 'code' })
    expect(rowBySource(preview, 'suppliers', 'SUP-BAD-GST').issues[0].code).toBe('INVALID_GSTIN')
    expect(rowBySource(preview, 'suppliers', 'SUP-BAD-TERMS').issues[0]).toMatchObject({ code: 'INVALID_TERMS', field: 'paymentTermsDays' })
    expect(rowBySource(preview, 'suppliers', 'SUP-GOOD-OK').outcome).toBe('valid')

    // Opening lots: ambiguous pack, malformed expiry, unknown supplier, unmatched product, expired, unknown unit.
    const ambiguous = rowBySource(preview, 'opening_lots', 'LOT-AMBIG')
    expect(ambiguous.outcome).toBe('error')
    expect(ambiguous.issues[0].code).toBe('AMBIGUOUS_PACK')
    expect(((ambiguous.issues[0].details as { options?: Array<{ code: string }> }).options ?? []).map((o) => o.code)).toEqual(['tablet', 'pack', 'box'])
    const badExpiry = rowBySource(preview, 'opening_lots', 'LOT-BAD-EXP')
    expect(badExpiry.outcome).toBe('error')
    expect(badExpiry.issues[0]).toMatchObject({ code: 'INVALID_EXPIRY', field: 'expiry' })
    expect(badExpiry.issues[0].details).toEqual({ value: '32/13/2027' })
    const unknownSupplier = rowBySource(preview, 'opening_lots', 'LOT-UNKNOWN-SUP')
    expect(unknownSupplier.outcome).toBe('error')
    expect(unknownSupplier.issues[0].code).toBe('UNKNOWN_SUPPLIER')
    expect(unknownSupplier.issues[0].details).toEqual({ reference: 'SUP-MISSING' })
    const unmatchedProduct = rowBySource(preview, 'opening_lots', 'LOT-NO-PRODUCT')
    expect(unmatchedProduct.outcome).toBe('unmatched')
    expect(unmatchedProduct.issues[0].code).toBe('UNMATCHED_PRODUCT')
    expect(rowBySource(preview, 'opening_lots', 'LOT-EXPIRED').issues[0]).toMatchObject({ code: 'EXPIRY_IN_PAST' })
    expect(rowBySource(preview, 'opening_lots', 'LOT-EXPIRED').issues[0].details).toMatchObject({ expiryDate: '2020-01-01', businessDate: '2026-12-22' })
    const badUnit = rowBySource(preview, 'opening_lots', 'LOT-BAD-UNIT')
    expect(badUnit.issues[0].code).toBe('UNKNOWN_UNIT')
    expect(((badUnit.issues[0].details as { availableUnits?: Array<{ code: string }> }).availableUnits ?? []).map((u) => u.code)).toEqual(['tablet', 'pack', 'box'])
    expect(rowBySource(preview, 'opening_lots', 'LOT-GOOD').outcome).toBe('valid')

    // Opening balances: duplicate reference, unmatched party, malformed/future date, zero balance; phone fallback works.
    expect(rowBySource(preview, 'opening_balances', 'B-OK').outcome).toBe('valid')
    const dupRef = rowBySource(preview, 'opening_balances', 'B-DUP-REF')
    expect(dupRef.outcome).toBe('duplicate')
    expect(dupRef.issues[0].code).toBe('DUPLICATE_OPENING_REFERENCE')
    expect(rowBySource(preview, 'opening_balances', 'B-UNMATCHED').outcome).toBe('unmatched')
    expect(rowBySource(preview, 'opening_balances', 'B-UNMATCHED').issues[0].code).toBe('UNMATCHED_PARTY')
    expect(rowBySource(preview, 'opening_balances', 'B-BAD-TYPE').issues[0].code).toBe('INVALID_PARTY_TYPE')
    expect(rowBySource(preview, 'opening_balances', 'B-ZERO').issues[0].code).toBe('ZERO_BALANCE')
    expect(rowBySource(preview, 'opening_balances', 'B-FUTURE').issues[0]).toMatchObject({ code: 'FUTURE_DATE' })
    expect(rowBySource(preview, 'opening_balances', 'B-BAD-DATE').issues[0].code).toBe('INVALID_AS_OF_DATE')
    expect(rowBySource(preview, 'opening_balances', 'B-GOOD-CUST')).toMatchObject({ outcome: 'valid', sourceId: 'B-GOOD-CUST' })
    expect(rowBySource(preview, 'opening_balances', 'B-GOOD-CUST').resolved).toMatchObject({ partyType: 'customer', partyId: one<{ id: string }>(h, "SELECT id FROM customers WHERE phone = '9000000101'").id })

    // Row evidence retains source file/row numbers and raw cell values for correction.
    expect(ambiguous).toMatchObject({ sourceFile: 'opening_lots.csv', sourceRow: 2, raw: { lotSourceId: 'LOT-AMBIG', batchNo: 'AMB-1' } })
    expect(badExpiry.raw.expiry).toBe('32/13/2027')
    expect(badExpiry.sourceRow).toBe(3)
    expect(preview.reconciliation.openingLots).toMatchObject({ count: 1, qtyBase: 20, totalCostPaise: 10000, valuationPaise: 10000 })
    expect(preview.reconciliation.openingBalances).toMatchObject({ count: 2, supplierPayablePaise: 10000, customerReceivablePaise: 5000 })
    expect(preview.reconciliation.products.created.map((p: { skuCode: string }) => p.skuCode)).toEqual(['GOOD-SKU-1'])
    expect(preview.reconciliation.suppliers.created.map((s: { code: string }) => s.code)).toEqual(['SUP-GOOD-OK'])

    // Approval is refused as not-ready; nothing from the valid rows is posted either.
    const refused = await approve(h, owner, batchId, 'opening-import-errors-1')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('IMPORT_NOT_READY')
    expect(refused.body.error.details.summary.canApprove).toBe(false)
    expect(refused.body.error.details.blockingRows.length).toBeGreaterThanOrEqual(20)
    expect(refused.body.error.details.blockingRows.map((r: { issues: Array<{ code: string }> }) => r.issues[0].code)).toEqual(expect.arrayContaining(['AMBIGUOUS_PACK', 'UNKNOWN_SUPPLIER', 'INVALID_EXPIRY']))
    expect(count(h, 'products')).toBe(before.products)
    expect(count(h, 'suppliers')).toBe(before.suppliers)
    expect(count(h, 'customers')).toBe(before.customers)
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'stock_movements')).toBe(before.movements)
    expect(count(h, 'ledger_entries')).toBe(before.ledger)
    expect(count(h, 'import_applied_items')).toBe(before.applied)
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(0)
    expect(count(h, 'audit_events')).toBe(before.audit + 1)
    expect(countWhere(h, 'products', "sku_code = 'GOOD-SKU-1'")).toBe(0)
    expect(countWhere(h, 'suppliers', "code = 'SUP-GOOD-OK'")).toBe(0)
    expect(countWhere(h, 'lots', "batch_no = 'GOOD-B1'")).toBe(0)
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', batchId)).toEqual({ status: 'staged' })
    // Re-fetching the preview is still side-effect free and identical in counts.
    const again = await getBatch(h, owner, batchId)
    expect(again.body.preview.counts).toEqual(preview.counts)
    expect(count(h, 'audit_events')).toBe(before.audit + 1)
  })
})

describe('ON-02 interruption, idempotent retry and duplicate guards', () => {
  it('rolls back a mid-approval failure entirely, then retries with the same key exactly once', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const before = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items'), audit: count(h, 'audit_events'), idempotency: count(h, 'idempotency_keys') }
    const files = [
      fileOf('products', [{ sourceId: 'P-ROLL-1', skuCode: 'ROLL-SKU-1', name: 'Rollback Demo Product', packSizeBase: '10', packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc', classificationVerified: 'Yes', classificationSource: 'synthetic rollback fixture', barcode: '8907777700201' }]),
      fileOf('opening_lots', [{ lotSourceId: 'ROLL-LOT-1', productSourceId: 'P-ROLL-1', batchNo: 'ROLL-B1', expiry: '30/06/2027', qtyUnits: '2', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '100.00', rack: 'R-01', supplierSourceId: 'SUP-01' }]),
      fileOf('opening_balances', [{ sourceId: 'ROLL-BAL-1', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '250.00', asOfDate: '2026-12-22', reference: 'ROLL-REF-1' }]),
    ]
    const staged = await stage(h, stock, files)
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const batchId = staged.body.batch.id
    expect(staged.body.preview.summary.canApprove).toBe(true)

    // Inject a DB failure at the very end of approval (after rows+lot+ledger writes, at the approval audit insert).
    h.db.exec("CREATE TRIGGER test_interrupt_import_approval BEFORE INSERT ON audit_events WHEN NEW.action = 'import.approved' BEGIN SELECT RAISE(ABORT, 'simulated interruption during opening import approval'); END;")
    const failed = await approve(h, owner, batchId, 'rollback-key-1')
    expect(failed.status).toBe(500)
    expect(failed.body.error.code).toBe('INTERNAL_ERROR')

    // Nothing from the interrupted transaction survived: no product, lot, movement, ledger, applied keys, idempotency key or approval audit.
    expect(count(h, 'products')).toBe(before.products)
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'stock_movements')).toBe(before.movements)
    expect(count(h, 'ledger_entries')).toBe(before.ledger)
    expect(count(h, 'import_applied_items')).toBe(before.applied)
    expect(count(h, 'idempotency_keys')).toBe(before.idempotency)
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(0)
    expect(count(h, 'audit_events')).toBe(before.audit + 1) // staging audit only
    expect(countWhere(h, 'products', "sku_code = 'ROLL-SKU-1'")).toBe(0)
    expect(countWhere(h, 'lots', "batch_no = 'ROLL-B1'")).toBe(0)
    expect(countWhere(h, 'ledger_entries', "doc_no = 'ROLL-REF-1'")).toBe(0)
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', batchId)).toEqual({ status: 'staged' })
    const stillReady = await getBatch(h, owner, batchId)
    expect(stillReady.body.preview.summary.canApprove).toBe(true)

    // Remove the injected failure; retry with the SAME idempotency key. The rows post exactly once.
    h.db.exec('DROP TRIGGER test_interrupt_import_approval')
    const retried = await approve(h, owner, batchId, 'rollback-key-1')
    expect(retried.status, JSON.stringify(retried.body)).toBe(200)
    expect(retried.body.batch.status).toBe('approved')
    expect(retried.body.preview.result.reconciliation.openingLots).toMatchObject({ count: 1, qtyBase: 20, totalCostPaise: 10000, valuationPaise: 10000 })
    expect(count(h, 'products')).toBe(before.products + 1)
    expect(count(h, 'lots')).toBe(before.lots + 1)
    expect(count(h, 'stock_movements')).toBe(before.movements + 1)
    expect(count(h, 'ledger_entries')).toBe(before.ledger + 1)
    expect(count(h, 'import_applied_items')).toBe(before.applied + 3) // product + opening lot + opening balance
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(1)
    expect(count(h, 'idempotency_keys')).toBe(before.idempotency + 1)
    expect(countWhere(h, 'lots', "batch_no = 'ROLL-B1'")).toBe(1)
    expect(countWhere(h, 'stock_movements', "type = 'opening' AND source_type = 'import_opening' AND source_id = ?", batchId)).toBe(1)
    expect(countWhere(h, 'ledger_entries', "doc_no = 'ROLL-REF-1'")).toBe(1)

    // Replay of the same key returns the stored response and writes nothing.
    const after = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events'), idempotency: count(h, 'idempotency_keys') }
    const replay = await approve(h, owner, batchId, 'rollback-key-1')
    expect(replay.status).toBe(200)
    expect(replay.body.preview.result.auditEventId).toBe(retried.body.preview.result.auditEventId)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events'), idempotency: count(h, 'idempotency_keys') }).toEqual(after)

    // Approved batches are immutable for mapping/cancel; a different approval key is rejected.
    expect((await patchMapping(h, owner, batchId, { products: { 'P-ROLL-1': 'DEMO-PARA-500' } })).status).toBe(409)
    expect((await request(h.app).post(`/api/imports/${batchId}/cancel`).set(authHeaders(owner)).send({})).status).toBe(409)
    expect((await approve(h, owner, batchId, 'rollback-key-2')).body.error.code).toBe('BATCH_ALREADY_APPROVED')

    // Same idempotency key on a different batch → IDEMPOTENCY_CONFLICT, and that batch stays staged.
    const other = await stage(h, stock, [fileOf('products', [{ sourceId: 'P-ROLL-2', skuCode: 'ROLL-SKU-2', name: 'Second Rollback Product', packSizeBase: '10', packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc' }])])
    expect(other.status).toBe(200)
    const conflictKey = await approve(h, owner, other.body.batch.id, 'rollback-key-1')
    expect(conflictKey.status).toBe(409)
    expect(conflictKey.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', other.body.batch.id)).toEqual({ status: 'staged' })
    expect(countWhere(h, 'products', "sku_code = 'ROLL-SKU-2'")).toBe(0)
  })
})

describe('ON-02 opening balances: signed dues/advances, as-of dates and reference uniqueness', () => {
  it('posts dated opening ledger references with correct signs, defaults and no cash/stock side effects; blocks duplicate source/reference', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const sup01 = one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'SUP-01'")
    const sup02 = one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'SUP-02'")
    const demoCustomer = one<{ id: string }>(h, "SELECT id FROM customers WHERE phone = '9000000101'")
    const before = { stockMovements: count(h, 'stock_movements'), payments: count(h, 'payments'), cash: count(h, 'cash_movements'), ledger: count(h, 'ledger_entries'), lots: count(h, 'lots') }

    const files = [
      fileOf('customers', [{ sourceId: 'C-ADV-1', name: 'Advance Demo Customer', phone: '9000000701', customerType: 'individual', stateCode: '27', address: '7 Synthetic Row', creditLimitPaise: '1000.00' }]),
      fileOf('opening_balances', [
        { sourceId: 'S1', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '-300.00', asOfDate: '2026-12-20', reference: 'ADV-SUP-01', notes: 'Supplier advance' },
        { sourceId: 'S2', partyType: 'supplier', partySourceId: 'SUP-02', balancePaise: '50.00' },
        { sourceId: 'C1', partyType: 'customer', partySourceId: 'C-ADV-1', balancePaise: '800.00', asOfDate: '2026-12-21', reference: 'REC-CUST-1', notes: 'Opening receivable' },
        { sourceId: 'C2', partyType: 'customer', partySourceId: 'C-ADV-1', balancePaise: '-150.00', asOfDate: '2026-12-22', reference: 'ADV-CUST-1', notes: 'Customer advance' },
        { sourceId: 'C3', partyType: 'customer', partySourceId: '9000000101', balancePaise: '-25.50', asOfDate: '2026-12-22', reference: 'ADV-DEMO-1' },
      ]),
    ]
    const staged = await stage(h, stock, files)
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const batchId = staged.body.batch.id
    const preview = staged.body.preview
    expect(preview.summary.canApprove).toBe(true)
    expect(preview.reconciliation.customers.created.map((c: { name: string }) => c.name)).toEqual(['Advance Demo Customer'])
    expect(preview.reconciliation.openingBalances).toMatchObject({
      count: 5,
      supplierPayablePaise: 5000,
      supplierAdvancePaise: 30000,
      customerReceivablePaise: 80000,
      customerAdvancePaise: 17550,
      totalDebitPaise: 85000,
      totalCreditPaise: 47550,
    })
    // Preview only: no ledger/stock/cash/payment rows yet.
    expect(count(h, 'ledger_entries')).toBe(before.ledger)
    expect(count(h, 'stock_movements')).toBe(before.stockMovements)

    const approved = await approve(h, owner, batchId, 'opening-import-balances-1')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.preview.result.reconciliation.openingBalances).toMatchObject({ count: 5, supplierPayablePaise: 5000, supplierAdvancePaise: 30000, customerReceivablePaise: 80000, customerAdvancePaise: 17550 })
    const advCustomer = one<{ id: string }>(h, "SELECT id FROM customers WHERE phone = '9000000701'")
    expect(count(h, 'ledger_entries')).toBe(before.ledger + 5)
    expect(count(h, 'stock_movements')).toBe(before.stockMovements)
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'payments')).toBe(before.payments)
    expect(count(h, 'cash_movements')).toBe(before.cash)

    // Signed entries: negative = advance, positive = due; dates/references preserved; blank as-of → business date; blank reference → OPEN-<source>.
    const entries = all<Record<string, unknown>>(h, "SELECT * FROM ledger_entries WHERE doc_type = 'opening' AND doc_id = ? ORDER BY amount_paise", batchId)
    expect(entries).toHaveLength(5)
    const byDoc = new Map(entries.map((e) => [String(e.doc_no), e]))
    expect(byDoc.get('ADV-SUP-01')).toMatchObject({ party_type: 'supplier', party_id: sup01.id, amount_paise: -30000, doc_date: '2026-12-20', entry_type: 'opening' })
    expect(byDoc.get('OPEN-S2')).toMatchObject({ party_type: 'supplier', party_id: sup02.id, amount_paise: 5000, doc_date: '2026-12-22' })
    expect(byDoc.get('REC-CUST-1')).toMatchObject({ party_type: 'customer', party_id: advCustomer.id, amount_paise: 80000, doc_date: '2026-12-21' })
    expect(byDoc.get('ADV-CUST-1')).toMatchObject({ party_type: 'customer', party_id: advCustomer.id, amount_paise: -15000, doc_date: '2026-12-22' })
    expect(byDoc.get('ADV-DEMO-1')).toMatchObject({ party_type: 'customer', party_id: demoCustomer.id, amount_paise: -2550, doc_date: '2026-12-22' })
    expect(entries.every((e) => e.entry_type === 'opening' && e.doc_type === 'opening' && e.doc_id === batchId)).toBe(true)

    // Ledger views reconcile the signs: supplier advance, customer net balance and outstanding.
    const sup01Ledger = await request(h.app).get(`/api/ledger/supplier/${sup01.id}`).set(authHeaders(owner))
    expect(sup01Ledger.body.totalBalancePaise).toBe(-30000)
    expect(sup01Ledger.body.entries[0]).toMatchObject({ entryType: 'opening', docType: 'opening', docNo: 'ADV-SUP-01', docDate: '2026-12-20', amountPaise: -30000 })
    const sup02Ledger = await request(h.app).get(`/api/ledger/supplier/${sup02.id}`).set(authHeaders(owner))
    expect(sup02Ledger.body.totalBalancePaise).toBe(5000)
    expect(sup02Ledger.body.totalOutstandingPaise).toBe(5000)
    const custLedger = await request(h.app).get(`/api/ledger/customer/${advCustomer.id}`).set(authHeaders(owner))
    expect(custLedger.body.totalBalancePaise).toBe(65000)
    expect(custLedger.body.totalOutstandingPaise).toBe(80000)
    expect(custLedger.body.totalUnappliedPaise).toBe(15000)

    // Same balance Source ID in a different file/batch → ALREADY_IMPORTED duplicate; approval blocked; no new ledger row.
    const rebatch = await stage(h, stock, [fileOf('opening_balances', [{ sourceId: 'S1', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '-300.00', asOfDate: '2026-12-20', reference: 'ADV-SUP-01' }])])
    expect(rebatch.status).toBe(200)
    expect(rebatch.body.preview.datasets.opening_balances.rows[0].outcome).toBe('duplicate')
    expect(rebatch.body.preview.datasets.opening_balances.rows[0].issues[0].code).toBe('ALREADY_IMPORTED')
    expect(rebatch.body.preview.summary.canApprove).toBe(false)
    expect((await approve(h, owner, rebatch.body.batch.id, 'opening-import-balances-dup')).body.error.code).toBe('IMPORT_NOT_READY')
    expect(count(h, 'ledger_entries')).toBe(before.ledger + 5)
    // A new source ID reusing an existing opening reference for the same party is also blocked.
    const refDup = await stage(h, stock, [fileOf('opening_balances', [{ sourceId: 'S-NEW', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '10.00', asOfDate: '2026-12-22', reference: 'ADV-SUP-01' }])])
    expect(refDup.status).toBe(200)
    expect(refDup.body.preview.datasets.opening_balances.rows[0].outcome).toBe('duplicate')
    expect(refDup.body.preview.datasets.opening_balances.rows[0].issues[0].code).toBe('DUPLICATE_OPENING_REFERENCE')
    expect(refDup.body.preview.datasets.opening_balances.rows[0].issues[0].details.existingEntryId).toBeTruthy()
    expect((await approve(h, owner, refDup.body.batch.id, 'opening-import-balances-refdup')).body.error.code).toBe('IMPORT_NOT_READY')
    expect(count(h, 'ledger_entries')).toBe(before.ledger + 5)
  })
})

describe('ON-02 permissions, template downloads and tenant isolation', () => {
  it('restricts staging/preview to purchase.import, approval to owner, serves local templates and scopes batches/targets to the store', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const accountant = await login(h.app, ...DEMO.accountant)

    // Template downloads: authenticated purchase.import roles only; CSV and XLSX are real local files.
    expect((await request(h.app).get('/api/imports/templates')).status).toBe(401)
    for (const session of [cashier, pharmacist, accountant]) {
      expect((await request(h.app).get('/api/imports/templates').set(authHeaders(session))).status).toBe(403)
    }
    const templates = await request(h.app).get('/api/imports/templates').set(authHeaders(stock))
    expect(templates.status).toBe(200)
    expect(templates.body.items.map((t: { dataset: string }) => t.dataset)).toEqual(IMPORT_DATASETS)
    expect(templates.body.items.every((t: { columns: unknown[]; exampleRows: unknown[]; notes: unknown[] }) => t.columns.length > 3 && t.exampleRows.length > 0 && t.notes.length > 0)).toBe(true)
    const csv = await request(h.app).get('/api/imports/templates/products?format=csv').set(authHeaders(stock))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.headers['content-disposition']).toContain('attachment; filename="opening-import-products.csv"')
    expect(csv.text.split(/\r?\n/)[0]).toContain('Source ID,SKU,Name')
    expect(csv.text).toBe(renderImportTemplateCsv('products'))
    const xlsx = await request(h.app).get('/api/imports/templates/opening_lots?format=xlsx').set(authHeaders(owner)).buffer(true)
    expect(xlsx.status).toBe(200)
    expect(xlsx.headers['content-type']).toContain('spreadsheetml.sheet')
    expect(xlsx.headers['content-disposition']).toContain('opening-import-lots.xlsx')
    expect(Number(xlsx.headers['content-length'] ?? (xlsx.body as Buffer).length)).toBeGreaterThan(1000)
    expect((await request(h.app).get('/api/imports/templates/nope').set(authHeaders(stock))).status).toBe(400)
    expect((await request(h.app).get('/api/imports/templates/products?format=pdf').set(authHeaders(stock))).status).toBe(400)

    // Staging permissions + CSRF.
    const productFile = fileOf('products', [{ sourceId: 'PERM-1', skuCode: 'PERM-SKU-1', name: 'Permission Demo Product', packSizeBase: '10', packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc' }])
    for (const session of [cashier, pharmacist, accountant]) {
      expect((await stage(h, session, [productFile])).status).toBe(403)
    }
    expect((await stage(h, stock, [productFile])).status).toBe(200)
    const noCsrf = await request(h.app).post('/api/imports').set('Cookie', stock.cookie).send({ files: [productFile] })
    expect(noCsrf.status).toBe(403)
    const staged = await stage(h, stock, [productFile])
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const batchId = staged.body.batch.id
    const batch = one<{ created_by: string }>(h, 'SELECT created_by FROM import_batches WHERE id = ?', batchId)
    expect(batch.created_by).toBe((stock.body as { user: { id: string } }).user.id)
    expect((await getBatch(h, stock, batchId)).status).toBe(200)
    for (const session of [cashier, pharmacist, accountant]) {
      expect((await getBatch(h, session, batchId)).status).toBe(403)
      expect((await request(h.app).get('/api/imports').set(authHeaders(session))).status).toBe(403)
    }
    expect((await patchMapping(h, stock, batchId, { products: { 'PERM-1': 'DEMO-PARA-500' } })).status).toBe(200)
    expect((await patchMapping(h, stock, batchId, { products: { 'PERM-1': '' } })).status).toBe(200)
    expect((await patchMapping(h, cashier, batchId, { products: { 'PERM-1': 'DEMO-PARA-500' } })).status).toBe(403)
    expect((await request(h.app).post(`/api/imports/${batchId}/cancel`).set(authHeaders(cashier)).send({})).status).toBe(403)
    for (const session of [stock, pharmacist, cashier, accountant]) {
      const res = await approve(h, session, batchId, 'perm-test-key')
      expect(res.status).toBe(403)
    }
    expect((await approve(h, owner, batchId, 'perm-owner-key')).status).toBe(200)
    expect((await request(h.app).post(`/api/imports/${batchId}/cancel`).set(authHeaders(owner)).send({})).status).toBe(409)

    // Tenant isolation: another store's batch/targets are invisible and cannot be approved/mapped.
    const otherStoreId = newId()
    const ts = new Date().toISOString()
    h.db
      .prepare(
        `INSERT INTO stores(id, code, name, gst_mode, fiscal_year_start, fiscal_year_end, business_date, setup_complete, created_at, updated_at)
         VALUES (?, 'OTHER', 'Other Synthetic Chemist', 'unregistered', '2026-04-01', '2027-03-31', '2026-12-22', 1, ?, ?)`,
      )
      .run(otherStoreId, ts, ts)
    const otherBatchId = newId()
    h.db
      .prepare(
        `INSERT INTO import_batches(id, store_id, status, content_hash, files_json, mapping_json, source_label, notes, row_count, created_by, created_at, updated_at)
         VALUES (?, ?, 'staged', 'other-store-hash', '[]', '{}', NULL, NULL, 0, 'other-user', ?, ?)`,
      )
      .run(otherBatchId, otherStoreId, ts, ts)
    const otherProductId = newId()
    h.db
      .prepare(
        `INSERT INTO products(id, store_id, sku_code, name, pack_size_base, pack_label, base_unit_label, created_at, updated_at)
         VALUES (?, ?, 'OTHER-STORE-SKU', 'Other Store Product', 10, 'Strip of 10', 'tablet', ?, ?)`,
      )
      .run(otherProductId, otherStoreId, ts, ts)
    // The other store's batch is not listed, readable, mappable, cancellable or approvable from store 1.
    const ownList = await request(h.app).get('/api/imports').set(authHeaders(owner))
    expect(ownList.body.items.map((b: { id: string }) => b.id)).not.toContain(otherBatchId)
    expect((await getBatch(h, owner, otherBatchId)).status).toBe(404)
    expect((await patchMapping(h, owner, otherBatchId, { products: { X: 'OTHER-STORE-SKU' } })).status).toBe(404)
    expect((await approve(h, owner, otherBatchId, 'tenant-key')).status).toBe(404)
    expect((await request(h.app).post(`/api/imports/${otherBatchId}/cancel`).set(authHeaders(owner)).send({})).status).toBe(404)
    // A same-store batch cannot be mapped to another store's product.
    const tenantStage = await stage(h, stock, [productFile])
    expect(tenantStage.status).toBe(200)
    const crossMap = await patchMapping(h, owner, tenantStage.body.batch.id, { products: { 'PERM-1': 'OTHER-STORE-SKU' } })
    expect(crossMap.status).toBe(400)
    expect(crossMap.body.error.code).toBe('INVALID_MAPPING')
    expect((await patchMapping(h, owner, tenantStage.body.batch.id, { products: { 'PERM-1': otherProductId } })).status).toBe(400)
    // The other store's batch stays untouched.
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', otherBatchId)).toEqual({ status: 'staged' })
    expect((await request(h.app).get('/api/imports')).status).toBe(401)
  })
})


describe('ON-02 committed synthetic fixture files', () => {
  const fixtureDir = resolve(process.cwd(), 'tests/fixtures/opening-import')
  const fixture = (dataset: ImportDataset, filename: string) => ({ dataset, filename, contentBase64: readFileSync(resolve(fixtureDir, filename)).toString('base64') })

  it('parses the committed blocked/mapping CSV fixtures exactly as documented and imports the mapped fixture once', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const baseline = { products: count(h, 'products'), suppliers: count(h, 'suppliers'), customers: count(h, 'customers'), lots: count(h, 'lots'), ledger: count(h, 'ledger_entries') }

    const blocked = await stage(h, stock, [fixture('products', 'blocked-products.csv'), fixture('opening_lots', 'blocked-lots.csv'), fixture('opening_balances', 'blocked-balances.csv')])
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200)
    expect(blocked.body.preview.counts).toEqual({ total: 11, valid: 3, mapped: 0, error: 5, duplicate: 1, unmatched: 2 })
    expect(blocked.body.preview.summary).toMatchObject({ canApprove: false, blockingRows: 8 })
    const blockedLots = blocked.body.preview.datasets.opening_lots.rows
    const issueByLot = new Map(blockedLots.map((r: { sourceId: string; issues: Array<{ code: string }> }) => [r.sourceId, r.issues[0]?.code]))
    expect(Object.fromEntries(issueByLot)).toMatchObject({
      'ERR-LOT-AMBIG': 'AMBIGUOUS_PACK',
      'ERR-LOT-EXP': 'INVALID_EXPIRY',
      'ERR-LOT-SUP': 'UNKNOWN_SUPPLIER',
      'ERR-LOT-NOPROD': 'UNMATCHED_PRODUCT',
    })
    expect(blockedLots.find((r: { sourceId: string }) => r.sourceId === 'ERR-LOT-GOOD').outcome).toBe('valid')
    expect((await approve(h, owner, blocked.body.batch.id, 'fixture-blocked-key')).body.error.code).toBe('IMPORT_NOT_READY')
    expect(count(h, 'lots')).toBe(baseline.lots)
    expect(count(h, 'ledger_entries')).toBe(baseline.ledger)

    const staged = await stage(h, stock, [fixture('products', 'mapping-products.csv'), fixture('opening_lots', 'mapping-lots.csv'), fixture('opening_balances', 'mapping-balances.csv')])
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    expect(staged.body.preview.counts).toEqual({ total: 4, valid: 0, mapped: 0, error: 0, duplicate: 1, unmatched: 3 })
    const batchId = staged.body.batch.id
    await patchMapping(h, stock, batchId, { products: { 'ERP-PARA-500': 'DEMO-PARA-500' }, suppliers: { 'ERP-SUP-01': 'SUP-01' }, customers: { 'ERP-CUST-01': '9000000101' } })
    const ready = await getBatch(h, owner, batchId)
    expect(ready.body.preview.summary).toMatchObject({ totalRows: 4, validRows: 3, mappedRows: 1, blockingRows: 0, canApprove: true })
    const approved = await approve(h, owner, batchId, 'fixture-mapping-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.preview.result.reconciliation).toMatchObject({
      products: { created: [], reused: [{ sourceId: 'ERP-PARA-500', skuCode: 'DEMO-PARA-500' }] },
      openingLots: { count: 1, qtyBase: 30, totalCostPaise: 15000, valuationPaise: 15000 },
      openingBalances: { count: 2, supplierPayablePaise: 50000, customerAdvancePaise: 10000 },
    })
    // Reuse-only master rows: counts unchanged except the one lot; existing masters untouched.
    expect(count(h, 'products')).toBe(baseline.products)
    expect(count(h, 'suppliers')).toBe(baseline.suppliers)
    expect(count(h, 'customers')).toBe(baseline.customers)
    expect(count(h, 'lots')).toBe(baseline.lots + 1)
    expect(count(h, 'ledger_entries')).toBe(baseline.ledger + 2)
    const lot = one<Record<string, unknown>>(h, "SELECT * FROM lots WHERE batch_no = 'MAP-B1'")
    expect(lot).toMatchObject({ expiry_date: '2027-12-31', mrp_paise: 8000, rack: 'M-01', received_base_qty: 30, landed_cost_micros: 500_000_000, is_opening: 1 })
    const st = one<Record<string, unknown>>(h, 'SELECT type, state, qty_delta, source_type, source_id FROM stock_movements WHERE lot_id = ?', lot.id)
    expect(st).toEqual({ type: 'opening', state: 'saleable', qty_delta: 30, source_type: 'import_opening', source_id: batchId })
    // The blocked batch was never approved and remains staged.
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', blocked.body.batch.id)).toEqual({ status: 'staged' })
  })
})
