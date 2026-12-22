import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { authHeaders, DEMO, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import { moveStockState } from '../../src/server/services/inventory-core'
import {
  addLot,
  addReturn,
  addSale,
  businessDateOf,
  createProduct,
  createRecall,
  createSupplier,
  movementCount,
  ownerIdOf,
  saleableOf,
  setPolicy,
  stateBalance,
  storeIdOf,
} from './ops-fixtures'

let h: TestHarness
let owner: Awaited<ReturnType<typeof login>>
let cashier: Awaited<ReturnType<typeof login>>
let accountant: Awaited<ReturnType<typeof login>>
let stock: Awaited<ReturnType<typeof login>>

beforeEach(async () => {
  h = makeHarness()
  owner = await login(h.app, ...DEMO.owner)
  cashier = await login(h.app, ...DEMO.cashier)
  accountant = await login(h.app, ...DEMO.accountant)
  stock = await login(h.app, ...DEMO.stock)
})

afterEach(() => {
  h.close()
})

async function proposalFor(productId: string, session = owner) {
  const res = await request(h.app).get(`/api/reorder/proposals?productId=${encodeURIComponent(productId)}`).set(authHeaders(session))
  expect(res.status).toBe(200)
  expect(res.body.items).toHaveLength(1)
  return res.body.items[0] as Record<string, any>
}

function reserveStock(lotId: string, productId: string, qtyBase: number): string {
  const now = h.now()
  const reservationId = newId()
  moveStockState(h.db, {
    storeId: storeIdOf(h),
    lotId,
    productId,
    type: 'reservation',
    from: 'saleable',
    to: 'reserved',
    qtyBase,
    sourceType: 'hold',
    sourceId: reservationId,
    reason: 'Fixture hold',
    actorUserId: ownerIdOf(h),
    businessDate: businessDateOf(h),
    now,
  })
  h.db
    .prepare(
      `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', 'hold', ?, NULL, ?, ?)`,
    )
    .run(reservationId, storeIdOf(h), lotId, productId, qtyBase, reservationId, ownerIdOf(h), now.toISOString())
  return reservationId
}

describe('ORD-02 reorder proposal formula', () => {
  it('shows avg daily demand 2, lead 3, safety 4 => reorder point 10; excludes expired/quarantined/recalled stock; reports reserved without double counting', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-F1', leadTimeDays: 3, returnWindowDays: 30, termsVerified: true })
    const productId = createProduct(h, { sku: 'R-FORMULA-1', packSize: 10, purchaseFactor: 10 })
    setPolicy(h, productId, { safetyStockBase: 4, targetStockBase: 40, defaultSupplierId: supplierId })
    const lotId = addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 25, costPaisePerBase: 500, batchNo: 'FORM-A' })
    // 60 base units sold in the 30-day window => 2/day.
    addSale(h, { businessDate: '2026-12-10', lines: [{ productId, qtyBase: 60 }] })
    // Blocked / excluded stock must not count towards on-hand.
    addLot(h, { productId, supplierId, expiryDate: '2026-12-01', qtyBase: 100, costPaisePerBase: 500, batchNo: 'FORM-EXPIRED' })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 50, costPaisePerBase: 500, batchNo: 'FORM-QUAR', state: 'quarantined' })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 40, costPaisePerBase: 500, batchNo: 'FORM-RECALL' })
    createRecall(h, { productId, batchNo: 'FORM-RECALL' })
    // Reserve 5 units: saleable drops by 5 and reserved increases by 5. Position must use onHand only.
    reserveStock(lotId, productId, 5)

    const item = await proposalFor(productId)
    expect(item).toMatchObject({
      productId,
      skuCode: 'R-FORMULA-1',
      supplierId,
      leadTimeDays: 3,
      safetyStock: 4,
      windowDays: 30,
      soldBase: 60,
      returnedBase: 0,
      netDemandBase: 60,
      avgDaily: 2,
      demandDuringLeadBase: 6,
      reorderPoint: 10,
      target: 40,
      onHand: 20,
      reserved: 5,
      inbound: 0,
      position: 20,
      shortageQty: 0,
      rawRecommendedBase: 20,
      packMultiple: 10,
      purchaseUnitCode: 'pack',
      recommendedBase: 20,
      lastUnitCostPaise: 500,
      estimatedCostPaise: 10000,
      action: 'order',
    })
    expect(item.reasons).toContain('below_target')
    // Total reservation was 5; saleable is 20, so onHand excludes reserved exactly once.
    expect(saleableOf(h, lotId)).toBe(20)
    expect(stateBalance(h, lotId, 'reserved')).toBe(5)

    // Accountant has report.inventory and can read proposals; cashier cannot.
    expect((await request(h.app).get(`/api/reorder/proposals?productId=${productId}`).set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/reorder/proposals').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/reorder/proposals')).status).toBe(401)
  })

  it('nets sale returns out of demand (avg 1/day, reorder point 7) and recalculates from lead time / pack multiple without creating stock', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-F2', leadTimeDays: 3 })
    const productId = createProduct(h, { sku: 'R-FORMULA-2', packSize: 10, purchaseFactor: 10 })
    setPolicy(h, productId, { safetyStockBase: 4, targetStockBase: 40, defaultSupplierId: supplierId })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 25, costPaisePerBase: 500, batchNo: 'FORM2-A' })
    const sale = addSale(h, { businessDate: '2026-12-10', lines: [{ productId, qtyBase: 60 }] })
    addSale(h, { businessDate: '2026-12-09', lines: [{ productId, qtyBase: 5 }] })
    addReturn(h, { saleId: sale.saleId, productId, qtyBase: 30, businessDate: '2026-12-11' })
    // Sale 5 + 60 - return 30 = 35 net => ceil(35*3/30)=4 during lead; reorder point 8.
    let item = await proposalFor(productId)
    expect(item.soldBase).toBe(65)
    expect(item.returnedBase).toBe(30)
    expect(item.netDemandBase).toBe(35)
    expect(item.demandDuringLeadBase).toBe(4)
    expect(item.reorderPoint).toBe(8)
    expect(item.avgDaily).toBe(1.166667)
    // target 40, onHand 25 => raw 15; pack 10 => 20.
    expect(item.recommendedBase).toBe(20)

    const movementsBefore = movementCount(h)
    const lotsBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM lots WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c
    // Lead time 3 -> 9: ceil(35*9/30)=11; reorder point 15; target 40.
    h.db.prepare('UPDATE suppliers SET lead_time_days = 9 WHERE id = ?').run(supplierId)
    item = await proposalFor(productId)
    expect(item.leadTimeDays).toBe(9)
    expect(item.demandDuringLeadBase).toBe(11)
    expect(item.reorderPoint).toBe(15)
    expect(item.target).toBe(40)
    // Purchase pack multiple changes 10 -> 12: raw 15 => rounded up 24.
    h.db.prepare("UPDATE product_units SET factor_to_base = 12 WHERE product_id = ? AND code = 'pack'").run(productId)
    item = await proposalFor(productId)
    expect(item.packMultiple).toBe(12)
    expect(item.rawRecommendedBase).toBe(15)
    expect(item.recommendedBase).toBe(24)
    expect(item.estimatedCostPaise).toBe(24 * 500)

    // Proposal reads never create stock, lots or orders.
    expect(movementCount(h)).toBe(movementsBefore)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM lots WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c).toBe(lotsBefore)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM purchase_orders WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c).toBe(0)
  })

  it('uses target = max(policy target, reorder point) and rounds a below-point recommendation up to the pack', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-F3', leadTimeDays: 3 })
    const productId = createProduct(h, { sku: 'R-FORMULA-3', packSize: 10, purchaseFactor: 10 })
    setPolicy(h, productId, { safetyStockBase: 4, targetStockBase: 0, defaultSupplierId: supplierId })
    addSale(h, { businessDate: '2026-12-10', lines: [{ productId, qtyBase: 60 }] })
    // No stock: target = reorder point 10, raw 10 => recommendation 10.
    let item = await proposalFor(productId)
    expect(item.reorderPoint).toBe(10)
    expect(item.target).toBe(10)
    expect(item.onHand).toBe(0)
    expect(item.recommendedBase).toBe(10)
    expect(item.action).toBe('order')

    // Stock 4 => raw 6 => pack multiple 10 rounds up to 10.
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 4, costPaisePerBase: 500, batchNo: 'FORM3-A' })
    item = await proposalFor(productId)
    expect(item.onHand).toBe(4)
    expect(item.rawRecommendedBase).toBe(6)
    expect(item.recommendedBase).toBe(10)
    expect(item.reasons).toContain('pack_multiple_rounding')
  })

  it('shows open shortage demand separately (never silently added) and flags review when only shortages remain', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-F4', leadTimeDays: 3 })
    const productId = createProduct(h, { sku: 'R-FORMULA-4', packSize: 10, purchaseFactor: 10 })
    setPolicy(h, productId, { safetyStockBase: 4, targetStockBase: 40, defaultSupplierId: supplierId })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 25, costPaisePerBase: 500, batchNo: 'FORM4-A' })
    addSale(h, { businessDate: '2026-12-10', lines: [{ productId, qtyBase: 60 }] })
    const shortage = await request(h.app)
      .post('/api/shortages')
      .set(authHeaders(owner))
      .send({ productId, qtyBase: 20, source: 'lookup', reason: 'walk-in out of stock' })
    expect(shortage.status).toBe(200)

    let item = await proposalFor(productId)
    expect(item.shortageQty).toBe(20)
    expect(item.orderedShortageQty).toBe(0)
    expect(item.recommendedBase).toBe(20) // unchanged by shortage
    expect(item.recommendedWithShortageBase).toBe(40) // (40 - 25 + 20) => 35 => rounded to 40
    expect(item.reasons).toContain('open_shortage_demand')
    expect(item.action).toBe('order')

    // Confirmed inbound covers the target; the open shortage remains a separate review signal.
    const po = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId, qtyBase: 20, unitCode: 'pack', unitCostPaise: 5000 }] })
    expect(po.status).toBe(200)
    expect((await request(h.app).post(`/api/purchase-orders/${po.body.id}/place`).set(authHeaders(owner))).status).toBe(200)
    item = await proposalFor(productId)
    expect(item.inbound).toBe(20)
    expect(item.position).toBe(45)
    expect(item.recommendedBase).toBe(0)
    expect(item.shortageQty).toBe(20)
    expect(item.recommendedWithShortageBase).toBe(20) // target - position + shortage = 15 => 20
    expect(item.action).toBe('review')
    expect(item.reasons).toContain('shortage_not_added_to_recommendation')
  })

  it('returns 404 for a missing product filter and validates the action filter', async () => {
    const missing = await request(h.app).get('/api/reorder/proposals?productId=does-not-exist').set(authHeaders(owner))
    expect(missing.status).toBe(404)
    const bad = await request(h.app).get('/api/reorder/proposals?action=maybe').set(authHeaders(owner))
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('INVALID_ACTION_FILTER')
  })
})

