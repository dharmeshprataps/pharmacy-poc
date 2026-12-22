import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

// The shared host may be running emulators/other agents; scrypt logins and
// SQLite FULL-sync writes can be slow under load. Keep generous per-test time.
vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import {
  BUSINESS_DATE,
  count,
  createCustomer,
  createTestProduct,
  customerId,
  firstStoreId,
  ledgerBalance,
  openShiftId,
  para80,
  saleMovements,
  setSetting,
  stateQty,
  userId,
} from './sales-fixtures'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function harness() {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>

type RoleKey = 'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'

/**
 * Log in only the roles a test needs. Login hashes are scrypt-based; keeping
 * them minimal keeps the shared, heavily loaded test host responsive.
 */
async function sessions(h: ReturnType<typeof makeHarness>, roles: RoleKey[] = ['cashier']): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

/** Post a sale as the given session; body must include idempotencyKey + tenders. */
async function postSale(h: ReturnType<typeof makeHarness>, session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/sales').set(authHeaders(session)).send(body)
}

function cashSale(productId: string, qtyUnits: number, amountPaise: number, extra: Record<string, unknown> = {}) {
  return {
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise, tenderedPaise: amountPaise }],
    ...extra,
  }
}

describe('POS-03/POS-04 quote preview and exact pricing', () => {
  it('previews a ₹80 strip sold loose at ₹24 gross with exact inclusive tax and writes nothing', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const para = para80(h.db)
    const before = count(h.db, 'SELECT COUNT(*) FROM stock_movements')

    const loose = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({ items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }] })
    expect(loose.status).toBe(200)
    const line = loose.body.lines[0]
    expect(line).toMatchObject({
      productId: para.productId,
      unitCode: 'tablet',
      qtyUnits: 3,
      qtyBase: 3,
      unitMrpPaise: 800,
      unitPricePaise: 800,
      grossPaise: 2400,
      discountPaise: 0,
      taxablePaise: 2143,
      taxRateBp: 1200,
      taxInclusive: true,
      cgstPaise: 129,
      sgstPaise: 128,
      igstPaise: 0,
      lineTotalPaise: 2400,
      cogsPaise: 1500,
      hsn: '30049099',
      schedule: 'otc',
      requiresPrescription: false,
    })
    expect(line.lots).toEqual([expect.objectContaining({ lotId: para.lotIds[0], batchNo: 'TEST-PARA-80-A', qtyBase: 3, mrpPaise: 8000 })])
    expect(loose.body.totals).toMatchObject({
      grossPaise: 2400,
      taxablePaise: 2143,
      cgstPaise: 129,
      sgstPaise: 128,
      taxPaise: 257,
      totalPaise: 2400,
      cogsPaise: 1500,
    })
    expect(loose.body.warnings).toEqual([])
    expect(loose.body.discount.requiresOverride).toBe(false)
    expect(loose.body.rx).toMatchObject({ ok: true, error: null })

    // One whole pack → ₹80 gross, same tax rate.
    const pack = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({ items: [{ productId: para.productId, unitCode: 'pack', qtyUnits: 1 }] })
    expect(pack.status).toBe(200)
    expect(pack.body.lines[0]).toMatchObject({ unitMrpPaise: 8000, grossPaise: 8000, taxablePaise: 7143, cgstPaise: 429, sgstPaise: 428, lineTotalPaise: 8000, cogsPaise: 5000 })

    // Preview is read-only.
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(before)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(120)
  })

  it('previews FEFO lot splits and reports price/discount/Rx issues without blocking the preview', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const fefo = createTestProduct(h.db, {
      sku: 'TEST-FEFO-QUOTE',
      name: 'Test FEFO Quote',
      packSizeBase: 10,
      lots: [
        { batch: 'FQ-A', expiry: '2027-01-31', qty: 2, mrpPaise: 3000, costMicros: 180_000_000 },
        { batch: 'FQ-B', expiry: '2027-06-30', qty: 10, mrpPaise: 3200, costMicros: 190_000_000 },
      ],
    })
    const quote = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({ items: [{ productId: fefo.productId, unitCode: 'tablet', qtyUnits: 5 }] })
    expect(quote.status).toBe(200)
    expect(quote.body.lines[0].lots.map((l: { lotId: string; qtyBase: number }) => [l.lotId, l.qtyBase])).toEqual([
      [fefo.lotIds[0], 2],
      [fefo.lotIds[1], 3],
    ])
    expect(quote.body.lines[0]).toMatchObject({ grossPaise: 1560, taxablePaise: 1393, cgstPaise: 84, sgstPaise: 83, cogsPaise: 930 })

    // Cashier discount above the default 10% threshold: preview reports it instead of throwing.
    const discount = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({
        items: [{ productId: fefo.productId, unitCode: 'tablet', qtyUnits: 5, discountPaise: 200 }],
        billDiscountPaise: 200,
      })
    expect(discount.status).toBe(200)
    expect(discount.body.discount.violations.map((v: { scope: string }) => v.scope)).toEqual(['line', 'bill'])
    expect(discount.body.discount.requiresOverride).toBe(true)
    expect(discount.body.discount.canOverride).toBe(false)

    // Rx-required product: quote still prices the lines and reports the gate instead of throwing.
    const hProduct = createTestProduct(h.db, {
      sku: 'TEST-RX-QUOTE',
      name: 'Test Rx Quote',
      schedule: 'h',
      rxRequired: true,
      packSizeBase: 10,
      lots: [{ batch: 'RQ-A', expiry: '2027-09-30', qty: 20, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    const rxQuote = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({ items: [{ productId: hProduct.productId, unitCode: 'tablet', qtyUnits: 2 }] })
    expect(rxQuote.status).toBe(200)
    expect(rxQuote.body.lines[0]).toMatchObject({ requiresPrescription: true, schedule: 'h', lineTotalPaise: 1600 })
    expect(rxQuote.body.rx.ok).toBe(false)
    expect(rxQuote.body.rx.error.code).toBe('RX_REQUIRED')

    // Unsupported classification is still a hard quote block.
    const xProduct = createTestProduct(h.db, {
      sku: 'TEST-RX-X-QUOTE',
      name: 'Test X Quote',
      schedule: 'x',
      rxRequired: true,
      packSizeBase: 10,
      lots: [{ batch: 'XQ-A', expiry: '2028-01-31', qty: 10, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    const blocked = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.cashier))
      .send({ items: [{ productId: xProduct.productId, unitCode: 'tablet', qtyUnits: 1 }] })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('PRODUCT_BLOCKED')
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements WHERE type = ?', 'sale')).toBe(0)
  })
})

describe('POS-07 atomic sale posting, invoice numbering and idempotency', () => {
  it('posts a cash sale with change, snapshots every layer, allocates an invoice number and replays idempotently', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const para = para80(h.db)
    const shiftId = openShiftId(h.db)
    const before = count(h.db, 'SELECT COUNT(*) FROM stock_movements')

    const body = {
      idempotencyKey: 'cash-sale-1',
      ...cashSale(para.productId, 3, 2400, { tenders: [{ mode: 'cash', amountPaise: 2400, tenderedPaise: 2500 }] }),
    }
    const res = await postSale(h, s.cashier, body)
    expect(res.status).toBe(200)
    expect(res.body.warnings).toEqual([])
    expect(res.body.sale).toMatchObject({
      invoice_series: 'MAIN',
      invoice_number: 1,
      invoice_no: 'DEMO0001',
      status: 'posted',
      business_date: BUSINESS_DATE,
      customer_id: null,
      shift_id: shiftId,
      prescription_id: null,
      gross_paise: 2400,
      discount_paise: 0,
      taxable_paise: 2143,
      cgst_paise: 129,
      sgst_paise: 128,
      igst_paise: 0,
      roundoff_paise: 0,
      total_paise: 2400,
      cogs_paise: 1500,
      idempotency_key: 'cash-sale-1',
      created_by: userId(h.db, 'cashier'),
      source_draft_id: null,
    })
    expect(res.body.sale.customerSnapshot).toEqual({})
    expect(res.body.sale.sellerSnapshot.name).toBe('Demo Chemist & Wellness')
    expect(res.body.sale.sellerSnapshot.gstin).toBe('27ABCDE1234F1Z5')

    const line = res.body.lines[0]
    expect(line).toMatchObject({
      line_no: 1,
      product_id: para.productId,
      unit_code: 'tablet',
      qty_units: 3,
      qty_base: 3,
      unit_mrp_paise: 800,
      unit_price_paise: 800,
      gross_paise: 2400,
      discount_paise: 0,
      taxable_paise: 2143,
      tax_rate_bp: 1200,
      tax_inclusive: 1,
      cgst_paise: 129,
      sgst_paise: 128,
      igst_paise: 0,
      line_total_paise: 2400,
      cogs_paise: 1500,
      hsn: '30049099',
      schedule: 'otc',
      prescription_line_id: null,
    })
    expect(line.product).toMatchObject({ name: 'Test Para 80', strength: '500 mg', packLabel: 'Strip of 10 tablets' })
    expect(line.lots).toHaveLength(1)
    expect(line.lots[0]).toMatchObject({
      lot_id: para.lotIds[0],
      qty_base: 3,
      unit_cost_micros: 500_000_000,
      cogs_paise: 1500,
      mrp_snapshot_paise: 8000,
      expiry_snapshot: '2027-02-28',
      batch_snapshot: 'TEST-PARA-80-A',
    })

    expect(res.body.tenders).toHaveLength(1)
    expect(res.body.tenders[0]).toMatchObject({
      mode: 'cash',
      amount_paise: 2400,
      tendered_paise: 2500,
      change_paise: 100,
      reference: null,
      status: 'confirmed',
      confirmed_at: '2026-12-22T09:00:00.000Z',
      manually_confirmed_by: userId(h.db, 'cashier'),
    })
    expect(res.body.tenders[0].events).toHaveLength(1)
    expect(res.body.tenders[0].events[0].action).toBe('recorded')

    // Stock: one -3 sale movement on the allocated lot, derived balance 117.
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements WHERE type = ?', 'sale')).toBe(1)
    expect(saleMovements(h.db, res.body.sale.id)).toBe(1)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(117)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(before + 1)
    const movement = h.db.prepare("SELECT * FROM stock_movements WHERE type = 'sale'").get() as Record<string, any>
    expect(movement).toMatchObject({ lot_id: para.lotIds[0], product_id: para.productId, state: 'saleable', qty_delta: -3, source_type: 'sale', source_id: res.body.sale.id })

    // Cash movement attached to the open shift; no ledger entry for a cash sale.
    const cash = h.db.prepare('SELECT * FROM cash_movements').all() as Array<Record<string, any>>
    expect(cash).toHaveLength(1)
    expect(cash[0]).toMatchObject({ type: 'cash_sale', amount_paise: 2400, shift_id: shiftId, reference_type: 'sale', reference_id: res.body.sale.id })
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)

    // Audit trail.
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.posted' AND entity_id = ?", res.body.sale.id)).toBe(1)
    expect(res.body.auditEvents.map((e: { action: string }) => e.action)).toEqual(['sale.posted'])

    // Idempotent replay: identical body, no new rows or deductions.
    const retry = await postSale(h, s.cashier, body)
    expect(retry.status).toBe(200)
    expect(retry.body).toEqual(res.body)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements WHERE type = ?', 'sale')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.posted'")).toBe(1)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(117)

    // Same key, different payload → conflict, nothing written.
    const conflictRes = await postSale(h, s.cashier, { ...body, items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 4 }] })
    expect(conflictRes.status).toBe(409)
    expect(conflictRes.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)

    // Missing key in body and header → validation error.
    const missing = await postSale(h, s.cashier, cashSale(para.productId, 3, 2400))
    expect(missing.status).toBe(400)
    expect(missing.body.error.code).toBe('VALIDATION_ERROR')
    expect(missing.body.error.details.some((d: { path: string }) => d.path === 'idempotencyKey')).toBe(true)

    // The Idempotency-Key header is accepted too; retry replays the same invoice.
    const headerBody = { ...cashSale(para.productId, 1, 800) }
    const first = await request(h.app).post('/api/sales').set({ ...authHeaders(s.cashier), 'Idempotency-Key': 'header-key-1' }).send(headerBody)
    expect(first.status).toBe(200)
    expect(first.body.sale.invoice_no).toBe('DEMO0002')
    const second = await request(h.app).post('/api/sales').set({ ...authHeaders(s.cashier), 'Idempotency-Key': 'header-key-1' }).send(headerBody)
    expect(second.body.sale.id).toBe(first.body.sale.id)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(2)
  })

  it('requires an open shift, validates product/unit active state and quantity', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const para = para80(h.db)

    // Close the seeded shift: sale must be refused with NO_OPEN_SHIFT.
    h.db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE status = 'open'").run('2026-12-22T09:05:00.000Z')
    const noShift = await postSale(h, s.cashier, { idempotencyKey: 'no-shift', ...cashSale(para.productId, 1, 800) })
    expect(noShift.status).toBe(409)
    expect(noShift.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(120)

    // A closed shift passed explicitly is rejected too.
    const closedShiftId = (h.db.prepare("SELECT id FROM shifts WHERE status = 'closed'").get() as { id: string }).id
    h.db.prepare("INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise) VALUES (?, ?, 'open', ?, ?, 100000)").run(
      'shift-open-2',
      firstStoreId(h.db),
      userId(h.db, 'cashier'),
      '2026-12-22T09:10:00.000Z',
    )
    const badShift = await postSale(h, s.cashier, { idempotencyKey: 'bad-shift', shiftId: closedShiftId, ...cashSale(para.productId, 1, 800) })
    expect(badShift.status).toBe(409)
    expect(badShift.body.error.code).toBe('SHIFT_NOT_OPEN')
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)

    // Explicit open shift works.
    const ok = await postSale(h, s.cashier, { idempotencyKey: 'good-shift', shiftId: 'shift-open-2', ...cashSale(para.productId, 1, 800) })
    expect(ok.status).toBe(200)
    expect(ok.body.sale.shift_id).toBe('shift-open-2')

    // Archived product is refused.
    h.db.prepare("UPDATE products SET status = 'archived' WHERE id = ?").run(para.productId)
    const archived = await postSale(h, s.cashier, { idempotencyKey: 'archived', ...cashSale(para.productId, 1, 800) })
    expect(archived.status).toBe(409)
    expect(archived.body.error.code).toBe('PRODUCT_ARCHIVED')
    h.db.prepare("UPDATE products SET status = 'active' WHERE id = ?").run(para.productId)

    // Unknown unit / non-sellable unit.
    const unknownUnit = await postSale(h, s.cashier, {
      idempotencyKey: 'unknown-unit',
      items: [{ productId: para.productId, unitCode: 'box', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    expect(unknownUnit.status).toBe(409)
    expect(unknownUnit.body.error.code).toBe('UNKNOWN_UNIT')

    const packOnly = createTestProduct(h.db, {
      sku: 'TEST-PACK-ONLY',
      name: 'Test Pack Only',
      packSizeBase: 10,
      looseSellable: false,
      lots: [{ batch: 'PO-A', expiry: '2027-05-31', qty: 20, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    const looseNotSellable = await postSale(h, s.cashier, { idempotencyKey: 'unit-not-sellable', ...cashSale(packOnly.productId, 1, 800) })
    expect(looseNotSellable.status).toBe(409)
    expect(looseNotSellable.body.error.code).toBe('UNIT_NOT_SELLABLE')

    // Non-splittable products can only be sold as whole packs.
    const nonSplit = createTestProduct(h.db, {
      sku: 'TEST-NON-SPLIT',
      name: 'Test Non Split',
      packSizeBase: 10,
      splittable: false,
      looseSellable: true,
      lots: [{ batch: 'NS-A', expiry: '2027-05-31', qty: 20, mrpPaise: 8000, costMicros: 500_000_000 }],
    })
    const splitAttempt = await postSale(h, s.cashier, { idempotencyKey: 'non-split', ...cashSale(nonSplit.productId, 1, 800) })
    expect(splitAttempt.status).toBe(409)
    expect(splitAttempt.body.error.code).toBe('UNIT_NOT_SELLABLE')
    const wholePack = await postSale(h, s.cashier, {
      idempotencyKey: 'non-split-pack',
      items: [{ productId: nonSplit.productId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 8000 }],
    })
    expect(wholePack.status).toBe(200)

    // Invalid quantities are rejected by validation.
    for (const qty of [0, -1, 1.5]) {
      const bad = await postSale(h, s.cashier, { idempotencyKey: `bad-qty-${qty}`, ...cashSale(para.productId, qty, 800) })
      expect(bad.status).toBe(400)
      expect(bad.body.error.code).toBe('VALIDATION_ERROR')
    }
    // Product that does not exist → 404.
    const missingProduct = await postSale(h, s.cashier, { idempotencyKey: 'no-product', ...cashSale('does-not-exist', 1, 800) })
    expect(missingProduct.status).toBe(404)
  })
})

describe('POS-06 cash, UPI, card, credit and mixed tenders', () => {
  it('records split ₹40 cash + ₹60 pending UPI, keeps pending visible and rejects bad allocations', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const tenderProduct = createTestProduct(h.db, {
      sku: 'TEST-TENDER-100',
      name: 'Test Tender 100',
      packSizeBase: 1,
      lots: [{ batch: 'TT100-A', expiry: '2027-06-30', qty: 20, mrpPaise: 10000, costMicros: 400_000_000 }],
    })
    const pid = tenderProduct.productId
    const one = (extra: Record<string, unknown>) => ({ idempotencyKey: extra.idempotencyKey, items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }], ...extra })

    // ₹100 bill split ₹40 cash + ₹60 pending UPI.
    const splitBody = one({
      idempotencyKey: 'split-1',
      tenders: [
        { mode: 'cash', amountPaise: 4000, tenderedPaise: 4000 },
        { mode: 'upi', amountPaise: 6000, reference: 'UPI-TEST-001' },
      ],
    })
    const split = await postSale(h, s.cashier, splitBody)
    expect(split.status).toBe(200)
    expect(split.body.sale.total_paise).toBe(10000)
    expect(split.body.tenders.map((t: Record<string, any>) => [t.mode, t.amount_paise, t.status, t.reference])).toEqual([
      ['cash', 4000, 'confirmed', null],
      ['upi', 6000, 'pending', 'UPI-TEST-001'],
    ])
    expect(split.body.warnings).toEqual([expect.objectContaining({ code: 'PENDING_TENDER', mode: 'upi', amountPaise: 6000 })])
    // Only the confirmed cash counts as a cash movement; pending UPI is not settled cash.
    const cashRows = h.db.prepare('SELECT * FROM cash_movements').all() as Array<Record<string, any>>
    expect(cashRows).toHaveLength(1)
    expect(cashRows[0]).toMatchObject({ type: 'cash_sale', amount_paise: 4000, reference_id: split.body.sale.id })
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)

    // Receipt JSON shows each tender and pending total separately.
    const receipt = await request(h.app).get(`/api/sales/${split.body.sale.id}/receipt?format=json`).set(authHeaders(s.cashier))
    expect(receipt.status).toBe(200)
    expect(receipt.body.receipt.tenders).toHaveLength(2)
    expect(receipt.body.receipt.settlement).toMatchObject({ cashPaise: 4000, pendingPaise: 6000, creditPaise: 0, confirmedDigitalPaise: 0 })

    // Retry same key: still one cash movement, one sale.
    const retry = await postSale(h, s.cashier, splitBody)
    expect(retry.body.sale.id).toBe(split.body.sale.id)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)

    // Under and over allocation are rejected with the shortfall/excess and no writes.
    const under = await postSale(h, s.cashier, one({ idempotencyKey: 'split-under', tenders: [{ mode: 'cash', amountPaise: 4000 }, { mode: 'upi', amountPaise: 5900, reference: 'UPI-TEST-002' }] }))
    expect(under.status).toBe(400)
    expect(under.body.error.code).toBe('TENDER_MISMATCH')
    expect(under.body.error.details).toMatchObject({ totalPaise: 10000, tenderedPaise: 9900, shortfallPaise: 100, excessPaise: 0 })
    const over = await postSale(h, s.cashier, one({ idempotencyKey: 'split-over', tenders: [{ mode: 'cash', amountPaise: 4000 }, { mode: 'upi', amountPaise: 6100, reference: 'UPI-TEST-003' }] }))
    expect(over.status).toBe(400)
    expect(over.body.error.code).toBe('TENDER_MISMATCH')
    expect(over.body.error.details).toMatchObject({ tenderedPaise: 10100, shortfallPaise: 0, excessPaise: 100 })
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(stateQty(h.db, tenderProduct.lotIds[0], 'saleable')).toBe(19)

    // Negative tender amount is a validation error.
    const negative = await postSale(h, s.cashier, one({ idempotencyKey: 'negative', tenders: [{ mode: 'cash', amountPaise: -100 }] }))
    expect(negative.status).toBe(400)

    // Cash tendered below the allocated cash amount is rejected; over-tender returns change.
    const shortCash = await postSale(h, s.cashier, one({ idempotencyKey: 'short-cash', tenders: [{ mode: 'cash', amountPaise: 10000, tenderedPaise: 9000 }] }))
    expect(shortCash.status).toBe(400)
    expect(shortCash.body.error.code).toBe('INSUFFICIENT_CASH_TENDERED')
    const change = await postSale(h, s.cashier, one({ idempotencyKey: 'change', tenders: [{ mode: 'cash', amountPaise: 10000, tenderedPaise: 12000 }] }))
    expect(change.status).toBe(200)
    expect(change.body.tenders[0]).toMatchObject({ amount_paise: 10000, tendered_paise: 12000, change_paise: 2000, status: 'confirmed' })
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(2) // 4000 + 10000 (change is not a cash outflow row)
    const cashTotal = count(h.db, "SELECT COALESCE(SUM(amount_paise),0) FROM cash_movements WHERE type = 'cash_sale'")
    expect(cashTotal).toBe(14000)

    // Pending cash status is not allowed.
    const pendingCash = await postSale(h, s.cashier, one({ idempotencyKey: 'pending-cash', tenders: [{ mode: 'cash', amountPaise: 10000, status: 'pending' }] }))
    expect(pendingCash.status).toBe(400)
    expect(pendingCash.body.error.code).toBe('INVALID_TENDER_STATUS')

    // Duplicate reference within one request.
    const dupInRequest = await postSale(h, s.cashier, one({
      idempotencyKey: 'dup-ref',
      tenders: [{ mode: 'upi', amountPaise: 5000, reference: 'DUP-REF-1' }, { mode: 'card', amountPaise: 5000, reference: 'DUP-REF-1' }],
    }))
    expect(dupInRequest.status).toBe(400)
    expect(dupInRequest.body.error.code).toBe('DUPLICATE_TENDER_REFERENCE')

    // A pending reference from the first sale cannot be reused on another sale.
    const reusedRef = await postSale(h, s.cashier, one({ idempotencyKey: 'reuse-ref', tenders: [{ mode: 'upi', amountPaise: 10000, reference: 'UPI-TEST-001' }] }))
    expect(reusedRef.status).toBe(409)
    expect(reusedRef.body.error.code).toBe('DUPLICATE_TENDER_REFERENCE')
    expect(reusedRef.body.error.details).toMatchObject({ reference: 'UPI-TEST-001', invoiceNo: 'DEMO0001' })

    // Confirmed card tender: status confirmed, still no cash movement, no credit ledger.
    const card = await postSale(h, s.cashier, one({ idempotencyKey: 'card-1', tenders: [{ mode: 'card', amountPaise: 10000, reference: 'CARD-TEST-001', status: 'confirmed' }] }))
    expect(card.status).toBe(200)
    expect(card.body.tenders[0]).toMatchObject({ mode: 'card', status: 'confirmed', reference: 'CARD-TEST-001' })
    expect(card.body.warnings).toEqual([])
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(2)

    // Tender events are recorded on the sale detail.
    expect(card.body.tenders[0].events).toHaveLength(1)

    // Credit without a saved customer is rejected before any stock changes.
    const creditNoCustomer = await postSale(h, s.cashier, one({ idempotencyKey: 'credit-no-cust', tenders: [{ mode: 'credit', amountPaise: 10000 }] }))
    expect(creditNoCustomer.status).toBe(409)
    expect(creditNoCustomer.body.error.code).toBe('CREDIT_CUSTOMER_REQUIRED')
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
  })
  it('manually confirms or fails pending digital tenders, records events and marks digital tenders refunded/failed on void', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner', 'pharmacist', 'accountant'])
    const tenderProduct = createTestProduct(h.db, {
      sku: 'TEST-TENDER-ACTIONS',
      name: 'Test Tender Actions',
      packSizeBase: 1,
      lots: [{ batch: 'TTA-A', expiry: '2027-06-30', qty: 20, mrpPaise: 10000, costMicros: 400_000_000 }],
    })
    const pid = tenderProduct.productId
    const upiSale = (key: string, reference: string) =>
      postSale(h, s.cashier, {
        idempotencyKey: key,
        items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }],
        tenders: [{ mode: 'upi', amountPaise: 10000, reference }],
      })

    // Sale A: pending UPI ₹100 → invoice DEMO0001.
    const a = await upiSale('tender-a', 'UPI-ACT-1')
    expect(a.status).toBe(200)
    expect(a.body.sale.invoice_no).toBe('DEMO0001')
    expect(a.body.tenders[0]).toMatchObject({ mode: 'upi', amount_paise: 10000, status: 'pending', reference: 'UPI-ACT-1', manually_confirmed_by: null, confirmed_at: null })
    const tenderA = a.body.tenders[0].id as string

    // Only payment.manage holders can confirm: pharmacist lacks it.
    expect((await request(h.app).post(`/api/tenders/${tenderA}/confirm`).set(authHeaders(s.pharmacist)).send({})).status).toBe(403)

    // Cashier confirms the pending UPI tender: confirmed state + event + audit, no cash movement.
    const confirmed = await request(h.app).post(`/api/tenders/${tenderA}/confirm`).set(authHeaders(s.cashier)).send({ note: 'Bank SMS received — UTR matched' })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.tender).toMatchObject({
      status: 'confirmed',
      reference: 'UPI-ACT-1',
      manually_confirmed_by: userId(h.db, 'cashier'),
      confirmed_at: '2026-12-22T09:00:00.000Z',
      provider_status: 'manual_confirmed',
    })
    expect(confirmed.body.events.map((e: { action: string }) => e.action)).toEqual(['recorded', 'confirmed'])
    expect(confirmed.body.events[1]).toMatchObject({ actor_user_id: userId(h.db, 'cashier'), note: 'Bank SMS received — UTR matched' })
    expect(confirmed.body.sale).toMatchObject({ id: a.body.sale.id, invoice_no: 'DEMO0001', status: 'posted', total_paise: 10000 })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed' AND entity_id = ?", tenderA)).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)

    // Confirming again is an idempotent no-op: no second event or audit row.
    const reconfirm = await request(h.app).post(`/api/tenders/${tenderA}/confirm`).set(authHeaders(s.cashier)).send({})
    expect(reconfirm.status).toBe(200)
    expect(reconfirm.body.tender.status).toBe('confirmed')
    expect(reconfirm.body.events).toHaveLength(2)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.confirmed'")).toBe(1)

    // Settlement view: confirmed digital counts as settled digital (not cash); pending is now zero.
    const aReceipt = await request(h.app).get(`/api/sales/${a.body.sale.id}/receipt?format=json`).set(authHeaders(s.cashier))
    expect(aReceipt.body.receipt.settlement).toMatchObject({ cashPaise: 0, confirmedDigitalPaise: 10000, pendingPaise: 0 })

    // Sale B: pending UPI ₹100 → failed at the counter; idempotent; no cash/ledger movement.
    const b = await upiSale('tender-b', 'UPI-ACT-2')
    expect(b.status).toBe(200)
    const tenderB = b.body.tenders[0].id as string
    const failed = await request(h.app).post(`/api/tenders/${tenderB}/fail`).set(authHeaders(s.cashier)).send({ note: 'Customer cancelled the UPI request' })
    expect(failed.status).toBe(200)
    expect(failed.body.tender).toMatchObject({ status: 'failed', provider_status: 'manual_failed', reference: 'UPI-ACT-2' })
    expect(failed.body.events.map((e: { action: string }) => e.action)).toEqual(['recorded', 'failed'])
    expect(failed.body.events[1]).toMatchObject({ note: 'Customer cancelled the UPI request' })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.failed' AND entity_id = ?", tenderB)).toBe(1)
    const refailed = await request(h.app).post(`/api/tenders/${tenderB}/fail`).set(authHeaders(s.cashier)).send({})
    expect(refailed.status).toBe(200)
    expect(refailed.body.events).toHaveLength(2)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'tender.failed'")).toBe(1)
    const confirmFailed = await request(h.app).post(`/api/tenders/${tenderB}/confirm`).set(authHeaders(s.cashier)).send({})
    expect(confirmFailed.status).toBe(409)
    expect(confirmFailed.body.error.code).toBe('TENDER_NOT_CONFIRMABLE')
    const bReceipt = await request(h.app).get(`/api/sales/${b.body.sale.id}/receipt?format=json`).set(authHeaders(s.cashier))
    expect(bReceipt.body.receipt.settlement).toMatchObject({ cashPaise: 0, confirmedDigitalPaise: 0, pendingPaise: 0 })

    // Cash tenders are neither confirmable nor failable through the digital workflow.
    const cashSaleRes = await postSale(h, s.cashier, {
      idempotencyKey: 'tender-cash',
      items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 10000 }],
    })
    expect(cashSaleRes.status).toBe(200)
    const cashTenderId = cashSaleRes.body.tenders[0].id as string
    const confirmCash = await request(h.app).post(`/api/tenders/${cashTenderId}/confirm`).set(authHeaders(s.cashier)).send({})
    expect(confirmCash.status).toBe(409)
    expect(confirmCash.body.error.code).toBe('TENDER_NOT_CONFIRMABLE')
    const failCash = await request(h.app).post(`/api/tenders/${cashTenderId}/fail`).set(authHeaders(s.cashier)).send({})
    expect(failCash.status).toBe(409)
    expect(failCash.body.error.code).toBe('TENDER_NOT_FAILABLE')
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1) // only the cash sale above

    // Reference override on confirmation is duplicate-checked against other open tenders.
    const c = await upiSale('tender-c', 'UPI-ACT-3') // DEMO0004
    const d = await upiSale('tender-d', 'UPI-ACT-4') // DEMO0005
    const tenderC = c.body.tenders[0].id as string
    const tenderD = d.body.tenders[0].id as string
    const clash = await request(h.app).post(`/api/tenders/${tenderC}/confirm`).set(authHeaders(s.cashier)).send({ reference: 'UPI-ACT-4' })
    expect(clash.status).toBe(409)
    expect(clash.body.error.code).toBe('DUPLICATE_TENDER_REFERENCE')
    expect(clash.body.error.details).toMatchObject({ reference: 'UPI-ACT-4', invoiceNo: 'DEMO0005' })
    // C is still pending after the rejected confirmation; a non-conflicting reference succeeds.
    expect((await request(h.app).get(`/api/sales/${c.body.sale.id}`).set(authHeaders(s.cashier))).body.tenders[0].status).toBe('pending')
    const confirmedC = await request(h.app).post(`/api/tenders/${tenderC}/confirm`).set(authHeaders(s.cashier)).send({ reference: 'UPI-CONF-3' })
    expect(confirmedC.status).toBe(200)
    expect(confirmedC.body.tender).toMatchObject({ status: 'confirmed', reference: 'UPI-CONF-3' })
    // Accountant also holds payment.manage and can confirm.
    const confirmedD = await request(h.app).post(`/api/tenders/${tenderD}/confirm`).set(authHeaders(s.accountant)).send({ note: 'Reconciled from statement' })
    expect(confirmedD.status).toBe(200)
    expect(confirmedD.body.tender).toMatchObject({ status: 'confirmed', manually_confirmed_by: userId(h.db, 'accountant') })
    expect((await request(h.app).post('/api/tenders/not-a-tender/confirm').set(authHeaders(s.cashier)).send({})).status).toBe(404)

    // Voiding a sale with a confirmed digital tender marks it refunded (linked event); a pending one is marked failed.
    const e = await upiSale('tender-e', 'UPI-ACT-5') // DEMO0006
    const tenderE = e.body.tenders[0].id as string
    const voidE = await request(h.app).post(`/api/sales/${e.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-tender-e', reason: 'Billing mistake' })
    expect(voidE.status).toBe(200)
    expect(voidE.body.tenders[0]).toMatchObject({ status: 'failed', provider_status: 'sale_voided' })
    expect(voidE.body.tenders[0].events.map((ev: { action: string }) => ev.action)).toEqual(['recorded', 'failed'])
    expect(voidE.body.tenders[0].events[1].note).toContain('voided')

    const voidA = await request(h.app).post(`/api/sales/${a.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-tender-a', reason: 'Wrong payment method' })
    expect(voidA.status).toBe(200)
    expect(voidA.body.tenders[0]).toMatchObject({ status: 'refunded', provider_status: 'sale_voided', amount_paise: 10000 })
    expect(voidA.body.tenders[0].events.map((ev: { action: string }) => ev.action)).toEqual(['recorded', 'confirmed', 'refunded'])
    expect(voidA.body.tenders[0].events[2].note).toContain('voided')
    const voidAudit = h.db.prepare("SELECT * FROM audit_events WHERE action = 'sale.voided' AND entity_id = ?").get(a.body.sale.id) as Record<string, any>
    expect(JSON.parse(voidAudit.metadata_json).digitalTenderReversals).toEqual([expect.objectContaining({ tenderId: tenderA, mode: 'upi', from: 'confirmed', to: 'refunded', amountPaise: 10000 })])
    // A refunded/failed tender on a voided sale cannot be confirmed or failed again.
    expect((await request(h.app).post(`/api/tenders/${tenderA}/confirm`).set(authHeaders(s.cashier)).send({})).status).toBe(409)
    expect((await request(h.app).post(`/api/tenders/${tenderA}/fail`).set(authHeaders(s.cashier)).send({})).status).toBe(409)
    // Digital reversals never create cash movements or ledger rows; only the one cash sale is in cash.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(6)
    expect(stateQty(h.db, tenderProduct.lotIds[0], 'saleable')).toBe(16) // 20 − 6 sold + 2 voided sales (A and E) restored
  })
})

