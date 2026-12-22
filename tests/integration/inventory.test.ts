import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import { appendStockMovement, createLot, listEligibleLots, planSaleAllocations, saleableBalance, stockStateBalance } from '../../src/server/services/inventory-core'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

async function freshHarness(): Promise<TestHarness> {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function storeId(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores').get() as { id: string }).id
}

function businessDate(h: TestHarness): string {
  return (h.db.prepare('SELECT business_date FROM stores WHERE id = ?').get(storeId(h)) as { business_date: string }).business_date
}

function ownerId(h: TestHarness): string {
  return (h.db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as { id: string }).id
}

function productIdBySku(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE sku_code = ?').get(sku) as { id: string }).id
}

function lotIdByBatch(h: TestHarness, batchNo: string): string {
  const rows = h.db.prepare('SELECT id FROM lots WHERE batch_no = ?').all(batchNo) as Array<{ id: string }>
  if (rows.length !== 1) throw new Error(`expected exactly one lot for batch ${batchNo}, got ${rows.length}`)
  return rows[0].id
}

function movementCount(h: TestHarness, lotId?: string): number {
  const row = lotId
    ? (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements WHERE lot_id = ?').get(lotId) as { c: number })
    : (h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements').get() as { c: number })
  return Number(row.c)
}

function addLot(
  h: TestHarness,
  opts: {
    productId: string
    batchNo: string
    expiryDate: string
    qtyBase: number
    mrpPaise?: number
    packSizeBase?: number
    rack?: string | null
    costMicros?: number
    supplierId?: string | null
    purchaseId?: string | null
    purchaseLineId?: string | null
    withMovement?: boolean
  },
): string {
  const store = storeId(h)
  const now = h.now()
  const lot = createLot(h.db, {
    storeId: store,
    productId: opts.productId,
    supplierId: opts.supplierId ?? null,
    purchaseId: opts.purchaseId ?? null,
    purchaseLineId: opts.purchaseLineId ?? null,
    batchNo: opts.batchNo,
    expiryDate: opts.expiryDate,
    mrpPaise: opts.mrpPaise ?? 3000,
    packSizeBase: opts.packSizeBase ?? 10,
    rack: opts.rack ?? null,
    landedCostMicros: opts.costMicros ?? 2_000_000,
    receivedBaseQty: opts.qtyBase,
    createdBy: ownerId(h),
    now,
  })
  if (opts.withMovement !== false) {
    appendStockMovement(h.db, {
      storeId: store,
      lotId: lot.id,
      productId: opts.productId,
      type: 'opening',
      state: 'saleable',
      qtyDelta: opts.qtyBase,
      sourceType: 'opening',
      sourceId: null,
      reason: 'Synthetic test receipt',
      actorUserId: ownerId(h),
      businessDate: businessDate(h),
      now,
    })
  }
  return lot.id
}

function insertPurchaseWithLine(
  h: TestHarness,
  opts: { supplierId: string; invoiceNo: string; invoiceDate: string; productId: string; batchNo: string; expiryDate: string; qtyUnits: number; acceptedBase: number; mrpPaise?: number; ptrPaise?: number },
): { purchaseId: string; lineId: string } {
  const purchaseId = newId()
  const lineId = newId()
  const ts = h.now().toISOString()
  h.db
    .prepare(
      `INSERT INTO purchases(id, store_id, supplier_id, invoice_no, invoice_no_normalized, invoice_date, status, source, subtotal_paise, taxable_paise, tax_paise, total_paise, created_by, created_at, updated_at, posted_by, posted_at)
       VALUES (?, ?, ?, ?, ?, ?, 'posted', 'manual', 60000, 60000, 0, 60000, ?, ?, ?, ?, ?)`,
    )
    .run(purchaseId, storeId(h), opts.supplierId, opts.invoiceNo, opts.invoiceNo.toUpperCase(), opts.invoiceDate, ownerId(h), ts, ts, ownerId(h), ts)
  h.db
    .prepare(
      `INSERT INTO purchase_lines(id, purchase_id, line_no, product_id, product_name_text, batch_no, expiry_date, qty_units, accepted_units, unit_code, unit_factor, qty_base, accepted_base, ptr_paise, mrp_paise, line_total_paise, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'pack', 10, ?, ?, ?, ?, 60000, ?, ?)`,
    )
    .run(lineId, purchaseId, opts.productId, 'Demo Para 500', opts.batchNo, opts.expiryDate, opts.qtyUnits, opts.qtyUnits, opts.acceptedBase, opts.acceptedBase, opts.ptrPaise ?? 6000, opts.mrpPaise ?? 3000, ts, ts)
  return { purchaseId, lineId }
}

function insertSaleWithLot(
  h: TestHarness,
  opts: { productId: string; lotId: string; batchNo: string; expiryDate: string; qtyBase: number; customerName: string; customerPhone: string },
): string {
  const saleId = newId()
  const lineId = newId()
  const sllId = newId()
  const ts = h.now().toISOString()
  const nextNumber = ((h.db.prepare('SELECT COALESCE(MAX(invoice_number), 9000) AS n FROM sales').get() as { n: number }).n ?? 9000) + 1
  const customer = { name: opts.customerName, phone: opts.customerPhone, stateCode: '27', customerType: 'individual' }
  h.db
    .prepare(
      `INSERT INTO sales(id, store_id, invoice_series, invoice_number, invoice_no, status, business_date, sold_at, customer_snapshot_json, seller_snapshot_json, gross_paise, taxable_paise, total_paise, cogs_paise, created_by, created_at)
       VALUES (?, ?, 'MAIN', ?, ?, 'posted', '2026-12-22', ?, ?, '{}', 2400, 2143, 2400, 1000, ?, ?)`,
    )
    .run(saleId, storeId(h), nextNumber, `TST-${nextNumber}`, ts, JSON.stringify(customer), ownerId(h), ts)
  h.db
    .prepare(
      `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise, unit_price_paise, gross_paise, taxable_paise, line_total_paise, cogs_paise, created_at)
       VALUES (?, ?, 1, ?, ?, 'tablet', ?, ?, 800, 800, ?, 2143, 2400, 1000, ?)`,
    )
    .run(lineId, saleId, opts.productId, JSON.stringify({ skuCode: 'DEMO-PARA-500', name: 'Demo Para 500' }), opts.qtyBase, opts.qtyBase, opts.qtyBase * 800, ts)
  h.db
    .prepare(
      `INSERT INTO sale_line_lots(id, sale_line_id, sale_id, lot_id, product_id, qty_base, unit_cost_micros, cogs_paise, mrp_snapshot_paise, expiry_snapshot, batch_snapshot, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1800000, 1000, 3000, ?, ?, ?)`,
    )
    .run(sllId, lineId, saleId, opts.lotId, opts.productId, opts.qtyBase, opts.expiryDate, opts.batchNo, ts)
  // A real sale posting also writes the append-only sale movement; mirror that here.
  appendStockMovement(h.db, {
    storeId: storeId(h),
    lotId: opts.lotId,
    productId: opts.productId,
    type: 'sale',
    state: 'saleable',
    qtyDelta: -opts.qtyBase,
    sourceType: 'sale',
    sourceId: saleId,
    reason: 'Synthetic historic sale',
    actorUserId: ownerId(h),
    businessDate: '2026-12-22',
    now: h.now(),
  })
  return saleId
}

async function createProductViaApi(h: TestHarness, owner: { cookie: string; csrf?: string }, overrides: Record<string, unknown> = {}): Promise<{ id: string; skuCode: string }> {
  const body = {
    skuCode: 'INV-NEW-10',
    name: 'Inventory New Demo',
    strength: '10 mg',
    dosageForm: 'Tablet',
    packSizeBase: 10,
    packLabel: 'Strip of 10 tablets',
    baseUnitLabel: 'tablet',
    splittable: true,
    barcode: null,
    defaultRack: null,
    rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic fixture' },
    ...overrides,
  }
  const res = await request(h.app).post('/api/products').set(authHeaders(owner)).send(body)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.product
}

describe('INV-01 lot-level ledger views, balances and reconciliation', () => {
  it('returns independent lot balances with batch/expiry/MRP/cost/rack and a reconciled state summary', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const before = movementCount(h)

    const res = await request(h.app).get(`/api/inventory/lots?productId=${para500}`).set(authHeaders(owner))
    expect(res.status).toBe(200)
    expect(res.body.total).toBe(2)
    const a = res.body.items.find((i: { batchNo: string }) => i.batchNo === 'DP500-A')
    const b = res.body.items.find((i: { batchNo: string }) => i.batchNo === 'DP500-B')
    expect(a).toMatchObject({ expiryDate: '2027-02-28', mrpPaise: 3000, landedCostMicros: 1_800_000, rack: 'A-01', rackDisplay: 'A-01', totalBase: 120 })
    expect(a.balances).toMatchObject({ saleable: 120, reserved: 0, quarantined: 0, recalled: 0 })
    expect(a.saleableValuePaise).toBe(216)
    expect(b).toMatchObject({ expiryDate: '2027-06-30', mrpPaise: 3200, landedCostMicros: 1_900_000, rack: 'A-02', totalBase: 100 })
    expect(b.balances.saleable).toBe(100)
    expect(b.saleableValuePaise).toBe(190)
    expect(a.product).toMatchObject({ skuCode: 'DEMO-PARA-500', name: 'Demo Para 500', strength: '500 mg' })

    // Filters: rack, batch, search, state, expiring-before, zero inclusion.
    const rack = await request(h.app).get('/api/inventory/lots?rack=A-01').set(authHeaders(owner))
    expect(rack.body.items.map((i: { batchNo: string }) => i.batchNo)).toEqual(['DP500-A'])
    const batch = await request(h.app).get('/api/inventory/lots?batch=DP500-B').set(authHeaders(owner))
    expect(batch.body.total).toBe(1)
    expect(batch.body.items[0].batchNo).toBe('DP500-B')
    const q = await request(h.app).get('/api/inventory/lots?q=DP500').set(authHeaders(owner))
    expect(q.body.total).toBe(2)
    const byProductName = await request(h.app).get('/api/inventory/lots?q=para').set(authHeaders(owner))
    expect(byProductName.body.total).toBe(3)
    const noQuarantined = await request(h.app).get('/api/inventory/lots?state=quarantined').set(authHeaders(owner))
    expect(noQuarantined.body.total).toBe(0)
    const includeZero = await request(h.app).get('/api/inventory/lots?includeZero=true').set(authHeaders(owner))
    expect(includeZero.body.total).toBe(11)
    const expiring = await request(h.app).get('/api/inventory/lots?expiringBefore=2027-01-31').set(authHeaders(owner))
    expect(expiring.body.items.map((i: { batchNo: string }) => i.batchNo)).toEqual(['EXP-30'])
    const page = await request(h.app).get('/api/inventory/lots?limit=2&offset=1').set(authHeaders(owner))
    expect(page.body.items).toHaveLength(2)
    expect(page.body.total).toBe(11)
    expect((await request(h.app).get('/api/inventory/lots?state=bogus').set(authHeaders(owner))).status).toBe(400)
    expect((await request(h.app).get('/api/inventory/lots')).status).toBe(401)
    expect((await request(h.app).get('/api/inventory/lots').set(authHeaders(cashier))).status).toBe(200)

    // Summary derives from the same ledger; total units are conserved.
    const summary = await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))
    expect(summary.status).toBe(200)
    expect(summary.body.totals).toMatchObject({ saleableQtyBase: 699, qtyBase: 699, saleableValuePaise: 1992, valuePaise: 1992, lotCount: 11, productCount: 10 })
    expect(summary.body.byState.find((s: { state: string }) => s.state === 'saleable')).toMatchObject({ qtyBase: 699, valuePaise: 1992 })
    expect(summary.body.byState.find((s: { state: string }) => s.state === 'quarantined')).toMatchObject({ qtyBase: 0, valuePaise: 0 })
    expect(summary.body.expiring.within30DaysLots).toBe(1)
    expect(summary.body.expiring.within90DaysLots).toBe(1)
    // Reads never write movements.
    expect(movementCount(h)).toBe(before)
  })
})