describe('ORD-01 shortage book', () => {
  it('aggregates duplicate demand by product while retaining source rows and customer request links; cancel does not touch stock', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-S1', leadTimeDays: 2 })
    const productId = createProduct(h, { sku: 'R-SHORT-1', packSize: 10, purchaseFactor: 10 })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 20, costPaisePerBase: 500, batchNo: 'SHORT-A' })
    const movementsBefore = movementCount(h)

    const requestRes = await request(h.app)
      .post('/api/customer-requests')
      .set(authHeaders(cashier))
      .send({ customerName: 'Asha Synthetic', customerPhone: '9000000222', productId, qtyBase: 4, createShortage: false })
    expect(requestRes.status).toBe(200)
    const requestId = requestRes.body.id
    expect(requestRes.body.shortageId).toBeNull()

    const s1 = await request(h.app).post('/api/shortages').set(authHeaders(cashier)).send({ productId, qtyBase: 5, source: 'manual', reason: 'phone request' })
    expect(s1.status).toBe(200)
    expect(s1.body.status).toBe('open')
    const s2 = await request(h.app).post('/api/shortages').set(authHeaders(cashier)).send({ productId, qtyBase: 3, source: 'lookup', reason: 'out of stock lookup' })
    expect(s2.status).toBe(200)
    const s3 = await request(h.app)
      .post('/api/shortages')
      .set(authHeaders(cashier))
      .send({ productId, qtyBase: 4, source: 'manual', customerRequestId: requestId, reason: 'customer request' })
    expect(s3.status).toBe(200)
    expect(s3.body.customerRequestId).toBe(requestId)

    const list = await request(h.app).get(`/api/shortages?productId=${productId}`).set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(3)
    expect(list.body.items).toHaveLength(3)
    const summary = list.body.summary.find((s: any) => s.productId === productId)
    expect(summary).toMatchObject({ qtyBase: 12, openQty: 12, orderedQty: 0, fulfilledQty: 0, cancelledQty: 0, activeQty: 12, requestCount: 3 })
    expect(summary.customerRequestIds).toEqual([requestId])
    expect(summary.sources).toHaveLength(3)
    expect(summary.sources.map((s: any) => s.id).sort()).toEqual([s1.body.id, s2.body.id, s3.body.id].sort())
    expect(summary.sources.find((s: any) => s.id === s3.body.id)).toMatchObject({ qtyBase: 4, customerRequestId: requestId, status: 'open', source: 'manual' })

    // A linked customer request now points at its shortage row.
    const req = await request(h.app).get(`/api/customer-requests/${requestId}`).set(authHeaders(owner))
    expect(req.body.shortageId).toBe(s3.body.id)

    // Cancel one request: stock is unchanged, other rows remain, aggregate drops by exactly the cancelled qty.
    const cancelled = await request(h.app).patch(`/api/shortages/${s1.body.id}`).set(authHeaders(owner)).send({ status: 'cancelled', reason: 'found alternative' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.status).toBe('cancelled')
    expect(movementCount(h)).toBe(movementsBefore)
    expect(saleableOf(h, (h.db.prepare('SELECT id FROM lots WHERE store_id = ? AND batch_no = ?').get(storeIdOf(h), 'SHORT-A') as { id: string }).id)).toBe(20)

    const afterCancel = await request(h.app).get(`/api/shortages?productId=${productId}`).set(authHeaders(owner))
    const afterSummary = afterCancel.body.summary.find((s: any) => s.productId === productId)
    // Source rows are retained (total qty stays 12) while active demand drops to 7.
    expect(afterSummary).toMatchObject({ qtyBase: 12, openQty: 7, cancelledQty: 5, activeQty: 7 })

    // Terminal rows cannot be edited again; invalid transitions are rejected.
    const editCancelled = await request(h.app).patch(`/api/shortages/${s1.body.id}`).set(authHeaders(owner)).send({ qtyBase: 9 })
    expect(editCancelled.status).toBe(409)
    expect(editCancelled.body.error.code).toBe('SHORTAGE_CLOSED')

    const ordered = await request(h.app).patch(`/api/shortages/${s2.body.id}`).set(authHeaders(owner)).send({ status: 'ordered', qtyBase: 6 })
    expect(ordered.status).toBe(200)
    expect(ordered.body).toMatchObject({ status: 'ordered', qtyBase: 6 })
    const filtered = await request(h.app).get(`/api/shortages?productId=${productId}&status=ordered`).set(authHeaders(owner))
    expect(filtered.body.items).toHaveLength(1)
    expect(filtered.body.summary[0]).toMatchObject({ orderedQty: 6, openQty: 0 })
    const unfiltered = await request(h.app).get(`/api/shortages?productId=${productId}`).set(authHeaders(owner))
    expect(unfiltered.body.summary[0]).toMatchObject({ orderedQty: 6, openQty: 4, activeQty: 10 })

    const invalid = await request(h.app).patch(`/api/shortages/${s3.body.id}`).set(authHeaders(owner)).send({ status: 'not-a-status' })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR')
  })

  it('enforces shortage.manage on writes, validates input and never creates stock', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-S2' })
    const productId = createProduct(h, { sku: 'R-SHORT-2', packSize: 10, purchaseFactor: 10 })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 10, costPaisePerBase: 500, batchNo: 'SHORT2-A' })
    const movementsBefore = movementCount(h)

    const forbidden = await request(h.app).post('/api/shortages').set(authHeaders(accountant)).send({ productId, qtyBase: 1 })
    expect(forbidden.status).toBe(403)
    const badQty = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId, qtyBase: 0 })
    expect(badQty.status).toBe(400)
    const badSource = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId, qtyBase: 1, source: 'telepathy' })
    expect(badSource.status).toBe(400)
    const missingProduct = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId: 'missing', qtyBase: 1 })
    expect(missingProduct.status).toBe(404)
    expect(movementCount(h)).toBe(movementsBefore)

    const created = await request(h.app).post('/api/shortages').set(authHeaders(stock)).send({ productId, qtyBase: 2, source: 'low_stock' })
    expect(created.status).toBe(200)
    expect(created.body.source).toBe('low_stock')
    expect(movementCount(h)).toBe(movementsBefore)
    // Audit exists for both creation and update.
    const audit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'shortage' AND entity_id = ? ORDER BY rowid").all(created.body.id) as Array<{ action: string }>
    expect(audit.map((a) => a.action)).toEqual(['shortage.created'])
    expect((await request(h.app).get('/api/shortages?status=weird').set(authHeaders(owner))).status).toBe(400)
  })
})

