import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { authHeaders, DEMO, login, makeHarness, type TestHarness } from '../helpers/app'
import { listEligibleLots, moveStockState, planSaleAllocations } from '../../src/server/services/inventory-core'
import {
  addLot,
  addPurchase,
  businessDateOf,
  createProduct,
  createSupplier,
  ownerIdOf,
  saleableOf,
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

function supplierLedgerBalance(supplierId: string): number {
  return Number(
    (h.db.prepare("SELECT COALESCE(SUM(amount_paise), 0) AS b FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND party_id = ?").get(storeIdOf(h), supplierId) as { b: number }).b,
  )
}

interface ReturnLotSetup {
  supplierId: string
  productId: string
  lotId: string
  purchaseId: string
  invoiceNo: string
}

function lotWithPurchase(o: {
  sku: string
  supplierCode: string
  window: number
  termsVerified: boolean
  expiryDate: string
  qtyBase: number
  costPaisePerBase?: number
  batchNo?: string
}): ReturnLotSetup {
  const supplierId = createSupplier(h, { code: o.supplierCode, name: `Fixture Supplier ${o.supplierCode}`, returnWindowDays: o.window, termsVerified: o.termsVerified, leadTimeDays: 2 })
  const productId = createProduct(h, { sku: o.sku, name: `Fixture Return ${o.sku}`, packSize: 10, purchaseFactor: 10 })
  const cost = o.costPaisePerBase ?? 5000
  const purchase = addPurchase(h, {
    supplierId,
    totalPaise: o.qtyBase * cost,
    lines: [{ productId, qtyBase: o.qtyBase, batchNo: o.batchNo ?? `${o.sku}-B1`, expiryDate: o.expiryDate }],
  })
  const lotId = addLot(h, {
    productId,
    supplierId,
    purchaseId: purchase.purchaseId,
    purchaseLineId: purchase.lineIds[0],
    batchNo: o.batchNo ?? `${o.sku}-B1`,
    expiryDate: o.expiryDate,
    qtyBase: o.qtyBase,
    costPaisePerBase: cost,
  })
  return { supplierId, productId, lotId, purchaseId: purchase.purchaseId, invoiceNo: purchase.invoiceNo }
}

describe('EXP-01 batch expiry and return-deadline action queue', () => {
  it('buckets expired, 20/45/75/120-day lots with per-supplier verified terms, unknown terms and per-lot quantity/value', async () => {
    const supplierA = createSupplier(h, { code: 'E-SUP-A', name: 'Fixture A Pharma', returnWindowDays: 10, termsVerified: true })
    const supplierB = createSupplier(h, { code: 'E-SUP-B', name: 'Fixture B Distributors', returnWindowDays: 45, termsVerified: true })
    const supplierC = createSupplier(h, { code: 'E-SUP-C', name: 'Fixture C Unverified', returnWindowDays: 30, termsVerified: false })
    const productId = createProduct(h, { sku: 'E-QUEUE-1', name: 'Fixture Queue Product', packSize: 10, purchaseFactor: 10, rack: 'FIX-EXP' })

    // 1. Expired 12 days ago, verified 10-day window: deadline was 2026-11-30, no recovery assumed.
    const expiredLot = addLot(h, { productId, supplierId: supplierA, batchNo: 'E-EXPIRED', expiryDate: '2026-12-10', qtyBase: 10, costPaisePerBase: 200 })
    // 2. 20 days left, verified 10-day window: deadline 2027-01-01, still eligible.
    const d20Lot = addLot(h, { productId, supplierId: supplierA, batchNo: 'E-D20', expiryDate: '2027-01-11', qtyBase: 20, costPaisePerBase: 300 })
    // 3. 45 days left, verified 45-day window: deadline is today (2026-12-22), eligible.
    const d45Lot = addLot(h, { productId, supplierId: supplierB, batchNo: 'E-D45', expiryDate: '2027-02-05', qtyBase: 30, costPaisePerBase: 400 })
    // 4. 75 days left, verified 45-day window, 40 saleable + 5 quarantined. Deadline 2027-01-21.
    const d75VerifiedLot = addLot(h, { productId, supplierId: supplierB, batchNo: 'E-D75V', expiryDate: '2027-03-07', qtyBase: 45, costPaisePerBase: 500 })
    moveStockState(h.db, {
      storeId: storeIdOf(h),
      lotId: d75VerifiedLot,
      productId,
      type: 'fixture_quarantine',
      from: 'saleable',
      to: 'quarantined',
      qtyBase: 5,
      sourceType: 'fixture',
      sourceId: null,
      actorUserId: ownerIdOf(h),
      businessDate: businessDateOf(h),
      now: h.now(),
    })
    // 5. 75 days left, unverified supplier terms: review only, no deadline and no assumed recovery.
    const d75UnverifiedLot = addLot(h, { productId, supplierId: supplierC, batchNo: 'E-D75U', expiryDate: '2027-03-07', qtyBase: 15, costPaisePerBase: 500 })
    // 6. 45 days left, opening stock with no supplier at all.
    const noSupplierLot = addLot(h, { productId, supplierId: null, batchNo: 'E-NOSUP', expiryDate: '2027-02-05', qtyBase: 5, costPaisePerBase: 100 })
    // 7. 120 days left on a different rack, verified 45-day window: only in days=all / >90.
    const d120Lot = addLot(h, { productId, supplierId: supplierB, batchNo: 'E-D120', expiryDate: '2027-04-21', qtyBase: 12, costPaisePerBase: 100, rack: 'FIX-RACK2' })

    const all = await request(h.app).get(`/api/expiry/queue?days=all&productId=${productId}`).set(authHeaders(cashier))
    expect(all.status).toBe(200)
    expect(all.body.businessDate).toBe('2026-12-22')
    expect(all.body.days).toBe('all')
    expect(all.body.items).toHaveLength(7)
    expect(all.body.totals).toMatchObject({ lotCount: 7, qtyBase: 137, valuePaise: 51700, recoverableValuePaise: 41700, termUnknownCount: 2, expiredCount: 1 })
    expect(all.body.buckets).toEqual([
      { key: 'expired', lotCount: 1, qtyBase: 10, valuePaise: 2000, recoverableValuePaise: 0 },
      { key: '<=30', lotCount: 1, qtyBase: 20, valuePaise: 6000, recoverableValuePaise: 6000 },
      { key: '<=60', lotCount: 2, qtyBase: 35, valuePaise: 12500, recoverableValuePaise: 12000 },
      { key: '<=90', lotCount: 2, qtyBase: 60, valuePaise: 30000, recoverableValuePaise: 22500 },
      { key: '>90', lotCount: 1, qtyBase: 12, valuePaise: 1200, recoverableValuePaise: 1200 },
    ])
    const byLot = new Map<string, any>(all.body.items.map((i: any) => [i.lotId, i]))

    expect(byLot.get(expiredLot)).toMatchObject({
      batchNo: 'E-EXPIRED', daysToExpiry: -12, bucket: 'expired', saleableQty: 10, quarantinedQty: 0, qtyBase: 10,
      supplierName: 'Fixture A Pharma', returnWindowDays: 10, returnTermsVerified: true, termUnknown: false,
      returnDeadline: '2026-11-30', daysToReturnDeadline: -22, returnEligible: false, deadlinePassed: true,
      valuePaise: 2000, recoverableValuePaise: 0, action: 'expired', priority: 1, saleEligible: false,
    })
    expect(byLot.get(expiredLot).reasons).toEqual(expect.arrayContaining(['expired', 'return_deadline_passed']))

    expect(byLot.get(d20Lot)).toMatchObject({
      daysToExpiry: 20, bucket: '<=30', returnDeadline: '2027-01-01', daysToReturnDeadline: 10,
      returnEligible: true, deadlinePassed: false, termUnknown: false, valuePaise: 6000, recoverableValuePaise: 6000,
      action: 'return_due', priority: 3, saleEligible: true,
    })
    expect(byLot.get(d45Lot)).toMatchObject({
      daysToExpiry: 45, bucket: '<=60', returnDeadline: '2026-12-22', daysToReturnDeadline: 0,
      returnEligible: true, valuePaise: 12000, recoverableValuePaise: 12000, action: 'return_urgent', priority: 2,
    })
    expect(byLot.get(d75VerifiedLot)).toMatchObject({
      daysToExpiry: 75, bucket: '<=90', saleableQty: 40, quarantinedQty: 5, qtyBase: 45, rack: 'FIX-EXP',
      returnDeadline: '2027-01-21', daysToReturnDeadline: 30, returnEligible: true, termUnknown: false,
      valuePaise: 22500, recoverableValuePaise: 22500, action: 'return_due', priority: 3,
    })
    expect(byLot.get(d75UnverifiedLot)).toMatchObject({
      daysToExpiry: 75, bucket: '<=90', supplierName: 'Fixture C Unverified', returnTermsVerified: false, termUnknown: true,
      returnWindowDays: 30, returnDeadline: null, daysToReturnDeadline: null, returnEligible: false,
      valuePaise: 7500, recoverableValuePaise: 0, action: 'review_terms', priority: 2,
    })
    expect(byLot.get(noSupplierLot)).toMatchObject({
      supplierId: null, supplierName: null, termUnknown: true, returnDeadline: null, daysToExpiry: 45,
      recoverableValuePaise: 0, action: 'review_terms',
    })
    expect(byLot.get(d120Lot)).toMatchObject({
      daysToExpiry: 120, bucket: '>90', rack: 'FIX-RACK2', returnDeadline: '2027-03-07', daysToReturnDeadline: 75,
      returnEligible: true, recoverableValuePaise: 1200, action: 'return_due', priority: 3,
    })

    // Configurable day filters: expired is always included; 30/60/90 progressively widen.
    const d30 = await request(h.app).get(`/api/expiry/queue?days=30&productId=${productId}`).set(authHeaders(cashier))
    expect(d30.body.items.map((i: any) => i.batchNo).sort()).toEqual(['E-D20', 'E-EXPIRED'].sort())
    expect(d30.body.totals.qtyBase).toBe(30)
    const d60 = await request(h.app).get(`/api/expiry/queue?days=60&productId=${productId}`).set(authHeaders(cashier))
    expect(d60.body.items.map((i: any) => i.batchNo).sort()).toEqual(['E-D20', 'E-D45', 'E-EXPIRED', 'E-NOSUP'].sort())
    const d90 = await request(h.app).get(`/api/expiry/queue?days=90&productId=${productId}`).set(authHeaders(cashier))
    expect(d90.body.items).toHaveLength(6)
    expect(d90.body.items.some((i: any) => i.lotId === d120Lot)).toBe(false)

    // Supplier / rack filters.
    const bySupplier = await request(h.app).get(`/api/expiry/queue?days=all&productId=${productId}&supplierId=${supplierB}`).set(authHeaders(owner))
    expect(bySupplier.body.items.map((i: any) => i.batchNo).sort()).toEqual(['E-D120', 'E-D45', 'E-D75V'].sort())
    const byRack = await request(h.app).get(`/api/expiry/queue?days=all&productId=${productId}&rack=FIX-RACK2`).set(authHeaders(owner))
    expect(byRack.body.items.map((i: any) => i.batchNo)).toEqual(['E-D120'])

    // Local CSV export includes the queue rows and pays no attention to stock.
    const csv = await request(h.app).get(`/api/expiry/queue?days=all&productId=${productId}&format=csv`).set(authHeaders(owner))
    expect(csv.status).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    const csvLines = csv.text.trim().split(/\r?\n/)
    expect(csvLines).toHaveLength(8)
    expect(csvLines[0]).toContain('lotId,skuCode,productName')
    expect(csv.text).toContain('E-EXPIRED')
    expect(csv.text).toContain('E-D75U')
    expect(csv.text).toContain(',yes,')

    // Permissions: expiry.read / report.inventory can read; unauthenticated cannot; bad filter rejected.
    expect((await request(h.app).get(`/api/expiry/queue?productId=${productId}`).set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get(`/api/expiry/queue?productId=${productId}`).set(authHeaders(stock))).status).toBe(200)
    expect((await request(h.app).get('/api/expiry/queue')).status).toBe(401)
    const badDays = await request(h.app).get('/api/expiry/queue?days=14').set(authHeaders(owner))
    expect(badDays.status).toBe(400)
    expect(badDays.body.error.code).toBe('INVALID_DAYS_FILTER')

    // Expired lots are not saleable through the inventory gate (queue-linked billing is impossible).
    const eligible = listEligibleLots(h.db, storeIdOf(h), productId, businessDateOf(h)).map((l) => l.id)
    expect(eligible).not.toContain(expiredLot)
    expect(eligible).toContain(d20Lot)
    expect(eligible).toContain(d120Lot)
    let blocked: any = null
    try {
      planSaleAllocations(h.db, { storeId: storeIdOf(h), productId, qtyBase: 123, businessDate: businessDateOf(h) })
    } catch (error) {
      blocked = error
    }
    expect(blocked?.code).toBe('INSUFFICIENT_STOCK')
  })
})

describe('EXP-02 quarantine and supplier returns', () => {
  it('quarantines selected qty immediately, validates over-return/supplier/opening stock, edits and cancels drafts, and produces a slip with purchase reference', async () => {
    const setup = lotWithPurchase({ sku: 'E-RET-1', supplierCode: 'E-RET-SUP1', window: 30, termsVerified: true, expiryDate: '2027-06-30', qtyBase: 10, costPaisePerBase: 5000, batchNo: 'ERET1' })
    expect(supplierLedgerBalance(setup.supplierId)).toBe(50000)

    const created = await request(h.app)
      .post('/api/supplier-returns')
      .set(authHeaders(stock))
      .send({ lotId: setup.lotId, qtyBase: 3, reason: 'expiry', notes: 'Short-dated strip' })
    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({
      returnNo: 'SR-0001',
      supplierId: setup.supplierId,
      supplierName: 'Fixture Supplier E-RET-SUP1',
      purchaseId: setup.purchaseId,
      purchaseInvoiceNo: setup.invoiceNo,
      lotId: setup.lotId,
      productId: setup.productId,
      batchNo: 'ERET1',
      qtyBase: 3,
      expectedValuePaise: 15000,
      reason: 'expiry',
      status: 'draft',
      termUnknown: false,
      returnTermsVerified: true,
      returnDeadline: '2027-05-31',
      termsUnverified: false,
    })
    expect(created.body.events).toEqual([])
    expect(created.body.reconciliation).toMatchObject({ qtyTotal: 3, expectedValuePaise: 15000, outstandingClaimPaise: 15000, creditedPaise: 0, pendingQty: 3 })
    // Stock is unavailable immediately: 3 of 10 moved saleable -> quarantined.
    expect(saleableOf(h, setup.lotId)).toBe(7)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(3)
    expect(stateBalance(h, setup.lotId, 'returned')).toBe(0)
    // No supplier credit is recorded on draft creation.
    expect(supplierLedgerBalance(setup.supplierId)).toBe(50000)
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM ledger_entries WHERE store_id = ? AND doc_type = 'supplier_return'").get(storeIdOf(h)) as { c: number }).c).toBe(0)

    // Return slip renders from persisted state in html/text/json.
    const slipHtml = await request(h.app).get(`/api/supplier-returns/${created.body.id}/slip?format=html`).set(authHeaders(owner))
    expect(slipHtml.status).toBe(200)
    expect(slipHtml.headers['content-type']).toContain('text/html')
    expect(slipHtml.text).toContain('SR-0001')
    expect(slipHtml.text).toContain('Fixture Supplier E-RET-SUP1')
    expect(slipHtml.text).toContain(setup.invoiceNo)
    expect(slipHtml.text).toContain('ERET1')
    const slipText = await request(h.app).get(`/api/supplier-returns/${created.body.id}/slip?format=text`).set(authHeaders(owner))
    expect(slipText.text).toContain('SUPPLIER RETURN SLIP')
    expect(slipText.text).toContain('Source purchase:')
    const slipJson = await request(h.app).get(`/api/supplier-returns/${created.body.id}/slip?format=json`).set(authHeaders(owner))
    expect(slipJson.body.returnNo).toBe('SR-0001')

    // Over-return: only 7 base units remain available (saleable 7 + quarantined 3 - 3 held by the draft).
    const overReturn = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 8, reason: 'expiry' })
    expect(overReturn.status).toBe(409)
    expect(overReturn.body.error.code).toBe('INSUFFICIENT_RETURNABLE_QTY')
    expect(overReturn.body.error.details.available).toBe(7)
    expect(saleableOf(h, setup.lotId)).toBe(7)

    // A second draft for the remaining 7 quarantines everything, then no further return is possible.
    const second = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 7, reason: 'damage' })
    expect(second.status).toBe(200)
    expect(second.body.returnNo).toBe('SR-0002')
    expect(saleableOf(h, setup.lotId)).toBe(0)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(10)
    const third = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 1, reason: 'expiry' })
    expect(third.status).toBe(409)
    expect(third.body.error.code).toBe('INSUFFICIENT_RETURNABLE_QTY')

    // Draft correction and cancellation only release units this return moved out of saleable.
    const cancelledSecond = await request(h.app).post(`/api/supplier-returns/${second.body.id}/cancel`).set(authHeaders(owner)).send({ reason: 'counted wrong lot' })
    expect(cancelledSecond.status).toBe(200)
    expect(cancelledSecond.body.status).toBe('cancelled')
    expect(saleableOf(h, setup.lotId)).toBe(7)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(3)

    const patchedUp = await request(h.app).patch(`/api/supplier-returns/${created.body.id}`).set(authHeaders(owner)).send({ qtyBase: 5, reason: 'expiry', notes: 'Recounted' })
    expect(patchedUp.status).toBe(200)
    expect(patchedUp.body.qtyBase).toBe(5)
    expect(patchedUp.body.expectedValuePaise).toBe(25000) // recomputed at lot cost
    expect(saleableOf(h, setup.lotId)).toBe(5)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(5)

    const patchedDown = await request(h.app).patch(`/api/supplier-returns/${created.body.id}`).set(authHeaders(owner)).send({ qtyBase: 2, expectedValuePaise: 9000 })
    expect(patchedDown.status).toBe(200)
    expect(patchedDown.body.qtyBase).toBe(2)
    expect(patchedDown.body.expectedValuePaise).toBe(9000)
    expect(saleableOf(h, setup.lotId)).toBe(8)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(2)

    const cancelled = await request(h.app).post(`/api/supplier-returns/${created.body.id}/cancel`).set(authHeaders(owner)).send({ reason: 'not needed' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.status).toBe('cancelled')
    expect(saleableOf(h, setup.lotId)).toBe(10)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(0)
    expect(stateBalance(h, setup.lotId, 'returned')).toBe(0)
    // History is retained after cancellation.
    const list = await request(h.app).get(`/api/supplier-returns?lotId=${setup.lotId}`).set(authHeaders(owner))
    expect(list.body.total).toBe(2)
    expect(list.body.items.map((i: any) => i.status).sort()).toEqual(['cancelled', 'cancelled'])
    // Cancelled return cannot be dispatched.
    expect((await request(h.app).post(`/api/supplier-returns/${created.body.id}/dispatch`).set(authHeaders(stock))).status).toBe(409)

    // Different supplier purchase mismatch and opening stock without a purchase are rejected.
    const other = lotWithPurchase({ sku: 'E-RET-2', supplierCode: 'E-RET-SUP2', window: 30, termsVerified: true, expiryDate: '2027-06-30', qtyBase: 5, costPaisePerBase: 1000, batchNo: 'ERET2' })
    const mismatch = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, purchaseId: other.purchaseId, qtyBase: 1, reason: 'expiry' })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('SUPPLIER_MISMATCH')
    const openingLot = addLot(h, { productId: setup.productId, supplierId: setup.supplierId, batchNo: 'ERET-OPENING', expiryDate: '2027-06-30', qtyBase: 2, costPaisePerBase: 5000 })
    const noPurchase = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: openingLot, qtyBase: 1, reason: 'expiry' })
    expect(noPurchase.status).toBe(409)
    expect(noPurchase.body.error.code).toBe('PURCHASE_REQUIRED')

    // Permissions: expiry.manage required to create; cashier and accountant are rejected.
    expect((await request(h.app).post('/api/supplier-returns').set(authHeaders(cashier)).send({ lotId: setup.lotId, qtyBase: 1, reason: 'expiry' })).status).toBe(403)
    expect((await request(h.app).post('/api/supplier-returns').set(authHeaders(accountant)).send({ lotId: setup.lotId, qtyBase: 1, reason: 'expiry' })).status).toBe(403)
  })

  it('dispatch moves quarantined stock to returned, removes it from the expiry queue, records no credit, and blocks over-return', async () => {
    const setup = lotWithPurchase({ sku: 'E-DISP-1', supplierCode: 'E-DISP-SUP', window: 30, termsVerified: true, expiryDate: '2027-06-30', qtyBase: 10, costPaisePerBase: 5000, batchNo: 'EDISP1' })
    const created = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 10, reason: 'expiry' })
    expect(created.status).toBe(200)

    // The queue still sees the lot while it is quarantined: qty is not saleable but remains held value.
    const queued = await request(h.app).get(`/api/expiry/queue?days=all&productId=${setup.productId}`).set(authHeaders(owner))
    expect(queued.body.items).toHaveLength(1)
    expect(queued.body.items[0]).toMatchObject({ lotId: setup.lotId, saleableQty: 0, quarantinedQty: 10, qtyBase: 10, valuePaise: 50000 })
    // Quarantined stock is not saleable through the billing gate.
    expect(queued.body.items[0].saleEligible).toBe(false)

    const forbiddenDispatch = await request(h.app).post(`/api/supplier-returns/${created.body.id}/dispatch`).set(authHeaders(cashier))
    expect(forbiddenDispatch.status).toBe(403)
    const dispatched = await request(h.app).post(`/api/supplier-returns/${created.body.id}/dispatch`).set(authHeaders(stock))
    expect(dispatched.status).toBe(200)
    expect(dispatched.body.status).toBe('dispatched')
    expect(dispatched.body.dispatchedAt).toBeTruthy()
    expect(dispatched.body.events).toEqual([])
    expect(saleableOf(h, setup.lotId)).toBe(0)
    expect(stateBalance(h, setup.lotId, 'quarantined')).toBe(0)
    expect(stateBalance(h, setup.lotId, 'returned')).toBe(10)

    // Dispatched does not imply settled credit: supplier payable and return claim remain untouched.
    expect(supplierLedgerBalance(setup.supplierId)).toBe(50000)
    expect(dispatched.body.reconciliation).toMatchObject({ creditedPaise: 0, outstandingClaimPaise: 50000 })
    const refresh = await request(h.app).get(`/api/expiry/queue?days=all&productId=${setup.productId}`).set(authHeaders(owner))
    expect(refresh.body.items).toHaveLength(0)

    // Cannot dispatch/cancel/edit after dispatch; cannot over-return the same lot.
    expect((await request(h.app).post(`/api/supplier-returns/${created.body.id}/dispatch`).set(authHeaders(stock))).status).toBe(409)
    expect((await request(h.app).post(`/api/supplier-returns/${created.body.id}/cancel`).set(authHeaders(owner)).send({})).status).toBe(409)
    expect((await request(h.app).patch(`/api/supplier-returns/${created.body.id}`).set(authHeaders(owner)).send({ qtyBase: 5 })).status).toBe(409)
    const over = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 1, reason: 'expiry' })
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('INSUFFICIENT_RETURNABLE_QTY')

    const audit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'supplier_return' AND entity_id = ? ORDER BY rowid").all(created.body.id) as Array<{ action: string }>
    expect(audit.map((a) => a.action)).toEqual(['supplier_return.created', 'supplier_return.dispatched'])
  })

  it('blocks returns past a verified deadline unless explicitly overridden, allows unverified terms as review, and accepts a return on the deadline day', async () => {
    // Verified 10-day window; lot expires 2026-12-25 => deadline 2026-12-15 (passed).
    const passed = lotWithPurchase({ sku: 'E-DEAD-1', supplierCode: 'E-DEAD-SUP', window: 10, termsVerified: true, expiryDate: '2026-12-25', qtyBase: 10, costPaisePerBase: 5000, batchNo: 'EDEAD1' })
    const queued = await request(h.app).get(`/api/expiry/queue?days=30&productId=${passed.productId}`).set(authHeaders(owner))
    expect(queued.body.items[0]).toMatchObject({ daysToExpiry: 3, returnDeadline: '2026-12-15', deadlinePassed: true, returnEligible: false, recoverableValuePaise: 0, action: 'deadline_passed', priority: 2, termUnknown: false })
    const blocked = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: passed.lotId, qtyBase: 3, reason: 'expiry' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('RETURN_DEADLINE_PASSED')
    expect(blocked.body.error.details.returnDeadline).toBe('2026-12-15')
    expect(saleableOf(h, passed.lotId)).toBe(10)
    const override = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: passed.lotId, qtyBase: 3, reason: 'expiry', overrideDeadline: true, notes: 'Owner approved goodwill return' })
    expect(override.status).toBe(200)
    expect(override.body.status).toBe('draft')
    expect(override.body.returnDeadline).toBe('2026-12-15')
    expect(saleableOf(h, passed.lotId)).toBe(7)
    const overrideAudit = h.db.prepare("SELECT after_json FROM audit_events WHERE action = 'supplier_return.created' AND entity_id = ?").get(override.body.id) as { after_json: string }
    expect(JSON.parse(overrideAudit.after_json)).toMatchObject({ deadlineOverride: true, termUnknown: false })

    // Unverified terms: queue flags review, no deadline/value assumed; a return is allowed but records no credit.
    const unverified = lotWithPurchase({ sku: 'E-UNV-1', supplierCode: 'E-UNV-SUP', window: 30, termsVerified: false, expiryDate: '2027-06-30', qtyBase: 10, costPaisePerBase: 5000, batchNo: 'EUNV1' })
    const unvQueue = await request(h.app).get(`/api/expiry/queue?days=all&productId=${unverified.productId}`).set(authHeaders(owner))
    expect(unvQueue.body.items[0]).toMatchObject({ termUnknown: true, returnTermsVerified: false, returnDeadline: null, recoverableValuePaise: 0, action: 'review_terms', valuePaise: 50000 })
    const unvReturn = await request(h.app).post('/api/supplier-returns').set(authHeaders(stock)).send({ lotId: unverified.lotId, qtyBase: 4, reason: 'damage' })
    expect(unvReturn.status).toBe(200)
    expect(unvReturn.body).toMatchObject({ status: 'draft', termUnknown: true, returnTermsVerified: false, returnDeadline: null, termsUnverified: true, expectedValuePaise: 20000 })
    expect(supplierLedgerBalance(unverified.supplierId)).toBe(50000)

    // Deadline day (today) is still eligible with a verified 10-day window.
    const today = lotWithPurchase({ sku: 'E-DEAD-2', supplierCode: 'E-DEAD-SUP2', window: 10, termsVerified: true, expiryDate: '2027-01-01', qtyBase: 6, costPaisePerBase: 2000, batchNo: 'EDEAD2' })
    const todayQueue = await request(h.app).get(`/api/expiry/queue?days=30&productId=${today.productId}`).set(authHeaders(owner))
    expect(todayQueue.body.items[0]).toMatchObject({ daysToExpiry: 10, returnDeadline: '2026-12-22', daysToReturnDeadline: 0, returnEligible: true, action: 'return_urgent' })
    const todayReturn = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: today.lotId, qtyBase: 2, reason: 'expiry' })
    expect(todayReturn.status).toBe(200)
    expect(todayReturn.body.status).toBe('draft')
  })

  it('rejects invalid return input and unknown lots', async () => {
    const setup = lotWithPurchase({ sku: 'E-VAL-1', supplierCode: 'E-VAL-SUP', window: 30, termsVerified: true, expiryDate: '2027-06-30', qtyBase: 5, costPaisePerBase: 1000, batchNo: 'EVAL1' })
    expect((await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 0, reason: 'expiry' })).status).toBe(400)
    expect((await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: setup.lotId, qtyBase: 1, reason: 'coffee' })).status).toBe(400)
    expect((await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: 'missing-lot', qtyBase: 1, reason: 'expiry' })).status).toBe(404)
    expect((await request(h.app).get('/api/supplier-returns?status=bogus').set(authHeaders(owner))).status).toBe(400)
    expect((await request(h.app).get('/api/supplier-returns')).status).toBe(401)
    expect((await request(h.app).get(`/api/supplier-returns/${setup.lotId}`).set(authHeaders(owner))).status).toBe(404)
  })
})