describe('INV-02 quarantine and state-transition gates', () => {
  it('quarantines saleable stock, blocks it at the allocation gate without losing units, and allows owner/pharmacist release', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const lotA = lotIdByBatch(h, 'DP500-A')

    // Cashier/accountant cannot quarantine; stock clerk and pharmacist can.
    expect((await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(cashier)).send({ qtyBase: 1, reason: 'x' })).status).toBe(403)
    expect((await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(accountant)).send({ qtyBase: 1, reason: 'x' })).status).toBe(403)
    const q = await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(stock)).send({ qtyBase: 20, reason: 'Damaged strips found on shelf' })
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    expect(q.body.balances).toMatchObject({ saleable: 100, quarantined: 20, reserved: 0 })
    expect(q.body.lot.totalBase).toBe(120)
    expect(q.body.qtyBase).toBe(20)

    // Total units are conserved across states.
    expect(saleableBalance(h.db, lotA)).toBe(100)
    expect(stockStateBalance(h.db, lotA, 'quarantined')).toBe(20)
    const summary = await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))
    expect(summary.body.totals).toMatchObject({ saleableQtyBase: 679, qtyBase: 699 })
    expect(summary.body.byState.find((s: { state: string }) => s.state === 'quarantined').qtyBase).toBe(20)

    // Quarantined units are excluded from FEFO and explicit allocations.
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => [l.batch_no, l.saleable])).toEqual([
      ['DP500-A', 100],
      ['DP500-B', 100],
    ])
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 201, businessDate: '2026-12-22' })).toThrow(/Not enough eligible/)
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 200, businessDate: '2026-12-22' }).map((p) => [p.lot.batch_no, p.qtyBase])).toEqual([
      ['DP500-A', 100],
      ['DP500-B', 100],
    ])
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 100, businessDate: '2026-12-22', explicit: [{ lotId: lotA, qtyBase: 100 }] })).not.toThrow()
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 101, businessDate: '2026-12-22', explicit: [{ lotId: lotA, qtyBase: 101 }] })).toThrow(/Only 100 base units/)

    // Validation and over-quarantine are rejected without changing state.
    const over = await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(stock)).send({ qtyBase: 101, reason: 'Over' })
    expect(over.status).toBe(409)
    expect(over.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect((await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(stock)).send({ qtyBase: 0, reason: 'Zero' })).status).toBe(400)
    expect((await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine`).set(authHeaders(stock)).send({ qtyBase: 1, reason: '' })).status).toBe(400)
    expect(saleableBalance(h.db, lotA)).toBe(100)

    // Release: stock clerk/cashier forbidden; pharmacist allowed.
    expect((await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine/release`).set(authHeaders(stock)).send({ qtyBase: 20, reason: 'Should fail' })).status).toBe(403)
    expect((await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine/release`).set(authHeaders(cashier)).send({ qtyBase: 20, reason: 'Should fail' })).status).toBe(403)
    const release = await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine/release`).set(authHeaders(pharmacist)).send({ qtyBase: 20, reason: 'QA review cleared stock' })
    expect(release.status, JSON.stringify(release.body)).toBe(200)
    expect(release.body.balances).toMatchObject({ saleable: 120, quarantined: 0 })
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22')[0].saleable).toBe(120)
    // Releasing more than quarantined is rejected.
    const extraRelease = await request(h.app).post(`/api/inventory/lots/${lotA}/quarantine/release`).set(authHeaders(owner)).send({ qtyBase: 1, reason: 'Too many' })
    expect(extraRelease.status).toBe(409)
    expect(extraRelease.body.error.code).toBe('INSUFFICIENT_STOCK')

    // Audit trail exists for both transitions.
    const actions = (h.db.prepare("SELECT action FROM audit_events WHERE entity_id = ? ORDER BY rowid").all(lotA) as Array<{ action: string }>).map((a) => a.action)
    expect(actions.filter((a) => a === 'inventory.lot.quarantined')).toHaveLength(1)
    expect(actions.filter((a) => a === 'inventory.lot.quarantine_released')).toHaveLength(1)
  })

  it('blocks expired and zero-stock lots while allowing an eligible lot of the same SKU', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const exp30 = productIdBySku(h, 'DEMO-EXPIRING-30')
    const lotExp30 = lotIdByBatch(h, 'EXP-30')
    // Still sellable on the current business date.
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: exp30, qtyBase: 25, businessDate: '2026-12-22' })[0].lot.batch_no).toBe('EXP-30')

    // Advance the store business date past expiry: the ledger balance remains, the gate blocks sale.
    const advanced = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate: '2027-01-22' })
    expect(advanced.status, JSON.stringify(advanced.body)).toBe(200)
    expect(businessDate(h)).toBe('2027-01-22')
    expect(saleableBalance(h.db, lotExp30)).toBe(25)
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: exp30, qtyBase: 1, businessDate: '2027-01-22' })).toThrow(/Not enough eligible/)
    const availability = await request(h.app).get(`/api/products/${exp30}/availability`).set(authHeaders(owner))
    expect(availability.body.totalEligibleBase).toBe(0)
    expect(availability.body.lots).toEqual([])
    const lots = await request(h.app).get(`/api/inventory/lots?productId=${exp30}`).set(authHeaders(owner))
    expect(lots.body.items[0].balances.saleable).toBe(25)
    // Reset for the rest of the scenario.
    await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate: '2026-12-22' })
    expect(businessDate(h)).toBe('2026-12-22')

    // Zero-stock lot is not eligible; another lot of the same SKU still sells.
    const para650 = productIdBySku(h, 'DEMO-PARA-650')
    const zeroLot = addLot(h, { productId: para650, batchNo: 'ZERO-LOT', expiryDate: '2027-04-30', qtyBase: 5, rack: 'A-03', withMovement: false })
    expect(saleableBalance(h.db, zeroLot)).toBe(0)
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para650, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: zeroLot, qtyBase: 1 }] })).toThrow(/not eligible/)
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para650, qtyBase: 81, businessDate: '2026-12-22' })).toThrow(/Not enough eligible/)
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: para650, qtyBase: 80, businessDate: '2026-12-22' })[0].lot.batch_no).toBe('DP650-A')
  })
})