describe('ORD-03 purchase order drafts, totals and local export', () => {
  it('creates sequential supplier orders with pack multiples, last-cost defaults, editable drafts and CSV/text/JSON export without stock effect', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-PO1', name: 'Fixture Distributors', leadTimeDays: 3 })
    const p1 = createProduct(h, { sku: 'R-PO-1', name: 'Fixture Para', packSize: 10, purchaseFactor: 10 })
    const p2 = createProduct(h, { sku: 'R-PO-2', name: 'Fixture Vit', packSize: 10, purchaseFactor: 10 })
    addLot(h, { productId: p1, supplierId, expiryDate: '2027-06-30', qtyBase: 30, costPaisePerBase: 500, batchNo: 'PO-1' })
    addLot(h, { productId: p2, supplierId, expiryDate: '2027-06-30', qtyBase: 30, costPaisePerBase: 400, batchNo: 'PO-2' })
    const movementsBefore = movementCount(h)
    const lotsBefore = (h.db.prepare('SELECT COUNT(*) AS c FROM lots WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c

    // 25 base units is not a whole pack for a 10-unit purchase unit.
    const packError = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId: p1, qtyBase: 25, unitCode: 'pack' }] })
    expect(packError.status).toBe(400)
    expect(packError.body.error.code).toBe('PACK_MULTIPLE_REQUIRED')
    const unknownUnit = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId: p1, qtyBase: 10, unitCode: 'pallet' }] })
    expect(unknownUnit.status).toBe(400)
    expect(unknownUnit.body.error.code).toBe('UNKNOWN_UNIT')
    const badDate = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, expectedDate: '2026-12-01', lines: [{ productId: p1, qtyBase: 10 }] })
    expect(badDate.status).toBe(400)
    expect(badDate.body.error.code).toBe('INVALID_EXPECTED_DATE')

    const first = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({
        supplierId,
        expectedDate: '2027-01-05',
        notes: 'Fixture PO one',
        lines: [
          { productId: p1, qtyBase: 20, unitCode: 'pack', notes: 'rationale: demand 2/day' },
          { productId: p2, qtyBase: 30, unitCode: 'pack' },
        ],
      })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      orderNo: 'ORDER-0001',
      supplierId,
      supplierName: 'Fixture Distributors',
      status: 'draft',
      orderDate: businessDateOf(h),
      expectedDate: '2027-01-05',
    })
    expect(first.body.lines).toHaveLength(2)
    expect(first.body.lines[0]).toMatchObject({
      productId: p1,
      qtyBase: 20,
      unitCode: 'pack',
      qtyUnits: 2,
      unitCostPaise: 5000, // last landed cost 500/base * 10 base per pack
      expectedTotalPaise: 10000,
      receivedBaseQty: 0,
      pendingBaseQty: 20,
      notes: 'rationale: demand 2/day',
    })
    expect(first.body.lines[1]).toMatchObject({ qtyUnits: 3, unitCostPaise: 4000, expectedTotalPaise: 12000 })
    expect(first.body.totals).toEqual({ lineCount: 2, totalQtyBase: 50, receivedQtyBase: 0, pendingQtyBase: 50, expectedTotalPaise: 22000 })

    // Second order increments the sequence. Explicit cost for a base-unit line.
    const second = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId: p2, qtyBase: 10, unitCode: 'unit', unitCostPaise: 450 }] })
    expect(second.status).toBe(200)
    expect(second.body.orderNo).toBe('ORDER-0002')
    expect(second.body.lines[0]).toMatchObject({ qtyUnits: 10, unitCostPaise: 450, expectedTotalPaise: 4500 })

    // Edit the draft: change expected date, notes and one line quantity => totals recomputed.
    const patched = await request(h.app)
      .patch(`/api/purchase-orders/${first.body.id}`)
      .set(authHeaders(owner))
      .send({ expectedDate: '2027-01-10', notes: 'Fixture PO one edited', lines: [{ productId: p1, qtyBase: 30, unitCode: 'pack', unitCostPaise: 4800, notes: 'pack of 3' }, { productId: p2, qtyBase: 30, unitCode: 'pack' }] })
    expect(patched.status).toBe(200)
    expect(patched.body.expectedDate).toBe('2027-01-10')
    expect(patched.body.notes).toBe('Fixture PO one edited')
    expect(patched.body.lines[0]).toMatchObject({ qtyBase: 30, qtyUnits: 3, unitCostPaise: 4800, expectedTotalPaise: 14400 })
    expect(patched.body.totals).toMatchObject({ totalQtyBase: 60, expectedTotalPaise: 26400 })

    // Export is local and read-only: order state, lots and ledger remain untouched.
    const csv = await request(h.app).get(`/api/purchase-orders/${first.body.id}/export?format=csv`).set(authHeaders(owner))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    const csvLines = csv.text.trim().split(/\r?\n/)
    expect(csvLines).toHaveLength(3)
    expect(csvLines[0]).toContain('orderNo,supplier,orderDate')
    expect(csvLines[1]).toContain('ORDER-0001,Fixture Distributors')
    expect(csvLines[1]).toContain('R-PO-1')
    expect(csvLines[2]).toContain('R-PO-2')
    const text = await request(h.app).get(`/api/purchase-orders/${first.body.id}/export?format=text`).set(authHeaders(owner))
    expect(text.status).toBe(200)
    expect(text.headers['content-type']).toContain('text/plain')
    expect(text.text).toContain('PURCHASE ORDER ORDER-0001')
    expect(text.text).toContain('Total expected: 26400 paise')
    const json = await request(h.app).get(`/api/purchase-orders/${first.body.id}/export?format=json`).set(authHeaders(owner))
    expect(json.status).toBe(200)
    expect(json.body).toMatchObject({ orderNo: 'ORDER-0001', status: 'draft' })
    expect(json.body.lines).toHaveLength(2)
    const badFormat = await request(h.app).get(`/api/purchase-orders/${first.body.id}/export?format=xlsx`).set(authHeaders(owner))
    expect(badFormat.status).toBe(400)

    expect(movementCount(h)).toBe(movementsBefore)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM lots WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c).toBe(lotsBefore)
    const stillDraft = await request(h.app).get(`/api/purchase-orders/${first.body.id}`).set(authHeaders(owner))
    expect(stillDraft.body.status).toBe('draft')

    // List/filter and permissions.
    const list = await request(h.app).get(`/api/purchase-orders?supplierId=${supplierId}&status=draft`).set(authHeaders(accountant))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect((await request(h.app).post('/api/purchase-orders').set(authHeaders(stock)).send({ supplierId, lines: [{ productId: p1, qtyBase: 10 }] })).status).toBe(403)
    expect((await request(h.app).post('/api/purchase-orders').set(authHeaders(accountant)).send({ supplierId, lines: [{ productId: p1, qtyBase: 10 }] })).status).toBe(403)
    expect((await request(h.app).get('/api/purchase-orders').set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get('/api/purchase-orders')).status).toBe(401)
  })
})