describe('RPT-01 tender drill-down: GET /api/tenders', () => {
  it('lists tenders bounded with status/mode/date filters and reconciles the pending-digital summary', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner', 'pharmacist', 'accountant', 'stock'])
    const product = createTestProduct(h.db, {
      sku: 'TEST-TENDER-LIST',
      name: 'Test Tender List',
      packSizeBase: 1,
      lots: [{ batch: 'TTL-A', expiry: '2027-06-30', qty: 20, mrpPaise: 10000, costMicros: 400_000_000 }],
    })
    const pid = product.productId
    const sale = (key: string, tenders: Array<Record<string, unknown>>) =>
      postSale(h, s.cashier, { idempotencyKey: key, items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }], tenders })

    // A: ₹40 cash + ₹60 pending UPI; B: ₹100 card (then failed); C: ₹100 UPI (then confirmed); D: ₹100 cash.
    const a = await sale('tl-a', [{ mode: 'cash', amountPaise: 4000 }, { mode: 'upi', amountPaise: 6000, reference: 'TL-UPI-1' }])
    const b = await sale('tl-b', [{ mode: 'card', amountPaise: 10000, reference: 'TL-CARD-1' }])
    const c = await sale('tl-c', [{ mode: 'upi', amountPaise: 10000, reference: 'TL-UPI-2' }])
    const d = await sale('tl-d', [{ mode: 'cash', amountPaise: 10000 }])
    expect([a.status, b.status, c.status, d.status]).toEqual([200, 200, 200, 200])
    const failB = await request(h.app).post(`/api/tenders/${b.body.tenders[0].id}/fail`).set(authHeaders(s.cashier)).send({ note: 'Customer cancelled card' })
    expect(failB.status).toBe(200)
    const confirmC = await request(h.app).post(`/api/tenders/${c.body.tenders[0].id}/confirm`).set(authHeaders(s.cashier)).send({ note: 'UTR matched' })
    expect(confirmC.status).toBe(200)

    const all = await request(h.app).get('/api/tenders').set(authHeaders(s.cashier))
    expect(all.status).toBe(200)
    expect(all.body).toMatchObject({ total: 5, limit: 50, offset: 0 })
    expect(all.body.items).toHaveLength(5)
    expect(all.body.summary).toEqual({
      count: 5,
      amountPaise: 40000,
      byMode: [
        { mode: 'card', count: 1, amountPaise: 10000 },
        { mode: 'cash', count: 2, amountPaise: 14000 },
        { mode: 'upi', count: 2, amountPaise: 16000 },
      ],
      byStatus: [
        { status: 'confirmed', count: 3, amountPaise: 24000 },
        { status: 'failed', count: 1, amountPaise: 10000 },
        { status: 'pending', count: 1, amountPaise: 6000 },
      ],
    })
    // Newest sale/tender first; each row joins its immutable sale header and never exposes raw customer snapshot JSON.
    expect(all.body.items.map((t: { invoice_no: string; mode: string; status: string; reference: string | null }) => [t.invoice_no, t.mode, t.status, t.reference])).toEqual([
      ['DEMO0004', 'cash', 'confirmed', null],
      ['DEMO0003', 'upi', 'confirmed', 'TL-UPI-2'],
      ['DEMO0002', 'card', 'failed', 'TL-CARD-1'],
      ['DEMO0001', 'upi', 'pending', 'TL-UPI-1'],
      ['DEMO0001', 'cash', 'confirmed', null],
    ])
    const upiPendingRow = all.body.items[3]
    expect(upiPendingRow).toMatchObject({
      sale_id: a.body.sale.id,
      invoice_no: 'DEMO0001',
      invoice_number: 1,
      business_date: '2026-12-22',
      sale_status: 'posted',
      sale_total_paise: 10000,
      customer_id: null,
      customerName: null,
      amount_paise: 6000,
      tendered_paise: 6000,
      change_paise: 0,
      status: 'pending',
      mode: 'upi',
      reference: 'TL-UPI-1',
    })
    expect(upiPendingRow).not.toHaveProperty('customer_snapshot_json')

    // pendingDigital drill-down: exactly the RPT-01 pending UPI/card set (count 1, amount 6000 for the date).
    const pendingDigital = await request(h.app).get('/api/tenders?pendingDigital=1&date=2026-12-22').set(authHeaders(s.cashier))
    expect(pendingDigital.status).toBe(200)
    expect(pendingDigital.body).toMatchObject({ total: 1, limit: 50, offset: 0 })
    expect(pendingDigital.body.items.map((t: { invoice_no: string; mode: string; amount_paise: number; reference: string }) => [t.invoice_no, t.mode, t.amount_paise, t.reference])).toEqual([['DEMO0001', 'upi', 6000, 'TL-UPI-1']])
    expect(pendingDigital.body.summary).toMatchObject({ count: 1, amountPaise: 6000 })
    expect(pendingDigital.body.summary.byMode).toEqual([{ mode: 'upi', count: 1, amountPaise: 6000 }])
    // Equivalent explicit filter and date scoping.
    const explicit = await request(h.app).get('/api/tenders?status=pending&mode=upi,card&date=2026-12-22').set(authHeaders(s.cashier))
    expect(explicit.body.items.map((t: { reference: string }) => t.reference)).toEqual(['TL-UPI-1'])
    expect((await request(h.app).get('/api/tenders?pendingDigital=true&date=2026-12-23').set(authHeaders(s.cashier))).body).toMatchObject({ total: 0, items: [], summary: { count: 0, amountPaise: 0 } })

    // Filters: status, mode, comma lists, saleId, invoiceNo (partial), reference, from/to, date.
    expect((await request(h.app).get('/api/tenders?status=pending').set(authHeaders(s.cashier))).body.total).toBe(1)
    expect((await request(h.app).get('/api/tenders?status=confirmed').set(authHeaders(s.cashier))).body.total).toBe(3)
    expect((await request(h.app).get('/api/tenders?status=confirmed,failed').set(authHeaders(s.cashier))).body.total).toBe(4)
    expect((await request(h.app).get('/api/tenders?mode=upi').set(authHeaders(s.cashier))).body.total).toBe(2)
    expect((await request(h.app).get(`/api/tenders?saleId=${a.body.sale.id}`).set(authHeaders(s.cashier))).body.total).toBe(2)
    expect((await request(h.app).get('/api/tenders?invoiceNo=DEMO0001').set(authHeaders(s.cashier))).body.total).toBe(2)
    expect((await request(h.app).get('/api/tenders?invoiceNo=0003').set(authHeaders(s.cashier))).body.items).toHaveLength(1)
    expect((await request(h.app).get('/api/tenders?reference=TL-CARD-1').set(authHeaders(s.cashier))).body.items).toHaveLength(1)
    expect((await request(h.app).get('/api/tenders?from=2026-12-22&to=2026-12-22').set(authHeaders(s.cashier))).body.total).toBe(5)
    expect((await request(h.app).get('/api/tenders?from=2026-12-23').set(authHeaders(s.cashier))).body.total).toBe(0)

    // Bounded pagination: default 50 counts, explicit limit/offset, max 200, min 1.
    const page = await request(h.app).get('/api/tenders?limit=2&offset=1').set(authHeaders(s.cashier))
    expect(page.body).toMatchObject({ total: 5, limit: 2, offset: 1 })
    expect(page.body.items.map((t: { invoice_no: string }) => t.invoice_no)).toEqual(['DEMO0003', 'DEMO0002'])
    expect((await request(h.app).get('/api/tenders?limit=999').set(authHeaders(s.cashier))).body.limit).toBe(200)
    expect((await request(h.app).get('/api/tenders?limit=0').set(authHeaders(s.cashier))).body.limit).toBe(1)

    // Validation and permissions.
    for (const qs of ['status=bogus', 'mode=bogus', 'date=not-a-date', 'from=not-a-date', 'from=2026-12-23&to=2026-12-22']) {
      const bad = await request(h.app).get(`/api/tenders?${qs}`).set(authHeaders(s.cashier))
      expect(bad.status, qs).toBe(400)
      expect(bad.body.error.code).toBe('VALIDATION_ERROR')
    }
    expect((await request(h.app).get('/api/tenders').set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).get('/api/tenders').set(authHeaders(s.pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/tenders').set(authHeaders(s.accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/tenders').set(authHeaders(s.owner))).status).toBe(200)
    expect((await request(h.app).get('/api/tenders')).status).toBe(401)
  })
})