describe('INV-04 rack and shelf location management', () => {
  it('lists racks, supports location search and reassigns a lot rack without any stock movement', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const lotA = lotIdByBatch(h, 'DP500-A')
    const lotB = lotIdByBatch(h, 'DP500-B')

    const racks = await request(h.app).get('/api/racks').set(authHeaders(owner))
    expect(racks.status).toBe(200)
    expect(racks.body.total).toBe(11)
    expect(racks.body.unassignedLots).toBe(0)
    expect(racks.body.items.find((r: { rack: string }) => r.rack === 'A-01')).toMatchObject({ lotCount: 1, saleableBase: 120, productCount: 1 })
    expect(racks.body.items.find((r: { rack: string }) => r.rack === 'A-02')).toMatchObject({ lotCount: 1, saleableBase: 100 })
    const rackFilter = await request(h.app).get('/api/racks?q=a-0').set(authHeaders(owner))
    expect(rackFilter.body.items.map((r: { rack: string }) => r.rack)).toEqual(['A-01', 'A-02', 'A-03'])
    expect(rackFilter.body.items[0].sampleProducts).toContain('Demo Para 500')
    // Rack lookup is available to every inventory-reading role.
    expect((await request(h.app).get('/api/racks').set(authHeaders(cashier))).status).toBe(200)

    // Search by location before reassignment.
    expect((await request(h.app).get('/api/products?rack=A-01').set(authHeaders(owner))).body.items.map((i: { skuCode: string }) => i.skuCode)).toEqual(['DEMO-PARA-500'])
    expect((await request(h.app).get('/api/inventory/lots?rack=A-01').set(authHeaders(owner))).body.items.map((i: { batchNo: string }) => i.batchNo)).toEqual(['DP500-A'])

    // Historic sale snapshot for the lot + movement count before the rack edit.
    const saleId = insertSaleWithLot(h, { productId: para500, lotId: lotA, batchNo: 'DP500-A', expiryDate: '2027-02-28', qtyBase: 5, customerName: 'Historic Rack Customer', customerPhone: '9000000401' })
    const snapshotBefore = h.db.prepare('SELECT batch_snapshot, expiry_snapshot, mrp_snapshot_paise, qty_base FROM sale_line_lots WHERE sale_id = ?').get(saleId)
    const beforeMovements = movementCount(h)
    const beforeLotMovements = movementCount(h, lotA)
    const beforeBalances = (await request(h.app).get(`/api/inventory/lots?productId=${para500}`).set(authHeaders(owner))).body.items.find((i: { id: string }) => i.id === lotA).balances

    // Unauthorized roles cannot change racks.
    expect((await request(h.app).patch(`/api/inventory/lots/${lotA}/rack`).set(authHeaders(cashier)).send({ rack: 'A-99' })).status).toBe(403)
    expect((await request(h.app).patch(`/api/inventory/lots/${lotA}/rack`).set(authHeaders(accountant)).send({ rack: 'A-99' })).status).toBe(403)

    // Stock clerk (inventory.rack.update) reassigns the lot rack.
    const moved = await request(h.app).patch(`/api/inventory/lots/${lotA}/rack`).set(authHeaders(stock)).send({ rack: 'A-09', reason: 'Moved to fast-mover shelf' })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    expect(moved.body).toMatchObject({ stockMovementCreated: false, previousRack: 'A-01', effectiveRack: 'A-09' })
    expect(moved.body.lot.rack).toBe('A-09')
    expect(moved.body.lot.rackDisplay).toBe('A-09')
    expect(moved.body.lot.balances).toEqual(beforeBalances)
    expect(moved.body.movementCount).toBe(beforeLotMovements)
    expect(movementCount(h)).toBe(beforeMovements)
    expect(movementCount(h, lotA)).toBe(beforeLotMovements)

    // Earlier docs and lot quantities are untouched; only the location changed.
    expect(h.db.prepare('SELECT batch_snapshot, expiry_snapshot, mrp_snapshot_paise, qty_base FROM sale_line_lots WHERE sale_id = ?').get(saleId)).toEqual(snapshotBefore)
    expect(h.db.prepare('SELECT rack FROM lots WHERE id = ?').get(lotA)).toEqual({ rack: 'A-09' })
    expect(h.db.prepare('SELECT default_rack FROM products WHERE id = ?').get(para500)).toEqual({ default_rack: 'A-01' })

    // Location search reflects the move; old default rack no longer lists the product while no lot is there.
    const afterRack = await request(h.app).get('/api/products?rack=A-09').set(authHeaders(owner))
    expect(afterRack.body.items.map((i: { skuCode: string }) => i.skuCode)).toEqual(['DEMO-PARA-500'])
    expect(afterRack.body.items[0].racks).toEqual(['A-02', 'A-09'])
    const oldRack = await request(h.app).get('/api/products?rack=A-01').set(authHeaders(owner))
    expect(oldRack.body.total).toBe(0)
    expect((await request(h.app).get('/api/inventory/lots?rack=A-09').set(authHeaders(owner))).body.items.map((i: { batchNo: string }) => i.batchNo)).toEqual(['DP500-A'])
    expect((await request(h.app).get('/api/inventory/lots?rack=A-02').set(authHeaders(owner))).body.items.map((i: { batchNo: string }) => i.batchNo)).toEqual(['DP500-B'])
    const racksAfter = await request(h.app).get('/api/racks').set(authHeaders(owner))
    expect(racksAfter.body.items.find((r: { rack: string }) => r.rack === 'A-09')).toMatchObject({ lotCount: 1, saleableBase: 115 })
    expect(racksAfter.body.items.find((r: { rack: string }) => r.rack === 'A-01')).toBeUndefined()

    // Missing-location indication: a product/lot without a rack is grouped as Unassigned and searchable.
    const looseProduct = await createProductViaApi(h, owner, { skuCode: 'UNASSIGNED-1', name: 'Unassigned Rack Demo', defaultRack: null })
    addLot(h, { productId: looseProduct.id, batchNo: 'UNASSIGNED-BATCH', expiryDate: '2027-11-30', qtyBase: 15, rack: null })
    const racksWithUnassigned = await request(h.app).get('/api/racks').set(authHeaders(owner))
    expect(racksWithUnassigned.body.unassignedLots).toBe(1)
    expect(racksWithUnassigned.body.items.find((r: { unassigned: boolean }) => r.unassigned)).toMatchObject({ rack: 'Unassigned', lotCount: 1, saleableBase: 15 })
    expect((await request(h.app).get('/api/inventory/lots?rack=Unassigned').set(authHeaders(owner))).body.items.map((i: { batchNo: string }) => i.batchNo)).toEqual(['UNASSIGNED-BATCH'])
    expect((await request(h.app).get('/api/products?rack=Unassigned').set(authHeaders(owner))).body.items.map((i: { skuCode: string }) => i.skuCode)).toEqual(['UNASSIGNED-1'])

    // Validation and audit.
    expect((await request(h.app).patch(`/api/inventory/lots/${lotA}/rack`).set(authHeaders(stock)).send({ rack: 'R'.repeat(41) })).status).toBe(400)
    expect((await request(h.app).patch(`/api/inventory/lots/${lotA}/rack`).set(authHeaders(stock)).send({})).status).toBe(400)
    expect((await request(h.app).patch('/api/inventory/lots/missing-lot/rack').set(authHeaders(stock)).send({ rack: 'A-01' })).status).toBe(404)
    const audit = h.db.prepare("SELECT before_json, after_json, reason FROM audit_events WHERE action = 'inventory.lot.rack_updated' AND entity_id = ?").get(lotA) as { before_json: string; after_json: string; reason: string }
    expect(JSON.parse(audit.before_json)).toMatchObject({ effectiveRack: 'A-01' })
    expect(JSON.parse(audit.after_json)).toMatchObject({ effectiveRack: 'A-09', lotRack: 'A-09' })
    expect(audit.reason).toBe('Moved to fast-mover shelf')
  })
})