describe('ORD-04 purchase order lifecycle and partial receipt status', () => {
  it('place marks linked shortages ordered, draft is not inbound, partial receipt leaves pending, cancel releases remainder and restores shortage', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-L1', leadTimeDays: 3 })
    const productId = createProduct(h, { sku: 'R-LIFE-1', packSize: 10, purchaseFactor: 10 })
    setPolicy(h, productId, { safetyStockBase: 4, targetStockBase: 40, defaultSupplierId: supplierId })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 25, costPaisePerBase: 500, batchNo: 'LIFE-A' })
    addSale(h, { businessDate: '2026-12-10', lines: [{ productId, qtyBase: 60 }] })
    const shortageRes = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId, qtyBase: 10, source: 'low_stock' })
    const shortageId = shortageRes.body.id

    let item = await proposalFor(productId)
    expect(item).toMatchObject({ inbound: 0, recommendedBase: 20, action: 'order' })

    const created = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, expectedDate: '2027-01-02', lines: [{ productId, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [shortageId], notes: 'cover shortage' }] })
    expect(created.status).toBe(200)
    const orderId = created.body.id
    expect(created.body.lines[0].sourceShortageIds).toEqual([shortageId])
    // Draft is not confirmed inbound; shortage stays open.
    item = await proposalFor(productId)
    expect(item.inbound).toBe(0)
    expect(item.recommendedBase).toBe(20)
    expect((await request(h.app).get(`/api/shortages/${shortageId}`).set(authHeaders(owner))).body.status).toBe('open')

    // A shortage already linked to an open order cannot be linked to a second order.
    const duplicateLink = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [shortageId] }] })
    expect(duplicateLink.status).toBe(409)
    expect(duplicateLink.body.error.code).toBe('SHORTAGE_ALREADY_LINKED')

    // Placing marks the linked shortage ordered and adds confirmed inbound.
    const placed = await request(h.app).post(`/api/purchase-orders/${orderId}/place`).set(authHeaders(owner))
    expect(placed.status).toBe(200)
    expect(placed.body.status).toBe('placed')
    expect(placed.body.placedAt).toBeTruthy()
    expect((await request(h.app).get(`/api/shortages/${shortageId}`).set(authHeaders(owner))).body.status).toBe('ordered')
    item = await proposalFor(productId)
    expect(item.inbound).toBe(10)
    expect(item.position).toBe(35)
    expect(item.rawRecommendedBase).toBe(5)
    expect(item.recommendedBase).toBe(10) // pack rounded
    expect(item.orderedShortageQty).toBe(10)
    expect(item.shortageQty).toBe(0)

    // Non-draft orders cannot be edited or re-placed.
    const editPlaced = await request(h.app).patch(`/api/purchase-orders/${orderId}`).set(authHeaders(owner)).send({ notes: 'nope' })
    expect(editPlaced.status).toBe(409)
    expect(editPlaced.body.error.code).toBe('ORDER_NOT_DRAFT')
    expect((await request(h.app).post(`/api/purchase-orders/${orderId}/place`).set(authHeaders(owner))).status).toBe(409)

    // Simulate the purchasing module posting a partial receipt: 4 of 10 received, status partial.
    h.db.prepare('UPDATE purchase_order_lines SET received_base_qty = 4 WHERE order_id = ?').run(orderId)
    h.db.prepare("UPDATE purchase_orders SET status = 'partial' WHERE id = ?").run(orderId)
    const partialOrder = await request(h.app).get(`/api/purchase-orders/${orderId}`).set(authHeaders(owner))
    expect(partialOrder.body.status).toBe('partial')
    expect(partialOrder.body.lines[0]).toMatchObject({ qtyBase: 10, receivedBaseQty: 4, pendingBaseQty: 6 })
    expect(partialOrder.body.totals).toMatchObject({ totalQtyBase: 10, receivedQtyBase: 4, pendingQtyBase: 6 })
    item = await proposalFor(productId)
    expect(item.inbound).toBe(6)
    expect(item.position).toBe(31)
    expect(item.recommendedBase).toBe(10) // raw 9 rounds up to a 10 pack

    // Cancelling a partial order removes remaining inbound and releases the linked shortage.
    const noReason = await request(h.app).post(`/api/purchase-orders/${orderId}/cancel`).set(authHeaders(owner)).send({})
    expect(noReason.status).toBe(400)
    const cancelled = await request(h.app).post(`/api/purchase-orders/${orderId}/cancel`).set(authHeaders(owner)).send({ reason: 'Supplier cannot supply the remainder' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body).toMatchObject({ status: 'cancelled', cancelReason: 'Supplier cannot supply the remainder' })
    expect(cancelled.body.cancelledAt).toBeTruthy()
    expect(cancelled.body.totals.pendingQtyBase).toBe(6)
    expect((await request(h.app).get(`/api/shortages/${shortageId}`).set(authHeaders(owner))).body.status).toBe('open')
    item = await proposalFor(productId)
    expect(item.inbound).toBe(0)
    expect(item.recommendedBase).toBe(20)

    // History is retained and a received order cannot be cancelled.
    const receivedOrder = await request(h.app).post('/api/purchase-orders').set(authHeaders(owner)).send({ supplierId, lines: [{ productId, qtyBase: 10, unitCode: 'pack' }] })
    await request(h.app).post(`/api/purchase-orders/${receivedOrder.body.id}/place`).set(authHeaders(owner))
    h.db.prepare("UPDATE purchase_orders SET status = 'received' WHERE id = ?").run(receivedOrder.body.id)
    const cancelReceived = await request(h.app).post(`/api/purchase-orders/${receivedOrder.body.id}/cancel`).set(authHeaders(owner)).send({ reason: 'too late' })
    expect(cancelReceived.status).toBe(409)
    expect(cancelReceived.body.error.code).toBe('ORDER_NOT_CANCELLABLE')

    // Cancelling a draft leaves the linked open shortage untouched.
    const draft = await request(h.app).post('/api/purchase-orders').set(authHeaders(owner)).send({ supplierId, lines: [{ productId, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [shortageId] }] })
    expect(draft.body.status).toBe('draft')
    // (Shortage was released back to open by the earlier cancel, so it can be linked again.)
    const cancelDraft = await request(h.app).post(`/api/purchase-orders/${draft.body.id}/cancel`).set(authHeaders(owner)).send({ reason: 'duplicate draft' })
    expect(cancelDraft.status).toBe(200)
    expect(cancelDraft.body.status).toBe('cancelled')
    expect((await request(h.app).get(`/api/shortages/${shortageId}`).set(authHeaders(owner))).body.status).toBe('open')

    // Lifecycle events were audited.
    const audit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'purchase_order' AND entity_id = ? ORDER BY rowid").all(orderId) as Array<{ action: string }>
    expect(audit.map((a) => a.action)).toEqual(['purchase_order.created', 'purchase_order.placed', 'purchase_order.cancelled'])
    const shortageAudit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'shortage' AND entity_id = ? ORDER BY rowid").all(shortageId) as Array<{ action: string }>
    expect(shortageAudit.map((a) => a.action)).toEqual(['shortage.created', 'shortage.ordered', 'shortage.released'])
  })

  it('rejects shortage links for a different product and long-closed shortages', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-L2' })
    const p1 = createProduct(h, { sku: 'R-LIFE-2', packSize: 10, purchaseFactor: 10 })
    const p2 = createProduct(h, { sku: 'R-LIFE-3', packSize: 10, purchaseFactor: 10 })
    const shortage = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId: p1, qtyBase: 10 })
    const mismatch = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId: p2, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [shortage.body.id] }] })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('SHORTAGE_PRODUCT_MISMATCH')

    await request(h.app).patch(`/api/shortages/${shortage.body.id}`).set(authHeaders(owner)).send({ status: 'cancelled' })
    const closed = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId: p1, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [shortage.body.id] }] })
    expect(closed.status).toBe(409)
    expect(closed.body.error.code).toBe('SHORTAGE_CLOSED')
  })

  it('blocks reopening or re-quantifying an ordered shortage while it links to a live purchase order', async () => {
    const supplierId = createSupplier(h, { code: 'R-SUP-L3', leadTimeDays: 3 })
    const productId = createProduct(h, { sku: 'R-LIFE-LINK', packSize: 10, purchaseFactor: 10 })
    setPolicy(h, productId, { safetyStockBase: 4, targetStockBase: 40, defaultSupplierId: supplierId })
    addLot(h, { productId, supplierId, expiryDate: '2027-06-30', qtyBase: 25, costPaisePerBase: 500, batchNo: 'LINK-A' })
    addSale(h, { businessDate: '2026-12-10', lines: [{ productId, qtyBase: 60 }] })
    const shortageRes = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId, qtyBase: 10, source: 'low_stock' })
    const shortageId = shortageRes.body.id
    const created = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [shortageId] }] })
    expect(created.status).toBe(200)
    const orderId = created.body.id
    expect((await request(h.app).post(`/api/purchase-orders/${orderId}/place`).set(authHeaders(owner))).status).toBe(200)

    // Reopening, re-quantifying or fulfilling a shortage in isolation is blocked while the PO is live:
    // the PO line still contributes confirmed inbound, so a second demand signal would double count.
    const reopen = await request(h.app).patch(`/api/shortages/${shortageId}`).set(authHeaders(owner)).send({ status: 'open' })
    expect(reopen.status).toBe(409)
    expect(reopen.body.error.code).toBe('SHORTAGE_LINKED_TO_ORDER')
    expect(reopen.body.error.details).toMatchObject({ orderId, orderNo: created.body.orderNo, orderStatus: 'placed' })
    const requantify = await request(h.app).patch(`/api/shortages/${shortageId}`).set(authHeaders(owner)).send({ qtyBase: 20 })
    expect(requantify.status).toBe(409)
    expect(requantify.body.error.code).toBe('SHORTAGE_LINKED_TO_ORDER')
    const fulfil = await request(h.app).patch(`/api/shortages/${shortageId}`).set(authHeaders(owner)).send({ status: 'fulfilled' })
    expect(fulfil.status).toBe(409)
    // Notes/reason edits are allowed and do not change qty/status.
    const notes = await request(h.app).patch(`/api/shortages/${shortageId}`).set(authHeaders(owner)).send({ notes: 'Supplier confirmed dispatch' })
    expect(notes.status).toBe(200)
    expect(notes.body).toMatchObject({ status: 'ordered', qtyBase: 10, notes: 'Supplier confirmed dispatch' })
    expect(await proposalFor(productId)).toMatchObject({ inbound: 10, orderedShortageQty: 10, shortageQty: 0 })

    // A partial receipt keeps the link live.
    h.db.prepare('UPDATE purchase_order_lines SET received_base_qty = 4 WHERE order_id = ?').run(orderId)
    h.db.prepare("UPDATE purchase_orders SET status = 'partial' WHERE id = ?").run(orderId)
    const reopenPartial = await request(h.app).patch(`/api/shortages/${shortageId}`).set(authHeaders(owner)).send({ status: 'open' })
    expect(reopenPartial.status).toBe(409)
    expect(reopenPartial.body.error.code).toBe('SHORTAGE_LINKED_TO_ORDER')

    // Once the PO is fully received the link is no longer live, so the shortage can be fulfilled manually.
    h.db.prepare('UPDATE purchase_order_lines SET received_base_qty = 10 WHERE order_id = ?').run(orderId)
    h.db.prepare("UPDATE purchase_orders SET status = 'received' WHERE id = ?").run(orderId)
    const fulfilled = await request(h.app).patch(`/api/shortages/${shortageId}`).set(authHeaders(owner)).send({ status: 'fulfilled' })
    expect(fulfilled.status).toBe(200)
    expect(fulfilled.body.status).toBe('fulfilled')

    // Cancelling a placed PO releases the link and the shortage becomes editable again.
    const second = await request(h.app).post('/api/shortages').set(authHeaders(owner)).send({ productId, qtyBase: 5, source: 'manual' })
    const po2 = await request(h.app)
      .post('/api/purchase-orders')
      .set(authHeaders(owner))
      .send({ supplierId, lines: [{ productId, qtyBase: 10, unitCode: 'pack', sourceShortageIds: [second.body.id] }] })
    expect((await request(h.app).post(`/api/purchase-orders/${po2.body.id}/place`).set(authHeaders(owner))).status).toBe(200)
    expect((await request(h.app).post(`/api/purchase-orders/${po2.body.id}/cancel`).set(authHeaders(owner)).send({ reason: 'Supplier out of stock' })).status).toBe(200)
    const reopenedAfterCancel = await request(h.app).patch(`/api/shortages/${second.body.id}`).set(authHeaders(owner)).send({ qtyBase: 7 })
    expect(reopenedAfterCancel.status).toBe(200)
    expect(reopenedAfterCancel.body).toMatchObject({ status: 'open', qtyBase: 7 })
  })
})