describe('POS-04 FEFO allocations and INV-02 stock eligibility', () => {
  it('splits 5 loose units across a 2+10 FEFO pair, supports explicit lot choice and never oversells the last unit', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const fefo = createTestProduct(h.db, {
      sku: 'TEST-FEFO',
      name: 'Test FEFO',
      packSizeBase: 10,
      lots: [
        { batch: 'FEFO-A', expiry: '2027-01-31', qty: 2, mrpPaise: 3000, costMicros: 180_000_000 },
        { batch: 'FEFO-B', expiry: '2027-06-30', qty: 10, mrpPaise: 3200, costMicros: 190_000_000 },
      ],
    })
    const [lotA, lotB] = fefo.lotIds

    // FEFO: earliest expiry lot A (2 units @ ₹3) then lot B (3 units @ ₹3.20).
    const first = await postSale(h, s.cashier, { idempotencyKey: 'fefo-1', ...cashSale(fefo.productId, 5, 1560) })
    expect(first.status).toBe(200)
    expect(first.body.sale).toMatchObject({ gross_paise: 1560, taxable_paise: 1393, cgst_paise: 84, sgst_paise: 83, total_paise: 1560, cogs_paise: 930 })
    expect(first.body.lines[0].lots.map((l: Record<string, any>) => [l.lot_id, l.qty_base, l.cogs_paise, l.mrp_snapshot_paise, l.batch_snapshot])).toEqual([
      [lotA, 2, 360, 3000, 'FEFO-A'],
      [lotB, 3, 570, 3200, 'FEFO-B'],
    ])
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(7)
    expect(saleMovements(h.db, first.body.sale.id)).toBe(2)

    // Explicit lot choice: sell 1 from the later FEFO lot even though lot A has stock? (A is now 0.)
    // Use the remaining 6 units: explicitly take 1 from lot B instead of letting FEFO decide.
    const explicit = await postSale(h, s.cashier, {
      idempotencyKey: 'fefo-explicit',
      items: [{ productId: fefo.productId, unitCode: 'tablet', qtyUnits: 1, lots: [{ lotId: lotB, qtyBase: 1 }] }],
      tenders: [{ mode: 'cash', amountPaise: 320 }],
    })
    expect(explicit.status).toBe(200)
    expect(explicit.body.lines[0].lots.map((l: { lot_id: string; qty_base: number }) => [l.lot_id, l.qty_base])).toEqual([[lotB, 1]])
    expect(explicit.body.lines[0]).toMatchObject({ unit_price_paise: 320, gross_paise: 320, taxable_paise: 286, cgst_paise: 17, sgst_paise: 17, line_total_paise: 320, cogs_paise: 190 })
    expect(stateQty(h.db, lotB, 'saleable')).toBe(6)

    // Explicit allocation of more than the lot holds → STOCK_CONFLICT with remaining availability.
    const tooMany = await postSale(h, s.cashier, {
      idempotencyKey: 'fefo-too-many',
      items: [{ productId: fefo.productId, unitCode: 'tablet', qtyUnits: 7, lots: [{ lotId: lotB, qtyBase: 7 }] }],
      tenders: [{ mode: 'cash', amountPaise: 2240 }],
    })
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error.code).toBe('STOCK_CONFLICT')
    expect(tooMany.body.error.details).toMatchObject({ lotId: lotB, available: 6, requested: 7 })
    expect(stateQty(h.db, lotB, 'saleable')).toBe(6)

    // Explicit allocation for a product that has no stock left → INSUFFICIENT_STOCK.
    const moreThanStock = await postSale(h, s.cashier, { idempotencyKey: 'fefo-all', ...cashSale(fefo.productId, 7, 2240) })
    expect(moreThanStock.status).toBe(409)

    // Last-unit race: two separate posted requests for the final unit; exactly one wins.
    const last = createTestProduct(h.db, {
      sku: 'TEST-LAST-ONE',
      name: 'Test Last One',
      packSizeBase: 1,
      lots: [{ batch: 'LAST-1', expiry: '2027-12-31', qty: 1, mrpPaise: 1000, costMicros: 500_000_000 }],
    })
    const bodyFor = (key: string) => ({ idempotencyKey: key, items: [{ productId: last.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 1000 }] })
    const [a, b] = await Promise.all([postSale(h, s.cashier, bodyFor('last-a')), postSale(h, s.cashier, bodyFor('last-b'))])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const winner = a.status === 200 ? a : b
    const loser = a.status === 200 ? b : a
    expect(winner.body.sale.status).toBe('posted')
    expect(loser.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(loser.body.error.details).toMatchObject({ productId: last.productId, requestedBase: 1, shortfallBase: 1 })
    expect(count(h.db, 'SELECT COUNT(*) FROM sales WHERE id IN (?, ?)', a.body.sale?.id ?? 'x', b.body.sale?.id ?? 'y')).toBe(1)
    expect(stateQty(h.db, last.lotIds[0], 'saleable')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE product_id = ? AND type = 'sale'", last.productId)).toBe(1)
  })

  it('excludes expired and recalled lots and blocks them even when explicitly requested', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const storeId = firstStoreId(h.db)
    const expired = createTestProduct(h.db, {
      sku: 'TEST-EXPIRED',
      name: 'Test Expired',
      packSizeBase: 1,
      lots: [{ batch: 'EXP-OLD', expiry: '2026-12-01', qty: 5, mrpPaise: 1000, costMicros: 500_000_000 }],
    })
    const fefoShort = await postSale(h, s.cashier, { idempotencyKey: 'expired-fefo', ...cashSale(expired.productId, 1, 1000) })
    expect(fefoShort.status).toBe(409)
    expect(fefoShort.body.error.code).toBe('INSUFFICIENT_STOCK')
    const expiredExplicit = await postSale(h, s.cashier, {
      idempotencyKey: 'expired-explicit',
      items: [{ productId: expired.productId, unitCode: 'tablet', qtyUnits: 1, lots: [{ lotId: expired.lotIds[0], qtyBase: 1 }] }],
      tenders: [{ mode: 'cash', amountPaise: 1000 }],
    })
    expect(expiredExplicit.status).toBe(409)
    expect(expiredExplicit.body.error.code).toBe('LOT_EXPIRED')

    // Active recall removes the lot from eligible stock and blocks explicit allocation.
    const recalled = createTestProduct(h.db, {
      sku: 'TEST-RECALLED',
      name: 'Test Recalled',
      packSizeBase: 1,
      lots: [{ batch: 'RECALL-BATCH', expiry: '2028-01-31', qty: 5, mrpPaise: 1000, costMicros: 500_000_000 }],
    })
    h.db
      .prepare("INSERT INTO recalls(id, store_id, product_id, batch_no, reason, recalled_at, recalled_by, status, created_at) VALUES (?, ?, ?, 'RECALL-BATCH', 'Synthetic recall', ?, ?, 'active', ?)")
      .run('recall-1', storeId, recalled.productId, '2026-12-22T08:00:00.000Z', userId(h.db, 'owner'), '2026-12-22T08:00:00.000Z')
    const recalledExplicit = await postSale(h, s.cashier, {
      idempotencyKey: 'recalled-explicit',
      items: [{ productId: recalled.productId, unitCode: 'tablet', qtyUnits: 1, lots: [{ lotId: recalled.lotIds[0], qtyBase: 1 }] }],
      tenders: [{ mode: 'cash', amountPaise: 1000 }],
    })
    expect(recalledExplicit.status).toBe(409)
    expect(recalledExplicit.body.error.code).toBe('LOT_RECALLED')
    const recalledFefo = await postSale(h, s.cashier, { idempotencyKey: 'recalled-fefo', ...cashSale(recalled.productId, 1, 1000) })
    expect(recalledFefo.status).toBe(409)
    expect(recalledFefo.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(stateQty(h.db, recalled.lotIds[0], 'saleable')).toBe(5)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale'")).toBe(0)
  })
})