describe('INV-02 reservations and reserved-by-other availability gates', () => {
  it('reserves saleable stock, excludes it from FEFO/explicit sale plans, and releases it back atomically', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const lotA = lotIdByBatch(h, 'DP500-A')
    const lotB = lotIdByBatch(h, 'DP500-B')

    // Only roles with inventory.adjust can reserve; cashier/stock clerk cannot.
    expect((await request(h.app).post('/api/reservations').set(authHeaders(cashier)).send({ lotId: lotA, qtyBase: 1, sourceType: 'customer_request' })).status).toBe(403)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(stock)).send({ lotId: lotA, qtyBase: 1, sourceType: 'customer_request' })).status).toBe(403)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotA, qtyBase: 121, sourceType: 'customer_request' })).status).toBe(409)

    const created = await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({
      lotId: lotA,
      productId: para500,
      qtyBase: 50,
      sourceType: 'customer_request',
      sourceId: 'CR-0001',
      expiresAt: '2026-12-24T18:30:00.000Z',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const reservation = created.body.reservation
    expect(reservation).toMatchObject({ lotId: lotA, productId: para500, qtyBase: 50, status: 'active', sourceType: 'customer_request', sourceId: 'CR-0001' })
    expect(created.body.balances).toMatchObject({ saleable: 70, reserved: 50 })
    expect(stockStateBalance(h.db, lotA, 'reserved')).toBe(50)
    expect(saleableBalance(h.db, lotA)).toBe(70)
    // Total units conserved.
    expect(stockStateBalance(h.db, lotA, 'saleable') + stockStateBalance(h.db, lotA, 'reserved')).toBe(120)

    // Listing/filters and detail.
    const active = await request(h.app).get('/api/reservations?status=active&lotId=' + lotA).set(authHeaders(owner))
    expect(active.status).toBe(200)
    expect(active.body.total).toBe(1)
    expect(active.body.items[0].lot).toMatchObject({ batchNo: 'DP500-A', rackDisplay: 'A-01' })
    expect(active.body.items[0].product).toMatchObject({ skuCode: 'DEMO-PARA-500' })
    const detail = await request(h.app).get(`/api/reservations/${reservation.id}`).set(authHeaders(cashier))
    expect(detail.status).toBe(200)
    expect(detail.body.reservation.status).toBe('active')
    // Reserved quantity visible on lot views and summary.
    const reservedLots = await request(h.app).get('/api/inventory/lots?state=reserved').set(authHeaders(owner))
    expect(reservedLots.body.items.map((i: { id: string }) => i.id)).toEqual([lotA])
    expect(reservedLots.body.items[0].balances).toMatchObject({ saleable: 70, reserved: 50 })
    const summary = await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))
    expect(summary.body.totals).toMatchObject({ saleableQtyBase: 649, qtyBase: 699 })
    expect(summary.body.byState.find((s: { state: string }) => s.state === 'reserved').qtyBase).toBe(50)

    // Reserved-by-other gate: FEFO sees only 170 saleable base units across the two lots.
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => [l.batch_no, l.saleable])).toEqual([
      ['DP500-A', 70],
      ['DP500-B', 100],
    ])
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 171, businessDate: '2026-12-22' })).toThrow(/Not enough eligible/)
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 170, businessDate: '2026-12-22' }).map((p) => [p.lot.batch_no, p.qtyBase])).toEqual([
      ['DP500-A', 70],
      ['DP500-B', 100],
    ])
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 71, businessDate: '2026-12-22', explicit: [{ lotId: lotA, qtyBase: 71 }] })).toThrow(/Only 70 base units/)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotA, qtyBase: 71, sourceType: 'customer_request', sourceId: 'CR-0002' })).status).toBe(409)
    // Rollback: failed reservation did not insert a row or move stock.
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM reservations WHERE source_id = 'CR-0002'").get() as { c: number }).c).toBe(0)
    expect(saleableBalance(h.db, lotA)).toBe(70)

    // Reserve the entire second lot, then confirm explicit/FEFO gates on it.
    const fullB = await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotB, qtyBase: 100, sourceType: 'customer_request', sourceId: 'CR-0003' })
    expect(fullB.status).toBe(200)
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => [l.batch_no, l.saleable])).toEqual([['DP500-A', 70]])
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: lotB, qtyBase: 1 }] })).toThrow(/not eligible/)
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 71, businessDate: '2026-12-22' })).toThrow(/Not enough eligible/)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotB, qtyBase: 1, sourceType: 'customer_request' })).status).toBe(409)

    // Release validation and authorization.
    expect((await request(h.app).post(`/api/reservations/${reservation.id}/release`).set(authHeaders(cashier)).send({})).status).toBe(403)
    expect((await request(h.app).post(`/api/reservations/${reservation.id}/release`).set(authHeaders(stock)).send({})).status).toBe(403)
    const released = await request(h.app).post(`/api/reservations/${reservation.id}/release`).set(authHeaders(pharmacist)).send({ reason: 'Customer cancelled request' })
    expect(released.status, JSON.stringify(released.body)).toBe(200)
    expect(released.body.reservation.status).toBe('released')
    expect(released.body.reservation.releasedAt).toBeTruthy()
    expect(released.body.balances).toMatchObject({ saleable: 120, reserved: 0 })
    expect(saleableBalance(h.db, lotA)).toBe(120)
    expect(stockStateBalance(h.db, lotA, 'reserved')).toBe(0)
    // Double release rejected.
    const again = await request(h.app).post(`/api/reservations/${reservation.id}/release`).set(authHeaders(owner)).send({})
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('RESERVATION_NOT_ACTIVE')
    // Released stock is sellable again (only lot B remains reserved).
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => [l.batch_no, l.saleable])).toEqual([['DP500-A', 120]])
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 120, businessDate: '2026-12-22', explicit: [{ lotId: lotA, qtyBase: 120 }] })[0].qtyBase).toBe(120)
    const releasedList = await request(h.app).get('/api/reservations?status=released').set(authHeaders(owner))
    expect(releasedList.body.items.map((r: { id: string }) => r.id)).toEqual([reservation.id])

    // Input validation.
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotA, qtyBase: 1 })).status).toBe(400)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotA, qtyBase: 0, sourceType: 'customer_request' })).status).toBe(400)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotA, productId: productIdBySku(h, 'DEMO-PARA-650'), qtyBase: 1, sourceType: 'customer_request' })).status).toBe(409)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: lotA, qtyBase: 1, sourceType: 'customer_request', expiresAt: 'not-a-date' })).status).toBe(400)
    expect((await request(h.app).post('/api/reservations').set(authHeaders(owner)).send({ lotId: 'missing-lot', qtyBase: 1, sourceType: 'customer_request' })).status).toBe(404)

    // Audit trail for create/release.
    const audit = h.db.prepare("SELECT action, entity_id FROM audit_events WHERE entity_type = 'reservation' ORDER BY rowid").all() as Array<{ action: string; entity_id: string }>
    expect(audit.filter((a) => a.action === 'inventory.reservation.created').map((a) => a.entity_id)).toEqual(expect.arrayContaining([reservation.id, fullB.body.reservation.id]))
    expect(audit.some((a) => a.action === 'inventory.reservation.released' && a.entity_id === reservation.id)).toBe(true)
  })
})