describe('POS-03 price caps, discount thresholds and below-cost policy', () => {
  it('enforces MRP caps, cashier discount thresholds, owner override and below-cost warnings/blocking', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner'])
    const para = para80(h.db)
    const saleOf = (key: string, extra: Record<string, unknown>, tenders: unknown[] = [{ mode: 'cash', amountPaise: 2400 }]) => ({
      idempotencyKey: key,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3, ...extra }],
      tenders,
      ...(extra.billDiscountPaise !== undefined ? { billDiscountPaise: extra.billDiscountPaise } : {}),
    })

    // Price above MRP rejected; exact MRP accepted.
    const above = await postSale(h, s.cashier, saleOf('above-mrp', { unitPricePaise: 801 }))
    expect(above.status).toBe(400)
    expect(above.body.error.code).toBe('PRICE_ABOVE_MRP')
    expect(above.body.error.details).toMatchObject({ unitPricePaise: 801, unitMrpPaise: 800 })
    const atMrp = await postSale(h, s.cashier, saleOf('at-mrp', { unitPricePaise: 800 }))
    expect(atMrp.status).toBe(200)

    // Cashier: 10% line discount allowed; 10.04% blocked before any write.
    const lineOver = await postSale(h, s.cashier, saleOf('line-over', { discountPaise: 241 }, [{ mode: 'cash', amountPaise: 2159 }]))
    expect(lineOver.status).toBe(403)
    expect(lineOver.body.error.code).toBe('DISCOUNT_THRESHOLD_EXCEEDED')
    expect(lineOver.body.error.details.violations).toEqual([expect.objectContaining({ scope: 'line', amountPaise: 241, basePaise: 2400, thresholdBp: 1000 })])
    expect(lineOver.body.error.details.thresholds).toEqual({ lineBp: 1000, billBp: 1000 })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.posted'")).toBe(1) // only atMrp

    const lineAt = await postSale(h, s.cashier, saleOf('line-at', { discountPaise: 240 }, [{ mode: 'cash', amountPaise: 2160 }]))
    expect(lineAt.status).toBe(200)
    expect(lineAt.body.lines[0]).toMatchObject({ gross_paise: 2400, discount_paise: 240, taxable_paise: 1929, cgst_paise: 116, sgst_paise: 115, line_total_paise: 2160 })
    expect(lineAt.body.sale.total_paise).toBe(2160)

    // Bill discount threshold uses the net bill base: 240/2400 = 10% allowed, 241 blocked for cashier.
    const billOver = await postSale(h, s.cashier, saleOf('bill-over', { billDiscountPaise: 241 }))
    expect(billOver.status).toBe(403)
    expect(billOver.body.error.code).toBe('DISCOUNT_THRESHOLD_EXCEEDED')
    expect(billOver.body.error.details.violations).toEqual([expect.objectContaining({ scope: 'bill', amountPaise: 241, basePaise: 2400 })])
    const billAt = await postSale(h, s.cashier, saleOf('bill-at', { billDiscountPaise: 240 }, [{ mode: 'cash', amountPaise: 2160 }]))
    expect(billAt.status).toBe(200)
    expect(billAt.body.sale).toMatchObject({ gross_paise: 2400, discount_paise: 240, taxable_paise: 1929, total_paise: 2160 })

    // Owner with sale.discount.override can exceed the threshold; the override is audited.
    const ownerSale = await postSale(h, s.owner, saleOf('owner-over', { discountPaise: 400 }, [{ mode: 'cash', amountPaise: 2000 }]))
    expect(ownerSale.status).toBe(200)
    expect(ownerSale.body.lines[0]).toMatchObject({ gross_paise: 2400, discount_paise: 400, taxable_paise: 1786, cgst_paise: 107, sgst_paise: 107, line_total_paise: 2000 })
    const auditRow = h.db.prepare("SELECT * FROM audit_events WHERE action = 'sale.posted' AND entity_id = ?").get(ownerSale.body.sale.id) as { metadata_json: string }
    expect(JSON.parse(auditRow.metadata_json).discountOverride.by).toBe(userId(h.db, 'owner'))

    // Quote tells the owner an override is possible and the cashier that it is not.
    const ownerQuote = await request(h.app)
      .post('/api/sales/quote')
      .set(authHeaders(s.owner))
      .send({ items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3, discountPaise: 400 }] })
    expect(ownerQuote.body.discount).toMatchObject({ requiresOverride: false, canOverride: true })
    expect(ownerQuote.body.discount.violations).toHaveLength(1)

    // Configured thresholds: zero means even a 1-paise discount needs an override.
    setSetting(h.db, 'sale.discount.thresholds', { lineBp: 0, billBp: 0 })
    const strictCashier = await postSale(h, s.cashier, saleOf('strict-cashier', { discountPaise: 1 }, [{ mode: 'cash', amountPaise: 2399 }]))
    expect(strictCashier.status).toBe(403)
    expect(strictCashier.body.error.details.thresholds).toEqual({ lineBp: 0, billBp: 0 })
    const strictOwner = await postSale(h, s.owner, saleOf('strict-owner', { discountPaise: 1 }, [{ mode: 'cash', amountPaise: 2399 }]))
    expect(strictOwner.status).toBe(200)

    // Bill discount above the net value is always rejected.
    const tooBig = await postSale(h, s.owner, { ...saleOf('too-big-bill', {}, [{ mode: 'cash', amountPaise: 2400 }]), billDiscountPaise: 2401 })
    expect(tooBig.status).toBe(400)
    expect(tooBig.body.error.code).toBe('BILL_DISCOUNT_EXCEEDS_NET')

    // Below-cost: warning by default, still posts; policy block for cashier, owner override allowed.
    const below = createTestProduct(h.db, {
      sku: 'TEST-BELOW-COST',
      name: 'Test Below Cost',
      packSizeBase: 10,
      lots: [{ batch: 'BC-A', expiry: '2027-08-31', qty: 20, mrpPaise: 3000, costMicros: 1_000_000_000 }],
    })
    const belowBody = (key: string) => ({
      idempotencyKey: key,
      items: [{ productId: below.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 300 }],
    })
    const warned = await postSale(h, s.cashier, belowBody('below-warn'))
    expect(warned.status).toBe(200)
    expect(warned.body.warnings).toEqual([expect.objectContaining({ code: 'BELOW_COST', productId: below.productId, taxablePaise: 268, cogsPaise: 1000 })])
    expect(warned.body.lines[0]).toMatchObject({ gross_paise: 300, taxable_paise: 268, cogs_paise: 1000 })
    expect(warned.body.sale.cogs_paise).toBe(1000)

    setSetting(h.db, 'sales.blockBelowCost', true)
    const blocked = await postSale(h, s.cashier, belowBody('below-blocked'))
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('BELOW_COST_BLOCKED')
    const ownerBelow = await postSale(h, s.owner, belowBody('below-owner'))
    expect(ownerBelow.status).toBe(200)
    expect(ownerBelow.body.warnings[0].code).toBe('BELOW_COST')
  })
})

describe('POS-05 customer profiles, GSTIN, state and invoice snapshots', () => {
  it('uses walk-in, saved customer and inline B2B snapshots, and switches to IGST for another state', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const para = para80(h.db)
    const demoCustomer = customerId(h.db, 'Demo Customer')

    // Interstate inline B2B customer → IGST only, snapshot on the sale.
    const interstate = await postSale(h, s.cashier, {
      idempotencyKey: 'interstate-1',
      customer: { name: 'Synthetic B2B Buyer', phone: '9000000188', gstin: '29ABCDE1234F1Z5', stateCode: '29', customerType: 'business', address: '1 Bengaluru Road' },
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 2400 }],
    })
    expect(interstate.status).toBe(200)
    expect(interstate.body.sale.customer_id).toBeNull()
    expect(interstate.body.sale.customerSnapshot).toMatchObject({
      name: 'Synthetic B2B Buyer',
      gstin: '29ABCDE1234F1Z5',
      stateCode: '29',
      customerType: 'business',
      address: '1 Bengaluru Road',
    })
    expect(interstate.body.sale).toMatchObject({ taxable_paise: 2143, cgst_paise: 0, sgst_paise: 0, igst_paise: 257, total_paise: 2400 })
    expect(interstate.body.lines[0]).toMatchObject({ cgst_paise: 0, sgst_paise: 0, igst_paise: 257 })

    // Saved customer keeps its id, snapshot and intra-state split.
    const saved = await postSale(h, s.cashier, {
      idempotencyKey: 'saved-cust-1',
      customerId: demoCustomer,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    expect(saved.status).toBe(200)
    expect(saved.body.sale.customer_id).toBe(demoCustomer)
    expect(saved.body.sale.customerSnapshot).toMatchObject({ id: demoCustomer, name: 'Demo Customer', stateCode: '27' })
    expect(saved.body.sale).toMatchObject({ cgst_paise: 43, sgst_paise: 43, igst_paise: 0 })

    // Walk-in: empty snapshot, intra-state default.
    const walkin = await postSale(h, s.cashier, { idempotencyKey: 'walkin-1', ...cashSale(para.productId, 1, 800) })
    expect(walkin.status).toBe(200)
    expect(walkin.body.sale.customer_id).toBeNull()
    expect(walkin.body.sale.customerSnapshot).toEqual({})
    expect(walkin.body.sale).toMatchObject({ cgst_paise: 43, sgst_paise: 43, igst_paise: 0 })

    // Invalid GSTIN / state code / nameless inline customer are rejected before posting.
    const badGstin = await postSale(h, s.cashier, { idempotencyKey: 'bad-gstin', customer: { name: 'Bad GSTIN', gstin: 'NOTAGSTIN' }, ...cashSale(para.productId, 1, 800) })
    expect(badGstin.status).toBe(400)
    expect(badGstin.body.error.code).toBe('INVALID_GSTIN')
    const badState = await postSale(h, s.cashier, { idempotencyKey: 'bad-state', customer: { name: 'Bad State', stateCode: '9' }, ...cashSale(para.productId, 1, 800) })
    expect(badState.status).toBe(400)
    expect(badState.body.error.code).toBe('INVALID_STATE_CODE')
    const noName = await postSale(h, s.cashier, { idempotencyKey: 'no-name', customer: { phone: '9000000111' }, ...cashSale(para.productId, 1, 800) })
    expect(noName.status).toBe(400)
    expect(noName.body.error.code).toBe('VALIDATION_ERROR')
    const missingCustomer = await postSale(h, s.cashier, { idempotencyKey: 'missing-cust', customerId: 'no-such-customer', ...cashSale(para.productId, 1, 800) })
    expect(missingCustomer.status).toBe(404)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(3)

    // Historic snapshot: change product name, tax rule and lot MRP after posting; detail stays original.
    h.db.prepare("UPDATE products SET name = 'Renamed After Sale' WHERE id = ?").run(para.productId)
    h.db.prepare("UPDATE product_rules SET gst_rate_bp = 500, hsn = '99999999' WHERE product_id = ?").run(para.productId)
    h.db.prepare('UPDATE lots SET mrp_paise = 5000 WHERE id = ?').run(para.lotIds[0])
    const detail = await request(h.app).get(`/api/sales/${interstate.body.sale.id}`).set(authHeaders(s.cashier))
    expect(detail.status).toBe(200)
    expect(detail.body.lines[0].product.name).toBe('Test Para 80')
    expect(detail.body.lines[0]).toMatchObject({ hsn: '30049099', tax_rate_bp: 1200, unit_price_paise: 800, unit_mrp_paise: 800, line_total_paise: 2400 })
    expect(detail.body.lines[0].lots[0]).toMatchObject({ mrp_snapshot_paise: 8000, batch_snapshot: 'TEST-PARA-80-A' })
    expect(detail.body.sale.sellerSnapshot.name).toBe('Demo Chemist & Wellness')
    // New sale after master edits uses the new rule (5% tax) and new lot MRP (₹50 pack → ₹5 loose).
    const changed = await postSale(h, s.cashier, {
      idempotencyKey: 'after-edit',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 500 }],
    })
    expect(changed.status).toBe(200)
    expect(changed.body.lines[0]).toMatchObject({ tax_rate_bp: 500, hsn: '99999999', unit_price_paise: 500, gross_paise: 500, taxable_paise: 476, cgst_paise: 12, sgst_paise: 12 })
    expect(changed.body.sale.total_paise).toBe(500)
  })
})