describe('INV-06 batch recall and trace-back report', () => {
  it('recalls a batch shared across two receipts, blocks future allocations, traces purchases/sales and excludes other batches', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const supplierId = (h.db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-01'").get() as { id: string }).id

    // Two separate receipts carrying the same manufacturer batch RB-2026, plus an unaffected batch.
    const p1 = insertPurchaseWithLine(h, { supplierId, invoiceNo: 'PINV-001', invoiceDate: '2026-11-10', productId: para500, batchNo: 'RB-2026', expiryDate: '2027-07-31', qtyUnits: 10, acceptedBase: 100 })
    const p2 = insertPurchaseWithLine(h, { supplierId, invoiceNo: 'PINV-002', invoiceDate: '2026-11-25', productId: para500, batchNo: 'RB-2026', expiryDate: '2027-09-30', qtyUnits: 6, acceptedBase: 60 })
    const lot1 = addLot(h, { productId: para500, batchNo: 'RB-2026', expiryDate: '2027-07-31', qtyBase: 100, rack: 'R-01', supplierId, purchaseId: p1.purchaseId, purchaseLineId: p1.lineId, mrpPaise: 3000, costMicros: 1_800_000 })
    const lot2 = addLot(h, { productId: para500, batchNo: 'RB-2026', expiryDate: '2027-09-30', qtyBase: 60, rack: 'R-02', supplierId, purchaseId: p2.purchaseId, purchaseLineId: p2.lineId, mrpPaise: 3100, costMicros: 1_850_000 })
    const lotOther = addLot(h, { productId: para500, batchNo: 'RB-OTHER', expiryDate: '2027-08-31', qtyBase: 40, rack: 'R-03', supplierId, mrpPaise: 3000, costMicros: 1_800_000 })

    // Historic sales from both affected receipts and one from the unaffected batch.
    const sale1 = insertSaleWithLot(h, { productId: para500, lotId: lot1, batchNo: 'RB-2026', expiryDate: '2027-07-31', qtyBase: 10, customerName: 'Synthetic Patient A', customerPhone: '9000000301' })
    const sale2 = insertSaleWithLot(h, { productId: para500, lotId: lot2, batchNo: 'RB-2026', expiryDate: '2027-09-30', qtyBase: 5, customerName: 'Synthetic Patient B', customerPhone: '9000000302' })
    const saleOther = insertSaleWithLot(h, { productId: para500, lotId: lotOther, batchNo: 'RB-OTHER', expiryDate: '2027-08-31', qtyBase: 7, customerName: 'Unaffected Customer', customerPhone: '9000000303' })
    expect(saleableBalance(h.db, lot1)).toBe(90)
    expect(saleableBalance(h.db, lot2)).toBe(55)

    // Only owner/pharmacist hold inventory.recall.manage.
    expect((await request(h.app).post('/api/inventory/recalls').set(authHeaders(stock)).send({ productId: para500, batchNo: 'RB-2026', reason: 'Should fail' })).status).toBe(403)
    expect((await request(h.app).post('/api/inventory/recalls').set(authHeaders(cashier)).send({ productId: para500, batchNo: 'RB-2026', reason: 'Should fail' })).status).toBe(403)
    expect((await request(h.app).post('/api/inventory/recalls').set(authHeaders(accountant)).send({ productId: para500, batchNo: 'RB-2026', reason: 'Should fail' })).status).toBe(403)

    const created = await request(h.app).post('/api/inventory/recalls').set(authHeaders(owner)).send({
      productId: para500,
      batchNo: 'RB-2026',
      reason: 'Manufacturer safety recall (synthetic fixture)',
      source: 'Synthetic recall notice 2026-12',
      notes: 'Trace report requested',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const recall = created.body.recall
    expect(recall).toMatchObject({ productId: para500, batchNo: 'RB-2026', status: 'active', reason: 'Manufacturer safety recall (synthetic fixture)', source: 'Synthetic recall notice 2026-12' })
    expect(created.body.movedLots.map((m: { lotId: string; qtyBase: number }) => [m.lotId, m.qtyBase]).sort()).toEqual([[lot1, 90], [lot2, 55]].sort())
    expect(created.body.totalMovedBase).toBe(145)
    expect(created.body.remainingSaleableForBatch).toBe(0)

    // Affected lots moved to recalled; unaffected batch and receipt history stay intact.
    const lot1States = (h.db.prepare('SELECT state, SUM(qty_delta) AS qty FROM stock_movements WHERE lot_id = ? GROUP BY state').all(lot1) as Array<{ state: string; qty: number }>).sort((a, b) => a.state.localeCompare(b.state))
    expect(lot1States).toEqual([
      { state: 'recalled', qty: 90 },
      { state: 'saleable', qty: 0 },
    ])
    expect(saleableBalance(h.db, lot1)).toBe(0)
    expect(stockStateBalance(h.db, lot1, 'recalled')).toBe(90)
    expect(stockStateBalance(h.db, lot2, 'recalled')).toBe(55)
    expect(saleableBalance(h.db, lotOther)).toBe(33)

    // Future sales: recalled lots excluded, unaffected batch still eligible.
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => l.id)).not.toContain(lot1)
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => l.id)).not.toContain(lot2)
    expect(listEligibleLots(h.db, storeId(h), para500, '2026-12-22').map((l) => l.id)).toContain(lotOther)
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: lot1, qtyBase: 1 }] })).toThrow(/recalled/)
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: lot2, qtyBase: 1 }] })).toThrow(/recalled/)
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 1, businessDate: '2026-12-22', explicit: [{ lotId: lotOther, qtyBase: 1 }] })[0].lot.batch_no).toBe('RB-OTHER')
    // Eligible total: seeded DP500-A 120 + DP500-B 100 + RB-OTHER 33 = 253.
    expect(() => planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 254, businessDate: '2026-12-22' })).toThrow(/Not enough eligible/)
    expect(planSaleAllocations(h.db, { storeId: storeId(h), productId: para500, qtyBase: 253, businessDate: '2026-12-22' }).reduce((a, p) => a + p.qtyBase, 0)).toBe(253)
    const availability = await request(h.app).get(`/api/products/${para500}/availability`).set(authHeaders(owner))
    expect(availability.body.totalEligibleBase).toBe(253)
    expect(availability.body.lots.map((l: { batchNo: string }) => l.batchNo)).not.toContain('RB-2026')

    // Duplicate active recall is blocked (case-insensitive batch match).
    const dup = await request(h.app).post('/api/inventory/recalls').set(authHeaders(owner)).send({ productId: para500, batchNo: 'rb-2026', reason: 'Duplicate' })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('RECALL_EXISTS')
    expect(dup.body.error.details.recallId).toBe(recall.id)
    // Second recall did not move anything further.
    expect(stockStateBalance(h.db, lot1, 'recalled')).toBe(90)

    // Trace report: affected lots only, source purchases, related sales with minimised customer data.
    const trace = await request(h.app).get(`/api/inventory/recalls/${recall.id}/trace`).set(authHeaders(owner))
    expect(trace.status, JSON.stringify(trace.body)).toBe(200)
    expect(trace.body.recall.id).toBe(recall.id)
    expect(trace.body.product.skuCode).toBe('DEMO-PARA-500')
    expect(trace.body.lots).toHaveLength(2)
    expect(trace.body.lots.map((l: { id: string }) => l.id).sort()).toEqual([lot1, lot2].sort())
    expect(trace.body.lots.every((l: { batchNo: string }) => l.batchNo === 'RB-2026')).toBe(true)
    const t1 = trace.body.lots.find((l: { id: string }) => l.id === lot1)
    expect(t1).toMatchObject({ receivedBaseQty: 100, recalledQty: 90, soldQtyBase: 10, totalBase: 90, remainingQty: 90, saleableQty: 0, rack: 'R-01' })
    expect(t1.balances).toMatchObject({ recalled: 90, saleable: 0 })
    expect(trace.body.lots.map((l: { id: string }) => l.id)).not.toContain(lotOther)

    expect(trace.body.sourcePurchases).toHaveLength(2)
    expect(trace.body.sourcePurchases.map((p: { invoiceNo: string }) => p.invoiceNo).sort()).toEqual(['PINV-001', 'PINV-002'])
    const sp1 = trace.body.sourcePurchases.find((p: { invoiceNo: string }) => p.invoiceNo === 'PINV-001')
    expect(sp1).toMatchObject({ supplierId, supplierCode: 'SUP-01', status: 'posted', linkedLotIds: [lot1] })
    expect(sp1.lines).toHaveLength(1)
    expect(sp1.lines[0]).toMatchObject({ lotId: lot1, batchNo: 'RB-2026', qtyUnits: 10, acceptedBase: 100 })

    expect(trace.body.relatedSales).toHaveLength(2)
    expect(trace.body.relatedSales.map((s: { saleId: string }) => s.saleId).sort()).toEqual([sale1, sale2].sort())
    expect(trace.body.relatedSales.map((s: { saleId: string }) => s.saleId)).not.toContain(saleOther)
    const ts1 = trace.body.relatedSales.find((s: { saleId: string }) => s.saleId === sale1)
    expect(ts1).toMatchObject({ invoiceNo: trace.body.relatedSales.find((s: { saleId: string }) => s.saleId === sale1).invoiceNo, qtyBase: 10, lotId: lot1, batchNo: 'RB-2026', status: 'posted', customerDataMinimized: true })
    expect(ts1.customer).toEqual({ id: null, name: 'Synthetic Patient A', phone: '9000000301' })
    expect(Object.keys(ts1.customer).sort()).toEqual(['id', 'name', 'phone'])
    expect(JSON.stringify(trace.body)).not.toContain('Unaffected Customer')
    expect(JSON.stringify(trace.body)).not.toContain('RB-OTHER')

    expect(trace.body.summary).toMatchObject({
      lotCount: 2,
      sourcePurchaseCount: 2,
      relatedSaleCount: 2,
      totalReceivedBase: 160,
      totalSoldBase: 15,
      totalRecalledBase: 145,
      totalRemainingBase: 145,
    })
    expect(trace.body.summary.affectedLotIds.sort()).toEqual([lot1, lot2].sort())

    // Recall list and trace authorization.
    const list = await request(h.app).get(`/api/inventory/recalls?productId=${para500}`).set(authHeaders(stock))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(1)
    expect(list.body.items[0].id).toBe(recall.id)
    expect(list.body.items[0].product.skuCode).toBe('DEMO-PARA-500')
    expect((await request(h.app).get(`/api/inventory/recalls/${recall.id}/trace`).set(authHeaders(cashier))).status).toBe(200)
    expect((await request(h.app).get('/api/inventory/recalls/missing-id/trace').set(authHeaders(owner))).status).toBe(404)

    // A pharmacist can recall a different batch; unaffected-batch stock then moves to recalled.
    const pharmacistRecall = await request(h.app).post('/api/inventory/recalls').set(authHeaders(pharmacist)).send({ productId: para500, batchNo: 'RB-OTHER', reason: 'Second synthetic recall', source: 'synthetic' })
    expect(pharmacistRecall.status, JSON.stringify(pharmacistRecall.body)).toBe(200)
    expect(pharmacistRecall.body.movedLots.map((m: { lotId: string }) => m.lotId)).toEqual([lotOther])
    expect(saleableBalance(h.db, lotOther)).toBe(0)

    // Audit entries.
    const audit = h.db.prepare("SELECT action, entity_id FROM audit_events WHERE action = 'inventory.recall.created' ORDER BY rowid").all() as Array<{ action: string; entity_id: string }>
    expect(audit.map((a) => a.entity_id)).toEqual([recall.id, pharmacistRecall.body.recall.id])
  })
})