describe('SYS-06/SYS-13 mid-failure rollback and audit', () => {
  it('rolls back the entire sale when a late tender insert fails, then succeeds once on retry', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const para = para80(h.db)
    const body = { idempotencyKey: 'rollback-1', ...cashSale(para.productId, 3, 2400) }

    // Fail AFTER the sale, lines, lot allocations and stock movements have been written
    // inside the transaction: the first tender insert raises an SQLite abort.
    h.db.exec("CREATE TRIGGER inject_tender_failure BEFORE INSERT ON tenders BEGIN SELECT RAISE(ABORT, 'injected tender failure'); END;")
    const failed = await postSale(h, s.cashier, body)
    expect(failed.status).toBe(500)
    expect(failed.body.error.code).toBe('INTERNAL_ERROR')

    // Nothing committed: no sale, stock restored, invoice number not consumed, no audit/idempotency/cash.
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_lines')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_line_lots')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale'")).toBe(0)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(120)
    expect(count(h.db, 'SELECT COUNT(*) FROM tenders')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM idempotency_keys')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.posted'")).toBe(0)
    const series = h.db.prepare('SELECT next_number FROM invoice_series').get() as { next_number: number }
    expect(series.next_number).toBe(1)

    // Remove the fault; the same idempotency key now posts exactly once with invoice DEMO0001.
    h.db.exec('DROP TRIGGER inject_tender_failure')
    const retry = await postSale(h, s.cashier, body)
    expect(retry.status).toBe(200)
    expect(retry.body.sale.invoice_no).toBe('DEMO0001')
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(117)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM idempotency_keys')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.posted'")).toBe(1)
  })
})

describe('POS-08 invoice history, detail, permissions and pagination', () => {
  it('filters paginated history, returns full detail and enforces role permissions', async () => {
    const h = harness()
    const s = await sessions(h, ['accountant', 'cashier', 'pharmacist', 'stock'])
    const para = para80(h.db)
    const custId = createCustomer(h.db, { name: 'History Customer' })

    const first = await postSale(h, s.cashier, {
      idempotencyKey: 'hist-1',
      customerId: custId,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    // Advance the injected clock so the two sales have distinct sold_at ordering.
    h.setNow(new Date('2026-12-22T10:00:00.000Z'))
    const second = await postSale(h, s.cashier, { idempotencyKey: 'hist-2', ...cashSale(para.productId, 2, 1600) })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)

    const all = await request(h.app).get('/api/sales').set(authHeaders(s.cashier))
    expect(all.status).toBe(200)
    expect(all.body.total).toBe(2)
    expect(all.body.items.map((i: { invoice_no: string }) => i.invoice_no)).toEqual(['DEMO0002', 'DEMO0001'])
    expect(all.body.items[0].sellerSnapshot.name).toBe('Demo Chemist & Wellness')
    expect(all.body.items[0].tenderSummary).toEqual({ cashPaise: 1600, pendingPaise: 0 })

    const byInvoice = await request(h.app).get('/api/sales?invoiceNo=0001').set(authHeaders(s.cashier))
    expect(byInvoice.body.items).toHaveLength(1)
    expect(byInvoice.body.items[0].invoice_no).toBe('DEMO0001')
    const byDate = await request(h.app).get('/api/sales?date=2026-12-22').set(authHeaders(s.cashier))
    expect(byDate.body.total).toBe(2)
    const byRange = await request(h.app).get('/api/sales?from=2026-12-22&to=2026-12-22').set(authHeaders(s.cashier))
    expect(byRange.body.total).toBe(2)
    const emptyRange = await request(h.app).get('/api/sales?from=2026-12-23&to=2026-12-23').set(authHeaders(s.cashier))
    expect(emptyRange.body.total).toBe(0)
    const byCustomer = await request(h.app).get(`/api/sales?customerId=${custId}`).set(authHeaders(s.cashier))
    expect(byCustomer.body.items).toHaveLength(1)
    expect(byCustomer.body.items[0].customer_id).toBe(custId)
    const byStatus = await request(h.app).get('/api/sales?status=voided').set(authHeaders(s.cashier))
    expect(byStatus.body.total).toBe(0)
    const page1 = await request(h.app).get('/api/sales?limit=1&offset=0').set(authHeaders(s.cashier))
    expect(page1.body).toMatchObject({ total: 2, limit: 1, offset: 0 })
    expect(page1.body.items).toHaveLength(1)
    const page2 = await request(h.app).get('/api/sales?limit=1&offset=1').set(authHeaders(s.cashier))
    expect(page2.body.items[0].invoice_no).toBe('DEMO0001')
    const badDate = await request(h.app).get('/api/sales?date=not-a-date').set(authHeaders(s.cashier))
    expect(badDate.status).toBe(400)
    expect(badDate.body.error.code).toBe('VALIDATION_ERROR')
    const badStatus = await request(h.app).get('/api/sales?status=deleted').set(authHeaders(s.cashier))
    expect(badStatus.status).toBe(400)

    // Full detail includes lines/lots, tenders with events, empty returns/void, audit and print events.
    const detail = await request(h.app).get(`/api/sales/${first.body.sale.id}`).set(authHeaders(s.cashier))
    expect(detail.status).toBe(200)
    expect(detail.body.sale.invoice_no).toBe('DEMO0001')
    expect(detail.body.lines).toHaveLength(1)
    expect(detail.body.lines[0].lots).toHaveLength(1)
    expect(detail.body.tenders).toHaveLength(1)
    expect(detail.body.tenders[0].events).toHaveLength(1)
    expect(detail.body.returns).toEqual([])
    expect(detail.body.void).toBeNull()
    expect(detail.body.auditEvents.map((e: { action: string }) => e.action)).toEqual(['sale.posted'])
    expect(detail.body.printEvents).toEqual([])
    const missing = await request(h.app).get('/api/sales/not-a-sale').set(authHeaders(s.cashier))
    expect(missing.status).toBe(404)

    // Permissions: stock clerk has no sales read permission; accountant may read via audit.read.
    expect((await request(h.app).get('/api/sales').set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).get(`/api/sales/${first.body.sale.id}`).set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).get('/api/sales').set(authHeaders(s.accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/sales').set(authHeaders(s.pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/sales')).status).toBe(401)
    // Stock clerk also cannot post a sale.
    expect((await postSale(h, s.stock, { idempotencyKey: 'stock-sale', ...cashSale(para.productId, 1, 800) })).status).toBe(403)
    expect((await postSale(h, s.accountant, { idempotencyKey: 'acct-sale', ...cashSale(para.productId, 1, 800) })).status).toBe(403)
  })
})

describe('POS-08 void, credit limits and linked reversal', () => {
  it('allows only the owner to void a return-free sale, restores stock, reverses cash and credit, and is idempotent', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner', 'pharmacist', 'stock'])
    const para = para80(h.db)
    const cust = createCustomer(h.db, { name: 'Credit Customer', creditLimitPaise: 3000 })
    const lot = para.lotIds[0]

    // Credit limit guard: limit 3000; a 2400 credit sale is allowed, a further 800 credit is not.
    const creditSale = await postSale(h, s.cashier, {
      idempotencyKey: 'credit-sale-1',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [
        { mode: 'cash', amountPaise: 1000, tenderedPaise: 1000 },
        { mode: 'credit', amountPaise: 1400 },
      ],
    })
    expect(creditSale.status).toBe(200)
    expect(ledgerBalance(h.db, cust)).toBe(1400)
    expect(count(h.db, "SELECT COALESCE(SUM(amount_paise),0) FROM cash_movements WHERE type = 'cash_sale'")).toBe(1000)
    expect(stateQty(h.db, lot, 'saleable')).toBe(117)

    // 1400 outstanding + 2400 credit = 3800 > 3000 limit → rejected before any stock changes.
    const overLimit = await postSale(h, s.cashier, {
      idempotencyKey: 'credit-sale-over',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'credit', amountPaise: 2400 }],
    })
    expect(overLimit.status).toBe(409)
    expect(overLimit.body.error.code).toBe('CREDIT_LIMIT_EXCEEDED')
    expect(overLimit.body.error.details).toMatchObject({ creditLimitPaise: 3000, outstandingPaise: 1400, creditTotalPaise: 2400, availablePaise: 1600 })
    expect(stateQty(h.db, lot, 'saleable')).toBe(117)
    const zeroLimit = createCustomer(h.db, { name: 'No Credit Customer', creditLimitPaise: 0 })
    const noCredit = await postSale(h, s.cashier, {
      idempotencyKey: 'credit-no-limit',
      customerId: zeroLimit,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: 800 }],
    })
    expect(noCredit.status).toBe(409)
    expect(noCredit.body.error.code).toBe('CREDIT_NOT_ALLOWED')
    expect(ledgerBalance(h.db, cust)).toBe(1400)

    // Void permissions: cashier, pharmacist and stock clerk cannot void.
    for (const [index, session] of [s.cashier, s.pharmacist, s.stock].entries()) {
      const denied = await request(h.app).post(`/api/sales/${creditSale.body.sale.id}/void`).set(authHeaders(session)).send({ idempotencyKey: `void-denied-${index}`, reason: 'nope' })
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_voids')).toBe(0)
    expect(stateQty(h.db, lot, 'saleable')).toBe(117)

    // Owner void with reason: stock restored, cash + credit reversed, original retained, void linked.
    const voidBody = { idempotencyKey: 'void-1', reason: 'Customer cancelled the purchase' }
    const voided = await request(h.app).post(`/api/sales/${creditSale.body.sale.id}/void`).set(authHeaders(s.owner)).send(voidBody)
    expect(voided.status).toBe(200)
    expect(voided.body.sale.status).toBe('voided')
    expect(voided.body.sale.void_reason).toBe('Customer cancelled the purchase')
    expect(voided.body.sale.voided_by).toBe(userId(h.db, 'owner'))
    expect(voided.body.sale.total_paise).toBe(2400) // original total retained
    expect(voided.body.void).toMatchObject({ sale_id: creditSale.body.sale.id, void_no: 'VOID-DEMO0001', reason: 'Customer cancelled the purchase', refund_total_paise: 2400, created_by: userId(h.db, 'owner') })
    expect(voided.body.void.id).toBeTruthy()
    expect(stateQty(h.db, lot, 'saleable')).toBe(120)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale_void' AND source_id = ?", voided.body.void.id)).toBe(1)
    expect(ledgerBalance(h.db, cust)).toBe(0)
    const cashRows = h.db.prepare("SELECT * FROM cash_movements WHERE type = 'sale_void_refund'").all() as Array<Record<string, any>>
    expect(cashRows).toHaveLength(1)
    expect(cashRows[0]).toMatchObject({ amount_paise: -1000, reference_type: 'sale_void', reference_id: voided.body.void.id })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.voided' AND entity_id = ?", creditSale.body.sale.id)).toBe(1)
    expect(voided.body.auditEvents.map((e: { action: string }) => e.action)).toEqual(['sale.posted', 'sale.voided'])

    // Idempotent retry returns the stored body and adds no movements or money.
    const retry = await request(h.app).post(`/api/sales/${creditSale.body.sale.id}/void`).set(authHeaders(s.owner)).send(voidBody)
    expect(retry.status).toBe(200)
    expect(retry.body).toEqual(voided.body)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale_void'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_void_refund'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.voided'")).toBe(1)

    // Different key on an already-voided sale → conflict; missing reason → validation error.
    const again = await request(h.app).post(`/api/sales/${creditSale.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-2', reason: 'again' })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('ALREADY_VOIDED')
    const noReason = await request(h.app).post(`/api/sales/${creditSale.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-3', reason: '' })
    expect(noReason.status).toBe(400)

    // Credit limit is freed by the void and the restored stock can be sold again.
    const afterVoid = await postSale(h, s.cashier, {
      idempotencyKey: 'credit-sale-after-void',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'credit', amountPaise: 2400 }],
    })
    expect(afterVoid.status).toBe(200)
    expect(afterVoid.body.sale.invoice_no).toBe('DEMO0002')
    expect(ledgerBalance(h.db, cust)).toBe(2400)

    // A sale with a return cannot be voided; the return must be handled instead.
    const returnReq = await request(h.app)
      .post(`/api/sales/${afterVoid.body.sale.id}/returns`)
      .set(authHeaders(s.cashier))
      .send({ idempotencyKey: 'void-return-1', items: [{ saleLineId: afterVoid.body.lines[0].id, qtyBase: 1 }], reason: 'Damaged', refundMode: 'cash' })
    expect(returnReq.status).toBe(200)
    const hasReturns = await request(h.app).post(`/api/sales/${afterVoid.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-has-returns', reason: 'try void' })
    expect(hasReturns.status).toBe(409)
    expect(hasReturns.body.error.code).toBe('HAS_RETURNS')
    expect(hasReturns.body.error.details).toMatchObject({ returnCount: 1 })
    expect((await request(h.app).post('/api/sales/not-a-sale/void').set(authHeaders(s.owner)).send({ idempotencyKey: 'void-missing', reason: 'x' })).status).toBe(404)
  })

  it('requires an open shift for a cash void before any write and binds the refund to the current open shift', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const storeId = firstStoreId(h.db)
    const sale = await postSale(h, s.cashier, {
      idempotencyKey: 'void-shift-sale',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 2400, tenderedPaise: 2500 }],
    })
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id
    const seedShiftId = openShiftId(h.db)

    // Close the only open shift: a cash void must be refused with 409 NO_OPEN_SHIFT and zero side effects.
    h.db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE id = ?").run('2026-12-22T09:10:00.000Z', seedShiftId)
    const snapshot = () => ({
      cash: count(h.db, 'SELECT COUNT(*) FROM cash_movements'),
      voidCash: count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_void_refund'"),
      voidRows: count(h.db, 'SELECT COUNT(*) FROM sale_voids'),
      voidMoves: count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale_void'"),
      saleable: stateQty(h.db, lotId, 'saleable'),
      audit: count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.voided'"),
      ledger: count(h.db, 'SELECT COUNT(*) FROM ledger_entries'),
      idem: count(h.db, "SELECT COUNT(*) FROM idempotency_keys WHERE key = 'void-shift-key'"),
      status: (h.db.prepare('SELECT status FROM sales WHERE id = ?').get(saleId) as { status: string }).status,
    })
    const before = snapshot()
    expect(before.saleable).toBe(117)
    expect(before.cash).toBe(1) // the original cash sale on the now-closed shift

    const rejected = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-shift-key', reason: 'Refund cash' })
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(rejected.body.error.details).toMatchObject({ saleId, invoiceNo: 'DEMO0001', cashRefundPaise: 2400 })
    // Nothing committed: no orphan cash row, void, stock restore, audit or idempotency record.
    expect(snapshot()).toEqual(before)

    // Open a new shift (owned by the cashier); the owner's void now attaches the refund to that open shift.
    const newShiftId = 'shift-void-open'
    h.db
      .prepare("INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise) VALUES (?, ?, 'open', ?, ?, 100000)")
      .run(newShiftId, storeId, userId(h.db, 'cashier'), '2026-12-22T09:15:00.000Z')
    const voided = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-shift-key', reason: 'Refund cash' })
    expect(voided.status).toBe(200)
    expect(voided.body.sale.status).toBe('voided')
    expect(voided.body.void).toMatchObject({ void_no: 'VOID-DEMO0001', refund_total_paise: 2400 })
    expect(stateQty(h.db, lotId, 'saleable')).toBe(120)
    const refundRows = h.db.prepare("SELECT * FROM cash_movements WHERE type = 'sale_void_refund'").all() as Array<Record<string, any>>
    expect(refundRows).toHaveLength(1)
    expect(refundRows[0]).toMatchObject({ amount_paise: -2400, shift_id: newShiftId, reference_type: 'sale_void', reference_id: voided.body.void.id })
    // Cash rows never carry a NULL shift; the original cash sale remains on the (now-closed) seed shift.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements WHERE shift_id IS NULL')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(1)

    // Idempotent replay still returns the stored body after the shift is closed again: no new cash row.
    h.db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE id = ?").run('2026-12-22T09:20:00.000Z', newShiftId)
    const replay = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'void-shift-key', reason: 'Refund cash' })
    expect(replay.status).toBe(200)
    expect(replay.body).toEqual(voided.body)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_void_refund'")).toBe(1)
  })
})

describe('POS-07/SYS-12 receipts and reprints', () => {
  it('renders self-contained A4/thermal/json receipts, logs print/reprint and never re-deducts stock', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner', 'stock'])
    const para = para80(h.db)
    const posted = await postSale(h, s.cashier, {
      idempotencyKey: 'receipt-sale',
      customer: { name: 'Synthetic Buyer', gstin: '27ABCDE1234F1Z5', stateCode: '27', customerType: 'business', phone: '9000000100' },
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 2400, tenderedPaise: 2500 }],
    })
    expect(posted.status).toBe(200)
    const saleId = posted.body.sale.id
    const movementsBefore = count(h.db, 'SELECT COUNT(*) FROM stock_movements')
    const auditBefore = count(h.db, 'SELECT COUNT(*) FROM audit_events')

    // JSON receipt: all required fields. JSON is a data read and does not log a print attempt.
    const json = await request(h.app).get(`/api/sales/${saleId}/receipt?format=json`).set(authHeaders(s.cashier))
    expect(json.status).toBe(200)
    expect(json.body).toMatchObject({ format: 'json', reprintCount: 0, printEventId: null })
    const r = json.body.receipt
    expect(r.invoice).toMatchObject({ no: 'DEMO0001', status: 'posted', businessDate: '2026-12-22', totalPaise: 2400, taxablePaise: 2143, cgstPaise: 129, sgstPaise: 128, igstPaise: 0 })
    expect(r.seller).toMatchObject({ name: 'Demo Chemist & Wellness', gstin: '27ABCDE1234F1Z5', drugLicenceNo: 'MH-DEMO-2026-001' })
    expect(r.customer).toMatchObject({ name: 'Synthetic Buyer', gstin: '27ABCDE1234F1Z5' })
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0]).toMatchObject({
      name: 'Test Para 80',
      hsn: '30049099',
      batchNo: 'TEST-PARA-80-A',
      expiry: '2027-02-28',
      qtyUnits: 3,
      unitCode: 'tablet',
      unitPricePaise: 800,
      grossPaise: 2400,
      taxablePaise: 2143,
      cgstPaise: 129,
      sgstPaise: 128,
      totalPaise: 2400,
    })
    expect(r.tenders).toEqual([expect.objectContaining({ mode: 'cash', amountPaise: 2400, tenderedPaise: 2500, changePaise: 100, status: 'confirmed' })])
    expect(r.changePaise).toBe(100)
    expect(r.settlement).toMatchObject({ cashPaise: 2400, pendingPaise: 0, creditPaise: 0 })
    expect(r.notes).toMatchObject({ rx: null, h1: null, voided: false })
    expect(r.reprint).toBe(false)
    expect(count(h.db, 'SELECT COUNT(*) FROM print_events')).toBe(0)

    // A4 HTML: self-contained, print-ready, contains shop/invoice/tax/lot/tender details.
    const a4 = await request(h.app).get(`/api/sales/${saleId}/receipt?format=a4`).set(authHeaders(s.cashier))
    expect(a4.status).toBe(200)
    expect(a4.headers['content-type']).toContain('text/html')
    const a4Html = a4.text
    expect(a4Html).toContain('<!doctype html>')
    expect(a4Html).toContain('@page')
    expect(a4Html).toContain('Demo Chemist &amp; Wellness')
    expect(a4Html).toContain('DEMO0001')
    expect(a4Html).toContain('Test Para 80')
    expect(a4Html).toContain('TEST-PARA-80-A')
    expect(a4Html).toContain('30049099')
    expect(a4Html).toContain('CGST')
    expect(a4Html).toContain('SGST')
    expect(a4Html).toContain('Synthetic Buyer')
    expect(a4Html).toContain('GSTIN: 27ABCDE1234F1Z5')
    expect(a4Html).toContain('₹25.00')
    expect(a4Html).toContain('Change returned')
    expect(a4Html).toContain('₹1.00')
    expect(a4Html).not.toMatch(/<script/i)
    expect(a4Html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/i)
    expect(a4Html).not.toContain('Reprint #')
    expect(a4Html).not.toContain('<span class="tag">Reprint</span>')

    // 58mm thermal receipt.
    const thermal = await request(h.app).get(`/api/sales/${saleId}/receipt?format=thermal&width=58mm`).set(authHeaders(s.cashier))
    expect(thermal.status).toBe(200)
    expect(thermal.headers['content-type']).toContain('text/html')
    expect(thermal.text).toContain('58mm')
    expect(thermal.text).toContain('Demo Chemist')
    const printRows = h.db.prepare('SELECT * FROM print_events ORDER BY created_at, rowid').all() as Array<Record<string, any>>
    expect(printRows.map((p) => [p.action, p.format])).toEqual([
      ['print', 'a4'],
      ['print', 'thermal'],
    ])
    expect(printRows[0]).toMatchObject({ sale_id: saleId, kind: 'receipt', actor_user_id: userId(h.db, 'cashier') })
    // print_events is append-only audit evidence (migration v4): reprints append rows, edits/deletes are rejected.
    expect(() => h.db.prepare("UPDATE print_events SET action = 'tampered' WHERE id = ?").run(printRows[0].id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM print_events WHERE id = ?').run(printRows[0].id)).toThrow(/append-only/)

    // Reprint logs action=reprint and returns the same invoice, original totals and no stock deduction.
    const reprint = await request(h.app).post(`/api/sales/${saleId}/reprint`).set(authHeaders(s.cashier)).send({ format: 'thermal', note: 'Printer was out of paper' })
    expect(reprint.status).toBe(200)
    expect(reprint.body).toMatchObject({ format: 'thermal', width: '80mm', reprintCount: 2 })
    expect(reprint.body.html).toContain('Reprint')
    expect(reprint.body.html).toContain('DEMO0001')
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements')).toBe(movementsBefore)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(117)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    const reprintRows = h.db.prepare("SELECT * FROM print_events WHERE action = 'reprint'").all() as Array<Record<string, any>>
    expect(reprintRows).toHaveLength(1)
    expect(reprintRows[0]).toMatchObject({ format: 'thermal', note: 'Printer was out of paper', actor_user_id: userId(h.db, 'cashier') })

    // JSON reprint flags reprint=true and increments the count without touching audit/inventory.
    const jsonReprint = await request(h.app).post(`/api/sales/${saleId}/reprint`).set(authHeaders(s.cashier)).send({ format: 'json' })
    expect(jsonReprint.status).toBe(200)
    expect(jsonReprint.body.receipt.reprint).toBe(true)
    expect(jsonReprint.body.receipt.reprintCount).toBe(3)
    expect(jsonReprint.body.receipt.invoice.no).toBe('DEMO0001')
    expect(count(h.db, 'SELECT COUNT(*) FROM audit_events')).toBe(auditBefore)

    // Permissions: stock clerk cannot print a receipt/reprint; no session is 401.
    expect((await request(h.app).get(`/api/sales/${saleId}/receipt?format=json`).set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).post(`/api/sales/${saleId}/reprint`).set(authHeaders(s.stock)).send({ format: 'json' })).status).toBe(403)
    expect((await request(h.app).get(`/api/sales/${saleId}/receipt?format=json`)).status).toBe(401)
    // Invalid format / width rejected.
    expect((await request(h.app).get(`/api/sales/${saleId}/receipt?format=xml`).set(authHeaders(s.cashier))).status).toBe(400)
    expect((await request(h.app).get(`/api/sales/${saleId}/receipt?format=thermal&width=100mm`).set(authHeaders(s.cashier))).status).toBe(400)

    // HTML output escapes customer-controlled text (no stored XSS in receipts).
    const xss = await postSale(h, s.cashier, {
      idempotencyKey: 'receipt-xss',
      customer: { name: '<script>alert("x")</script>', phone: '9000000101' },
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    expect(xss.status).toBe(200)
    const xssHtml = await request(h.app).get(`/api/sales/${xss.body.sale.id}/receipt?format=a4`).set(authHeaders(s.cashier))
    expect(xssHtml.status).toBe(200)
    expect(xssHtml.text).not.toContain('<script>alert')
    expect(xssHtml.text).toContain('&lt;script&gt;')

    // Voided invoice still reprints the original number and carries a VOIDED marker.
    const voided = await request(h.app).post(`/api/sales/${saleId}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'receipt-void', reason: 'Billing error' })
    expect(voided.status).toBe(200)
    const voidReceipt = await request(h.app).get(`/api/sales/${saleId}/receipt?format=json`).set(authHeaders(s.cashier))
    expect(voidReceipt.body.receipt.notes.voided).toBe(true)
    expect(voidReceipt.body.receipt.invoice.no).toBe('DEMO0001')
    const voidHtml = await request(h.app).get(`/api/sales/${saleId}/receipt?format=a4`).set(authHeaders(s.cashier))
    expect(voidHtml.text).toContain('Voided')
  })
})