describe('INV-05 physical cycle counts and approved adjustments', () => {
  it('creates a product-scoped count snapshot, records an observed shortage, approves it with reason + valuation and rejects duplicate approval', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const para650 = productIdBySku(h, 'DEMO-PARA-650')
    const lot = lotIdByBatch(h, 'DP650-A')

    // Cashier/accountant cannot create counts; stock clerk can.
    expect((await request(h.app).post('/api/stock-counts').set(authHeaders(cashier)).send({ scopeType: 'product', productId: para650 })).status).toBe(403)
    expect((await request(h.app).post('/api/stock-counts').set(authHeaders(accountant)).send({ scopeType: 'product', productId: para650 })).status).toBe(403)
    const created = await request(h.app).post('/api/stock-counts').set(authHeaders(stock)).send({ scopeType: 'product', productId: para650, note: 'Monthly cycle count' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const countId = created.body.id
    expect(created.body).toMatchObject({ status: 'draft', scopeType: 'product', productId: para650, note: 'Monthly cycle count', lineCount: 1, varianceLineCount: 0 })
    expect(created.body.lines[0]).toMatchObject({ lotId: lot, expectedBase: 80, observedBase: 80, varianceBase: 0 })
    expect(created.body.lines[0].lot).toMatchObject({ batchNo: 'DP650-A', rackDisplay: 'A-03' })
    expect(created.body.lines[0].valuation).toEqual({ beforePaise: 168, afterPaise: 168, deltaPaise: 0 })
    expect(created.body.valuation).toEqual({ beforePaise: 168, afterPaise: 168, deltaPaise: 0 })

    // Observe 77 instead of 80 (variance -3 = -₹63 valuation at ₹21/unit cost).
    const patched = await request(h.app).patch(`/api/stock-counts/${countId}/lines`).set(authHeaders(stock)).send({ lines: [{ lotId: lot, observedBase: 77, note: 'Three strips damaged' }] })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    expect(patched.body.lines[0]).toMatchObject({ expectedBase: 80, observedBase: 77, varianceBase: -3, note: 'Three strips damaged' })
    expect(patched.body.totalVarianceBase).toBe(-3)
    expect(patched.body.valuation).toEqual({ beforePaise: 168, afterPaise: 162, deltaPaise: -6 })
    expect(patched.body.varianceLineCount).toBe(1)
    expect((await request(h.app).patch(`/api/stock-counts/${countId}/lines`).set(authHeaders(cashier)).send({ lines: [{ lotId: lot, observedBase: 1 }] })).status).toBe(403)
    expect((await request(h.app).patch(`/api/stock-counts/${countId}/lines`).set(authHeaders(stock)).send({ lines: [{ lotId: lot, observedBase: -1 }] })).status).toBe(400)
    expect((await request(h.app).patch(`/api/stock-counts/${countId}/lines`).set(authHeaders(stock)).send({ lines: [{ lineId: 'missing', observedBase: 1 }] })).status).toBe(404)

    // Must be submitted before approval; approval requires inventory.count.approve and a variance reason.
    const earlyApprove = await request(h.app).post(`/api/stock-counts/${countId}/approve`).set(authHeaders(owner)).send({ reason: 'Too early' })
    expect(earlyApprove.status).toBe(409)
    expect(earlyApprove.body.error.code).toBe('COUNT_NOT_SUBMITTED')
    expect((await request(h.app).post(`/api/stock-counts/${countId}/submit`).set(authHeaders(cashier)).send({})).status).toBe(403)
    const submitted = await request(h.app).post(`/api/stock-counts/${countId}/submit`).set(authHeaders(stock)).send({})
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200)
    expect(submitted.body.status).toBe('submitted')
    expect(submitted.body.submittedBy).toBeTruthy()
    expect((await request(h.app).patch(`/api/stock-counts/${countId}/lines`).set(authHeaders(stock)).send({ lines: [{ lotId: lot, observedBase: 80 }] })).status).toBe(409)
    for (const actor of [stock, cashier, accountant]) {
      expect((await request(h.app).post(`/api/stock-counts/${countId}/approve`).set(authHeaders(actor)).send({ reason: 'No permission' })).status).toBe(403)
    }
    const noReason = await request(h.app).post(`/api/stock-counts/${countId}/approve`).set(authHeaders(owner)).send({})
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('COUNT_REASON_REQUIRED')
    expect(saleableBalance(h.db, lot)).toBe(80)

    // Approve: posts one -3 adjustment movement, preserves before/after and valuation effect.
    const approved = await request(h.app).post(`/api/stock-counts/${countId}/approve`).set(authHeaders(pharmacist)).send({ reason: 'Physical count shortage — three damaged strips' })
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.status).toBe('approved')
    expect(approved.body.reason).toBe('Physical count shortage — three damaged strips')
    expect(approved.body.approvedAt).toBeTruthy()
    expect(approved.body.adjustments).toHaveLength(1)
    expect(approved.body.adjustments[0]).toMatchObject({
      lotId: lot,
      batchNo: 'DP650-A',
      beforeQty: 80,
      afterQty: 77,
      varianceBase: -3,
      reason: 'Physical count shortage — three damaged strips',
      valuationBeforePaise: 168,
      valuationAfterPaise: 162,
      valuationDeltaPaise: -6,
    })
    expect(approved.body.approval.valuationEffectPaise).toBe(-6)
    expect(approved.body.adjustmentGroupId).toBeTruthy()
    expect(saleableBalance(h.db, lot)).toBe(77)
    const adjustments = h.db.prepare("SELECT type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date FROM stock_movements WHERE lot_id = ? AND type = 'count_adjustment'").all(lot) as Array<Record<string, unknown>>
    expect(adjustments).toHaveLength(1)
    expect(adjustments[0]).toMatchObject({ type: 'count_adjustment', state: 'saleable', qty_delta: -3, source_type: 'stock_count', source_id: countId, reason: 'Physical count shortage — three damaged strips', business_date: '2026-12-22' })
    // Prior count snapshot and before/after are retained on the approved count.
    const detail = await request(h.app).get(`/api/stock-counts/${countId}`).set(authHeaders(owner))
    expect(detail.body).toMatchObject({ status: 'approved', reason: 'Physical count shortage — three damaged strips', totalVarianceBase: -3 })
    expect(detail.body.lines[0]).toMatchObject({ expectedBase: 80, observedBase: 77, varianceBase: -3 })
    expect(detail.body.valuation.deltaPaise).toBe(-6)

    // Duplicate approval rejected and no second movement posted.
    const dup = await request(h.app).post(`/api/stock-counts/${countId}/approve`).set(authHeaders(owner)).send({ reason: 'Duplicate approval attempt' })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('COUNT_ALREADY_APPROVED')
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM stock_movements WHERE lot_id = ? AND type = 'count_adjustment'").get(lot) as { c: number }).c).toBe(1)

    // Audit preserves before/after, reason and valuation effect.
    const auditRow = h.db.prepare("SELECT before_json, after_json, reason FROM audit_events WHERE action = 'inventory.count.approved' AND entity_id = ?").get(countId) as { before_json: string; after_json: string; reason: string }
    const beforeAudit = JSON.parse(auditRow.before_json)
    const afterAudit = JSON.parse(auditRow.after_json)
    expect(beforeAudit.lines[0]).toMatchObject({ expectedBase: 80, observedBase: 77, varianceBase: -3 })
    expect(afterAudit).toMatchObject({ status: 'approved', valuationEffectPaise: -6, previousCountRetained: true })
    expect(afterAudit.adjustments[0]).toMatchObject({ beforeQty: 80, afterQty: 77, varianceBase: -3, valuationDeltaPaise: -6 })
    expect(auditRow.reason).toBe('Physical count shortage — three damaged strips')

    // Summary reflects the adjustment.
    const summary = await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))
    expect(summary.body.totals).toMatchObject({ saleableQtyBase: 696, qtyBase: 696, saleableValuePaise: 1986, valuePaise: 1986 })
    // List filter.
    const approvedList = await request(h.app).get(`/api/stock-counts?status=approved&productId=${para650}`).set(authHeaders(owner))
    expect(approvedList.body.total).toBe(1)
    expect(approvedList.body.items[0].id).toBe(countId)
  })

  it('rejects stale counts when stock moved after the snapshot, supports rack/lot/positive counts and empty-scope validation', async () => {
    const h = await freshHarness()
    const owner = await login(h.app, ...DEMO.owner)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const para500 = productIdBySku(h, 'DEMO-PARA-500')
    const lotA = lotIdByBatch(h, 'DP500-A')
    const lotB = lotIdByBatch(h, 'DP500-B')
    const syrup = productIdBySku(h, 'DEMO-SYRUP-100')
    const syrupLot = lotIdByBatch(h, 'SY-A')

    // --- Stale count scenario ---
    const first = await request(h.app).post('/api/stock-counts').set(authHeaders(owner)).send({ scopeType: 'product', productId: para500 })
    expect(first.status).toBe(200)
    expect(first.body.lines.map((l: { lotId: string; expectedBase: number }) => [l.lotId, l.expectedBase])).toEqual([[lotA, 120], [lotB, 100]])
    const firstId = first.body.id
    await request(h.app).patch(`/api/stock-counts/${firstId}/lines`).set(authHeaders(owner)).send({ lines: [{ lotId: lotA, observedBase: 118 }, { lotId: lotB, observedBase: 100 }] })
    await request(h.app).post(`/api/stock-counts/${firstId}/submit`).set(authHeaders(owner)).send({})
    // Stock moves during the count: quarantine 10 from DP500-B.
    const quarantine = await request(h.app).post(`/api/inventory/lots/${lotB}/quarantine`).set(authHeaders(stock)).send({ qtyBase: 10, reason: 'Stock moved during count' })
    expect(quarantine.status).toBe(200)
    const movementsBeforeStale = movementCount(h)
    const stale = await request(h.app).post(`/api/stock-counts/${firstId}/approve`).set(authHeaders(owner)).send({ reason: 'Should be stale' })
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('COUNT_STALE')
    expect(stale.body.error.details.staleLines).toEqual([expect.objectContaining({ lotId: lotB, expectedBase: 100, currentSaleableBase: 90 })])
    expect(stale.body.error.details.guidance).toMatch(/new stock count/i)
    // No adjustment was written; the count stays submitted awaiting a recount.
    expect(movementCount(h)).toBe(movementsBeforeStale)
    expect(saleableBalance(h.db, lotA)).toBe(120)
    expect(saleableBalance(h.db, lotB)).toBe(90)
    expect((await request(h.app).get(`/api/stock-counts/${firstId}`).set(authHeaders(owner))).body.status).toBe('submitted')

    // --- Recount after the movement: adjust DP500-A to 118; DP500-B is now 90 and unchanged ---
    const second = await request(h.app).post('/api/stock-counts').set(authHeaders(owner)).send({ scopeType: 'product', productId: para500, note: 'Recount after quarantine movement' })
    expect(second.status).toBe(200)
    expect(second.body.lines.map((l: { lotId: string; expectedBase: number }) => [l.lotId, l.expectedBase])).toEqual([[lotA, 120], [lotB, 90]])
    const secondId = second.body.id
    const recountPatched = await request(h.app).patch(`/api/stock-counts/${secondId}/lines/${second.body.lines[0].id}`).set(authHeaders(stock)).send({ observedBase: 118 })
    expect(recountPatched.status, JSON.stringify(recountPatched.body)).toBe(200)
    expect(recountPatched.body.lines[0]).toMatchObject({ expectedBase: 120, observedBase: 118, varianceBase: -2 })
    await request(h.app).post(`/api/stock-counts/${secondId}/submit`).set(authHeaders(owner)).send({})
    const approved2 = await request(h.app).post(`/api/stock-counts/${secondId}/approve`).set(authHeaders(owner)).send({ reason: 'Recount shortage after quarantine' })
    expect(approved2.status, JSON.stringify(approved2.body)).toBe(200)
    expect(approved2.body.adjustments).toHaveLength(1)
    expect(approved2.body.adjustments[0]).toMatchObject({ lotId: lotA, beforeQty: 120, afterQty: 118, varianceBase: -2 })
    expect(saleableBalance(h.db, lotA)).toBe(118)
    expect(saleableBalance(h.db, lotB)).toBe(90)
    expect(stockStateBalance(h.db, lotB, 'quarantined')).toBe(10)
    // Stale original count is still unapproved and can never post its old adjustment.
    expect((await request(h.app).post(`/api/stock-counts/${firstId}/approve`).set(authHeaders(owner)).send({ reason: 'Still stale' })).status).toBe(409)

    // --- Positive lot-scoped adjustment: 24 observed 27 ---
    const lotCount = await request(h.app).post('/api/stock-counts').set(authHeaders(stock)).send({ scopeType: 'lot', lotId: syrupLot, note: 'Syrup lot spot check' })
    expect(lotCount.status, JSON.stringify(lotCount.body)).toBe(200)
    expect(lotCount.body.lines).toHaveLength(1)
    expect(lotCount.body.lines[0]).toMatchObject({ expectedBase: 24, observedBase: 24, varianceBase: 0 })
    await request(h.app).patch(`/api/stock-counts/${lotCount.body.id}/lines`).set(authHeaders(stock)).send({ lines: [{ lineId: lotCount.body.lines[0].id, observedBase: 27, note: 'Found three unrecorded bottles' }] })
    await request(h.app).post(`/api/stock-counts/${lotCount.body.id}/submit`).set(authHeaders(stock)).send({})
    const positive = await request(h.app).post(`/api/stock-counts/${lotCount.body.id}/approve`).set(authHeaders(owner)).send({ reason: 'Found unrecorded opening stock' })
    expect(positive.status, JSON.stringify(positive.body)).toBe(200)
    expect(positive.body.adjustments[0]).toMatchObject({ lotId: syrupLot, beforeQty: 24, afterQty: 27, varianceBase: 3, valuationBeforePaise: 156, valuationAfterPaise: 176, valuationDeltaPaise: 20 })
    expect(saleableBalance(h.db, syrupLot)).toBe(27)

    // --- Rack-scoped count approved by pharmacist: rack B-02 holds AZITH-500 (40), observed 39 ---
    const rackCount = await request(h.app).post('/api/stock-counts').set(authHeaders(owner)).send({ scopeType: 'rack', rack: 'B-02' })
    expect(rackCount.status, JSON.stringify(rackCount.body)).toBe(200)
    expect(rackCount.body.lines.map((l: { expectedBase: number }) => l.expectedBase)).toEqual([40])
    await request(h.app).patch(`/api/stock-counts/${rackCount.body.id}/lines`).set(authHeaders(owner)).send({ lines: [{ lineId: rackCount.body.lines[0].id, observedBase: 39 }] })
    await request(h.app).post(`/api/stock-counts/${rackCount.body.id}/submit`).set(authHeaders(owner)).send({})
    const rackApproved = await request(h.app).post(`/api/stock-counts/${rackCount.body.id}/approve`).set(authHeaders(pharmacist)).send({ reason: 'One strip missing at shelf B-02' })
    expect(rackApproved.status, JSON.stringify(rackApproved.body)).toBe(200)
    expect(rackApproved.body.adjustments[0]).toMatchObject({ varianceBase: -1, beforeQty: 40, afterQty: 39 })
    expect(saleableBalance(h.db, lotIdByBatch(h, 'AZ500-A'))).toBe(39)

    // --- Empty scope / invalid scope / missing id ---
    expect((await request(h.app).post('/api/stock-counts').set(authHeaders(owner)).send({ scopeType: 'rack', rack: 'NO-SUCH-RACK' })).status).toBe(409)
    expect((await request(h.app).post('/api/stock-counts').set(authHeaders(owner)).send({ scopeType: 'rack' })).status).toBe(400)
    expect((await request(h.app).post('/api/stock-counts').set(authHeaders(owner)).send({ scopeType: 'product', productId: 'missing-product' })).status).toBe(404)
    expect((await request(h.app).get('/api/stock-counts/missing-count').set(authHeaders(owner))).status).toBe(404)
    expect((await request(h.app).get('/api/stock-counts')).status).toBe(401)
    // Approved counts reject line edits; all three adjustments exist with distinct source ids.
    expect((await request(h.app).patch(`/api/stock-counts/${lotCount.body.id}/lines`).set(authHeaders(owner)).send({ lines: [{ lineId: lotCount.body.lines[0].id, observedBase: 1 }] })).status).toBe(409)
    const adjustments = h.db.prepare("SELECT source_id, qty_delta FROM stock_movements WHERE type = 'count_adjustment' ORDER BY rowid").all() as Array<{ source_id: string; qty_delta: number }>
    expect(adjustments.map((a) => [a.source_id, a.qty_delta])).toEqual([
      [secondId, -2],
      [lotCount.body.id, 3],
      [rackCount.body.id, -1],
    ])
  })
})