describe('POS-02 hold, resume, cancel and post sale drafts', () => {
  it('holds carts without reserving stock, preserves labels/order, revalidates at commit and posts once', async () => {
    const h = harness()
    const s = await sessions(h, ['accountant', 'cashier', 'stock'])
    const para = para80(h.db)
    const pid = para.productId
    const stockBefore = stateQty(h.db, para.lotIds[0], 'saleable')

    // Hold two independent carts: stock and movements are untouched.
    const hold1 = await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({
      label: 'Counter hold 1',
      customer: { name: 'Draft Customer', phone: '9000000111' },
      payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 3 }], notes: 'hold one' },
    })
    expect(hold1.status).toBe(200)
    expect(hold1.body).toMatchObject({ label: 'Counter hold 1', status: 'held', version: 1, sale_id: null })
    expect(hold1.body.payload).toEqual({ items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 3 }], notes: 'hold one' })
    expect(hold1.body.customer).toMatchObject({ name: 'Draft Customer', phone: '9000000111' })
    const hold2 = await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({
      label: 'Counter hold 2',
      payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 2 }] },
    })
    expect(hold2.status).toBe(200)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(stockBefore)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale'")).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)

    const list = await request(h.app).get('/api/sale-drafts?status=held').set(authHeaders(s.cashier))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect(list.body.items.map((d: { label: string }) => d.label).sort()).toEqual(['Counter hold 1', 'Counter hold 2'])
    expect((await request(h.app).get(`/api/sale-drafts/${hold1.body.id}`).set(authHeaders(s.cashier))).body.label).toBe('Counter hold 1')

    // PATCH updates label + payload; payload replacement merges with stored payload, version bumps.
    const patched = await request(h.app).patch(`/api/sale-drafts/${hold1.body.id}`).set(authHeaders(s.cashier)).send({
      label: 'Counter hold 1 edited',
      payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 4 }] },
    })
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({ label: 'Counter hold 1 edited', version: 2 })
    expect(patched.body.payload.items).toEqual([{ productId: pid, unitCode: 'tablet', qtyUnits: 4 }])
    expect(patched.body.payload.notes).toBe('hold one')
    expect(patched.body.customer.name).toBe('Draft Customer')

    // Post the draft: tenders can be supplied at finalization; draft becomes posted with the linked sale.
    const postBody = { idempotencyKey: 'draft-post-1', payload: { tenders: [{ mode: 'cash', amountPaise: 3200, tenderedPaise: 3500 }] } }
    const posted = await request(h.app).post(`/api/sale-drafts/${hold1.body.id}/post`).set(authHeaders(s.cashier)).send(postBody)
    expect(posted.status).toBe(200)
    expect(posted.body.sale).toMatchObject({ source_draft_id: hold1.body.id, total_paise: 3200, customer_id: null })
    expect(posted.body.sale.customerSnapshot).toMatchObject({ name: 'Draft Customer' })
    expect(posted.body.tenders[0]).toMatchObject({ amount_paise: 3200, tendered_paise: 3500, change_paise: 300 })
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(stockBefore - 4)
    const draftAfter = await request(h.app).get(`/api/sale-drafts/${hold1.body.id}`).set(authHeaders(s.cashier))
    expect(draftAfter.body).toMatchObject({ status: 'posted', sale_id: posted.body.sale.id })
    expect(draftAfter.body.version).toBe(3)

    // Retry the same post key: same body, one sale, no extra stock deduction; a new key conflicts.
    const retry = await request(h.app).post(`/api/sale-drafts/${hold1.body.id}/post`).set(authHeaders(s.cashier)).send(postBody)
    expect(retry.status).toBe(200)
    expect(retry.body).toEqual(posted.body)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(stockBefore - 4)
    const differentKey = await request(h.app).post(`/api/sale-drafts/${hold1.body.id}/post`).set(authHeaders(s.cashier)).send({ idempotencyKey: 'draft-post-other', payload: { tenders: [{ mode: 'cash', amountPaise: 3200 }] } })
    expect(differentKey.status).toBe(409)
    expect(differentKey.body.error.code).toBe('DRAFT_ALREADY_POSTED')
    const editPosted = await request(h.app).patch(`/api/sale-drafts/${hold1.body.id}`).set(authHeaders(s.cashier)).send({ label: 'late edit' })
    expect(editPosted.status).toBe(409)
    expect(editPosted.body.error.code).toBe('DRAFT_NOT_EDITABLE')

    // Cancel draft 2: idempotent; a cancelled draft cannot be edited or posted.
    const cancelled = await request(h.app).post(`/api/sale-drafts/${hold2.body.id}/cancel`).set(authHeaders(s.cashier)).send({})
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.status).toBe('cancelled')
    expect((await request(h.app).post(`/api/sale-drafts/${hold2.body.id}/cancel`).set(authHeaders(s.cashier)).send({})).body.status).toBe('cancelled')
    const postCancelled = await request(h.app).post(`/api/sale-drafts/${hold2.body.id}/post`).set(authHeaders(s.cashier)).send({ idempotencyKey: 'draft-post-cancelled', payload: { tenders: [{ mode: 'cash', amountPaise: 1600 }] } })
    expect(postCancelled.status).toBe(409)
    expect(postCancelled.body.error.code).toBe('DRAFT_CANCELLED')
    expect((await request(h.app).patch(`/api/sale-drafts/${hold2.body.id}`).set(authHeaders(s.cashier)).send({ label: 'x' })).status).toBe(409)

    // Posting without tenders fails validation after merge; the draft stays held and can then post.
    const hold3 = await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({
      label: 'Needs tender',
      payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }] },
    })
    const noTender = await request(h.app).post(`/api/sale-drafts/${hold3.body.id}/post`).set(authHeaders(s.cashier)).send({ idempotencyKey: 'draft-post-no-tender' })
    expect(noTender.status).toBe(400)
    expect(noTender.body.error.code).toBe('VALIDATION_ERROR')
    expect((await request(h.app).get(`/api/sale-drafts/${hold3.body.id}`).set(authHeaders(s.cashier))).body.status).toBe('held')
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    const ok3 = await request(h.app).post(`/api/sale-drafts/${hold3.body.id}/post`).set(authHeaders(s.cashier)).send({ idempotencyKey: 'draft-post-3', payload: { tenders: [{ mode: 'cash', amountPaise: 800 }] } })
    expect(ok3.status).toBe(200)
    expect(ok3.body.sale.invoice_no).toBe('DEMO0002')

    // Stock revalidation at commit: hold the last unit, sell it directly, posting the draft is STOCK_CONFLICT.
    const last = createTestProduct(h.db, {
      sku: 'TEST-DRAFT-LAST',
      name: 'Test Draft Last',
      packSizeBase: 1,
      lots: [{ batch: 'DL-1', expiry: '2027-12-31', qty: 1, mrpPaise: 1000, costMicros: 500_000_000 }],
    })
    const staleDraft = await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({
      label: 'Last unit hold',
      payload: { items: [{ productId: last.productId, unitCode: 'tablet', qtyUnits: 1 }] },
    })
    expect(staleDraft.status).toBe(200)
    const direct = await postSale(h, s.cashier, { idempotencyKey: 'direct-last', items: [{ productId: last.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'cash', amountPaise: 1000 }] })
    expect(direct.status).toBe(200)
    const stalePost = await request(h.app).post(`/api/sale-drafts/${staleDraft.body.id}/post`).set(authHeaders(s.cashier)).send({
      idempotencyKey: 'draft-post-stale',
      payload: { tenders: [{ mode: 'cash', amountPaise: 1000 }] },
    })
    expect(stalePost.status).toBe(409)
    expect(stalePost.body.error.code).toBe('STOCK_CONFLICT')
    expect((await request(h.app).get(`/api/sale-drafts/${staleDraft.body.id}`).set(authHeaders(s.cashier))).body.status).toBe('held')
    expect(stateQty(h.db, last.lotIds[0], 'saleable')).toBe(0)

    // Price revalidation at commit: hold an explicit price, then lower the lot MRP below it.
    const priceDraft = await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({
      label: 'Priced hold',
      payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 3, unitPricePaise: 800 }] },
    })
    h.db.prepare('UPDATE lots SET mrp_paise = 6000 WHERE id = ?').run(para.lotIds[0])
    const stalePrice = await request(h.app).post(`/api/sale-drafts/${priceDraft.body.id}/post`).set(authHeaders(s.cashier)).send({
      idempotencyKey: 'draft-post-price',
      payload: { tenders: [{ mode: 'cash', amountPaise: 2400 }] },
    })
    expect(stalePrice.status).toBe(400)
    expect(stalePrice.body.error.code).toBe('PRICE_ABOVE_MRP')
    expect(stalePrice.body.error.details).toMatchObject({ unitPricePaise: 800, unitMrpPaise: 600 })

    // Permissions: only sale.create holders can hold; stock clerk/accountant are refused.
    expect((await request(h.app).post('/api/sale-drafts').set(authHeaders(s.stock)).send({ payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }] } })).status).toBe(403)
    expect((await request(h.app).post('/api/sale-drafts').set(authHeaders(s.accountant)).send({ payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }] } })).status).toBe(403)
    // Invalid draft payloads are rejected up front; unknown draft ids are 404.
    expect((await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({ payload: { items: [] } })).status).toBe(400)
    expect((await request(h.app).get('/api/sale-drafts/nope').set(authHeaders(s.cashier))).status).toBe(404)

    // DELETE alias cancels a held draft.
    const temp = await request(h.app).post('/api/sale-drafts').set(authHeaders(s.cashier)).send({ payload: { items: [{ productId: pid, unitCode: 'tablet', qtyUnits: 1 }] } })
    const deleted = await request(h.app).delete(`/api/sale-drafts/${temp.body.id}`).set(authHeaders(s.cashier)).send({})
    expect(deleted.status).toBe(200)
    expect(deleted.body.status).toBe('cancelled')
  })
})
