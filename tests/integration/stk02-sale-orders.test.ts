import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { countRows, productBySku, stateQty } from './staff-orders-fixtures'
import { addLot, storeIdOf } from './ops-fixtures'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

let h: TestHarness
let owner: Awaited<ReturnType<typeof login>>
let pharmacist: Awaited<ReturnType<typeof login>>
let cashier: Awaited<ReturnType<typeof login>>
let stock: Awaited<ReturnType<typeof login>>
let accountant: Awaited<ReturnType<typeof login>>
type Session = Awaited<ReturnType<typeof login>>

const COMPANY = 'Demo Labs Pvt Ltd (synthetic)'
const BIZ_FROM = '2026-12-01'
const BIZ_TO = '2026-12-31'
const CUSTOMER_NAME = 'Synthetic STK02 Stockist'

const VITC = () => productBySku(h, 'DEMO-VITC-500').id
const SYRUP = () => productBySku(h, 'DEMO-SYRUP-100').id
const VC_A = () => (h.db.prepare("SELECT id FROM lots WHERE batch_no = 'VC-A' LIMIT 1").get() as { id: string }).id
const SY_A = () => (h.db.prepare("SELECT id FROM lots WHERE batch_no = 'SY-A' LIMIT 1").get() as { id: string }).id
const VC_B = () => (h.db.prepare("SELECT id FROM lots WHERE batch_no = 'VC-B' LIMIT 1").get() as { id: string }).id
const VC_C = () => (h.db.prepare("SELECT id FROM lots WHERE batch_no = 'VC-C' LIMIT 1").get() as { id: string }).id

beforeEach(async () => {
  h = makeHarness()
  owner = await login(h.app, ...DEMO.owner)
  pharmacist = await login(h.app, ...DEMO.pharmacist)
  cashier = await login(h.app, ...DEMO.cashier)
  stock = await login(h.app, ...DEMO.stock)
  accountant = await login(h.app, ...DEMO.accountant)
})
afterEach(() => h.close())

function as(session: Session) {
  return {
    get: (url: string) => request(h.app).get(url).set(authHeaders(session)),
    post: (url: string, body: Record<string, unknown> = {}) => request(h.app).post(url).set(authHeaders(session)).send(body),
    patch: (url: string, body: Record<string, unknown> = {}) => request(h.app).patch(url).set(authHeaders(session)).send(body),
    put: (url: string, body: Record<string, unknown> = {}) => request(h.app).put(url).set(authHeaders(session)).send(body),
  }
}

async function setupWholesale(opts: { vitcRate?: number; syrupRate?: number } = {}) {
  const policy = await as(owner).put('/api/wholesale/settings', { schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23', attestation: true })
  expect(policy.status).toBe(200)
  const r1 = await as(owner).post('/api/wholesale/price-rules', { code: 'STK02-VITC', name: 'VITC company PTR (pack)', basis: 'ptr', company: COMPANY, rateUnitCode: 'pack', ratePaise: opts.vitcRate ?? 3300, effectiveFrom: BIZ_FROM, effectiveTo: BIZ_TO, priority: 10 })
  expect(r1.status, JSON.stringify(r1.body)).toBe(200)
  const r2 = await as(owner).post('/api/wholesale/price-rules', { code: 'STK02-SYRUP', name: 'SYRUP company PTR (box)', basis: 'ptr', company: COMPANY, rateUnitCode: 'box', ratePaise: opts.syrupRate ?? 3700, effectiveFrom: BIZ_FROM, effectiveTo: BIZ_TO, priority: 10 })
  expect(r2.status, JSON.stringify(r2.body)).toBe(200)
  const s1 = await as(owner).post('/api/wholesale/schemes', { code: 'STK02-PACK10+1', name: 'VITC 10 paid + 1 free pack', productId: VITC(), applyUnitCode: 'pack', paidQtyUnits: 10, freeQtyUnits: 1, effectiveFrom: BIZ_FROM, effectiveTo: BIZ_TO, priority: 10 })
  expect(s1.status, JSON.stringify(s1.body)).toBe(200)
  const s2 = await as(owner).post('/api/wholesale/schemes', { code: 'STK02-BOX1+1', name: 'SYRUP 1 paid + 1 free box', productId: SYRUP(), applyUnitCode: 'box', paidQtyUnits: 1, freeQtyUnits: 1, effectiveFrom: BIZ_FROM, effectiveTo: BIZ_TO, priority: 10 })
  expect(s2.status, JSON.stringify(s2.body)).toBe(200)
  const c = await as(cashier).post('/api/customers', { name: CUSTOMER_NAME, phone: '9000000501', type: 'business', customerCategory: 'Stockist', stateCode: '27', creditLimitPaise: 5000000 })
  expect(c.status).toBe(200)
  return { customerId: c.body.id as string, vitcSchemeId: s1.body.id as string, syrupSchemeId: s2.body.id as string, vitcRuleId: r1.body.id as string, syrupRuleId: r2.body.id as string }
}

interface OrderInput {
  customerId: string
  vitcSchemeId: string
  syrupSchemeId: string
  vitcQty?: number
  vitcFree?: number
  syrupQty?: number
  syrupFree?: number
  overrides?: Record<string, unknown>
}

function orderBody(o: OrderInput): Record<string, unknown> {
  return {
    idempotencyKey: 'stk02-order-create-1',
    customerId: o.customerId,
    source: 'phone',
    sourceReference: 'WA-2026-1201-01',
    requestedDate: '2026-12-22',
    expiresOn: '2026-12-31',
    reference: 'PO-STK02-001',
    deliveryType: 'delivery',
    deliveryNote: 'Delivery gate 2 — synthetic stockist',
    notes: 'Synthetic STK-02 order; no consent inferred from the phone message',
    items: [
      { productId: VITC(), unitCode: 'pack', qtyUnits: o.vitcQty ?? 15, tradeSchemeId: o.vitcSchemeId, freeQtyUnits: o.vitcFree ?? 1 },
      { productId: SYRUP(), unitCode: 'box', qtyUnits: o.syrupQty ?? 1, tradeSchemeId: o.syrupSchemeId, freeQtyUnits: o.syrupFree ?? 1 },
    ],
    ...(o.overrides ?? {}),
  }
}

describe('STK-02 B2B sale orders — 2-product paid/free order, partial challans + invoices, shortage, price change, completion and reconciliation', () => {
  it('runs the full outbound journey with reservations, immutable challans, partial invoices, price revalidation, shortage recovery, completion and linked reversal', async () => {
    const setup = await setupWholesale()
    // Opening stock: VC-A 150 + an extra later-expiry lot VC-B 50 = 200 saleable (order quote covers 160).
    addLot(h, { productId: VITC(), batchNo: 'VC-B', expiryDate: '2027-12-31', qtyBase: 50, costPaisePerBase: 300, mrpPaise: 5000 })
    const body = orderBody(setup)

    // ── Create draft (idempotent) with STK-01 paid/free pricing snapshot ──
    const created = await as(cashier).post('/api/sale-orders', body)
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const orderId = created.body.order.id as string
    expect(created.body.order).toMatchObject({ orderNo: 'SO-0001', status: 'draft', source: 'phone', sourceReference: 'WA-2026-1201-01', reference: 'PO-STK02-001', requestedDate: '2026-12-22', expiresOn: '2026-12-31', deliveryType: 'delivery', saleMode: 'wholesale', wholesalePolicy: 'zero_value_free_supply', wholesalePolicyReference: 'SYNTH-ACCT-2026-12-23' })
    expect(created.body.lines).toHaveLength(2)
    const vLine = created.body.lines.find((l: any) => l.productId === VITC())
    const sLine = created.body.lines.find((l: any) => l.productId === SYRUP())
    expect(vLine).toMatchObject({ orderedPaidUnits: 15, orderedFreeUnits: 1, orderedPaidBase: 150, orderedFreeBase: 10, orderedTotalBase: 160, unitPricePaise: 3300, priceBasis: 'ptr', priceRuleCode: 'STK02-VITC', tradeSchemeCode: 'STK02-PACK10+1', schemeGstPolicy: 'zero_value_free_supply' })
    expect(sLine).toMatchObject({ orderedPaidUnits: 1, orderedFreeUnits: 1, orderedPaidBase: 12, orderedFreeBase: 12, orderedTotalBase: 24, unitPricePaise: 3700, priceBasis: 'ptr', priceRuleCode: 'STK02-SYRUP', tradeSchemeCode: 'STK02-BOX1+1' })
    const expectedQuote = await as(cashier).post('/api/sales/quote', { saleMode: 'wholesale', customerId: setup.customerId, items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 15, tradeSchemeId: setup.vitcSchemeId, freeQtyUnits: 1 }, { productId: SYRUP(), unitCode: 'box', qtyUnits: 1, tradeSchemeId: setup.syrupSchemeId, freeQtyUnits: 1 }] })
    expect(expectedQuote.status).toBe(200)
    expect(created.body.order.totalPaise).toBe(expectedQuote.body.totals.totalPaise)

    // Idempotent replay returns the same order, no duplicate.
    const replay = await as(cashier).post('/api/sale-orders', body)
    expect(replay.status).toBe(200)
    expect(replay.body.order.id).toBe(orderId)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_orders')).toBe(1)
    // Same key with a changed payload is an explicit conflict.
    const conflictKey = await as(cashier).post('/api/sale-orders', { ...body, reference: 'DIFFERENT' })
    expect(conflictKey.status).toBe(409)
    expect(conflictKey.body.error.code).toBe('IDEMPOTENCY_CONFLICT')

    // Draft edit / hold / resume; only draft is editable.
    const edited = await as(cashier).patch(`/api/sale-orders/${orderId}`, { notes: 'Edited draft note (keyboard)' })
    expect(edited.status).toBe(200)
    expect(edited.body.order.notes).toBe('Edited draft note (keyboard)')
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/hold`)).body.order.status).toBe('on_hold')
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/resume`)).body.order.status).toBe('draft')
    // Invoicing / challenging a draft is refused with guidance.
    const draftPreview = await as(cashier).post(`/api/sale-orders/${orderId}/invoice-preview`, {})
    expect(draftPreview.status).toBe(409)
    expect(draftPreview.body.error.code).toBe('ORDER_NOT_CONFIRMED')
    const draftChallan = await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'draft-dc' })
    expect(draftChallan.status).toBe(409)
    expect(draftChallan.body.error.code).toBe('ORDER_NOT_CONFIRMED')

    // Confirm → confirmed; idempotent reconfirm; locked for edits.
    const confirmed = await as(cashier).post(`/api/sale-orders/${orderId}/confirm`)
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.order.status).toBe('confirmed')
    expect(confirmed.body.order.confirmedAt).toBeTruthy()
    // Draft edits may replace line rows; take the confirmed order's current line ids for later actions.
    const activeV = confirmed.body.lines.find((l: any) => l.productId === VITC())
    const activeS = confirmed.body.lines.find((l: any) => l.productId === SYRUP())
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/confirm`)).body.order.status).toBe('confirmed')
    const lockedEdit = await as(cashier).patch(`/api/sale-orders/${orderId}`, { notes: 'Should fail' })
    expect(lockedEdit.status).toBe(409)
    expect(lockedEdit.body.error.code).toBe('ORDER_LOCKED')
    // DB guards: order lines cannot be added/deleted after confirmation; no deleting orders/challans.
    expect(() => h.db.prepare("INSERT INTO sale_order_lines(id, order_id, store_id, line_no, product_id, product_snapshot_json, unit_code, unit_factor, qty_units, free_qty_units, paid_qty_base, free_qty_base, qty_base, unit_price_paise, unit_mrp_paise, gross_paise, discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, created_at, updated_at) VALUES ('x', ?, ?, 9, ?, '{}', 'pack', 10, 1, 0, 10, 0, 10, 1, 1, 1, 0, 1, 1, 1, 0, 0, 0, 1, 'x', 'x')").run(orderId, storeIdOf(h), VITC())).toThrow(/draft\/on hold/)
    expect(() => h.db.prepare('DELETE FROM sale_orders WHERE id = ?').run(orderId)).toThrow(/retained/)

    // ── Stock changes after the order: a walk-in wholesale cash sale consumes 5 paid VITC packs
    //    (50 base, FEFO from VC-A), leaving VC-A 100 + VC-B 50 = 150 saleable against the 160-base order ──
    const walkin = await as(cashier).post('/api/sales', { idempotencyKey: 'stk02-walkin-1', saleMode: 'wholesale', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 5 }], tenders: [{ mode: 'cash', amountPaise: 16500 }] })
    expect(walkin.status, JSON.stringify(walkin.body)).toBe(200)
    expect(walkin.body.sale.total_paise).toBe(16500)
    expect(stateQty(h, VC_A(), 'saleable')).toBe(100)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(50)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1)

    // ── Partial reservation with shortage: VITC 10+1 packs (110 base) & SYRUP 1+1 box (24 base);
    //    the remaining VITC 5 paid packs (50 base) stay unreserved/short (only 40 saleable remain) ──
    const stockBefore = { vitcSaleable: stateQty(h, VC_A(), 'saleable'), vitcReserved: stateQty(h, VC_A(), 'reserved'), syrupSaleable: stateQty(h, SY_A(), 'saleable'), syrupReserved: stateQty(h, SY_A(), 'reserved') }
    expect(stockBefore).toEqual({ vitcSaleable: 100, vitcReserved: 0, syrupSaleable: 24, syrupReserved: 0 })
    const reservePartial = await as(cashier).post(`/api/sale-orders/${orderId}/reserve`, { items: [{ orderLineId: activeV.id, qtyUnits: 10, freeQtyUnits: 1 }, { orderLineId: activeS.id, qtyUnits: 1, freeQtyUnits: 1 }] })
    expect(reservePartial.status, JSON.stringify(reservePartial.body)).toBe(200)
    expect(reservePartial.body.reserve).toMatchObject({ requestedBase: 134, reservedBase: 134, shortageBase: 0 })
    // FEFO picks VC-A 100 + VC-B 10 for the 110-base VITC hold.
    expect(stateQty(h, VC_A(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_A(), 'reserved')).toBe(100)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(40)
    expect(stateQty(h, VC_B(), 'reserved')).toBe(10)
    expect(stateQty(h, SY_A(), 'saleable')).toBe(0)
    expect(stateQty(h, SY_A(), 'reserved')).toBe(24)
    const afterReserve = await as(cashier).get(`/api/sale-orders/${orderId}`)
    expect(afterReserve.body.outstanding).toMatchObject({ paidBase: 162, freeBase: 22, totalBase: 184, reservedBase: 134, shortageBase: 50 })
    expect(afterReserve.body.lines.find((l: any) => l.productId === VITC())).toMatchObject({ reservedBase: 110, shortageBase: 50, remainingPaidBase: 150, remainingFreeBase: 10 })
    expect(afterReserve.body.reservations).toHaveLength(3) // VITC 110 across VC-A 100 + VC-B 10, SYRUP 24 on SY-A
    expect(countRows(h, "SELECT COUNT(*) FROM reservations WHERE source_type = 'sale_order' AND source_id = ? AND status = 'active'", orderId)).toBe(3)

    // Full reservation request without allowPartial fails atomically and keeps the prior holds.
    const reserveTooMuch = await as(cashier).post(`/api/sale-orders/${orderId}/reserve`, {})
    expect(reserveTooMuch.status).toBe(409)
    expect(reserveTooMuch.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(reserveTooMuch.body.error.details).toMatchObject({ requestedBase: 184, reservedBase: 174, shortageBase: 10 })
    expect(stateQty(h, VC_A(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_A(), 'reserved')).toBe(100)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(40)
    expect(stateQty(h, VC_B(), 'reserved')).toBe(10)
    expect(stateQty(h, SY_A(), 'reserved')).toBe(24)

    // ── Delivery challan 1 for the picked VITC 10+1 & SYRUP 1+1: delivery document only ──
    const movementCountBefore = countRows(h, 'SELECT COUNT(*) FROM stock_movements')
    const ledgerBefore = countRows(h, 'SELECT COUNT(*) FROM ledger_entries')
    const cashBefore = countRows(h, 'SELECT COUNT(*) FROM cash_movements')
    const dc1 = await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'stk02-dc-1', items: [{ orderLineId: activeV.id, qtyUnits: 10, freeQtyUnits: 1 }, { orderLineId: activeS.id, qtyUnits: 1, freeQtyUnits: 1 }], receivedBy: 'Synthetic Receiver', vehicleRef: 'MH-12-AB-0000' })
    expect(dc1.status, JSON.stringify(dc1.body)).toBe(200)
    const dc1Id = dc1.body.challan.challan.id as string
    expect(dc1.body.challan.challan).toMatchObject({ challanNo: 'DC-0001', status: 'issued', orderNo: 'SO-0001', isTaxInvoice: false, documentLabel: 'DELIVERY CHALLAN — NOT A TAX INVOICE', stockEffect: expect.stringContaining('none') })
    expect(dc1.body.challan.challan.summary).toMatchObject({ totalQtyBase: 134, paidQtyBase: 112, freeQtyBase: 22, invoicedQtyBase: 0 })
    expect(dc1.body.challan.challan.lines).toHaveLength(2)
    expect(dc1.body.challan.challan.lines.find((l: any) => l.productId === VITC()).lots).toEqual(expect.arrayContaining([expect.objectContaining({ batchNo: 'VC-A', qtyBase: 100 }), expect.objectContaining({ batchNo: 'VC-B', qtyBase: 10 })]))
    expect(dc1.body.challan.challan.lines.find((l: any) => l.productId === SYRUP()).lots[0]).toMatchObject({ batchNo: 'SY-A', qtyBase: 24 })
    // No stock, cash or ledger effect at challan issue — only the reservation state already held.
    expect(stateQty(h, VC_A(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_A(), 'reserved')).toBe(100)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(40)
    expect(stateQty(h, VC_B(), 'reserved')).toBe(10)
    expect(countRows(h, 'SELECT COUNT(*) FROM ledger_entries')).toBe(ledgerBefore)
    expect(countRows(h, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashBefore)
    expect(countRows(h, 'SELECT COUNT(*) FROM stock_movements')).toBe(movementCountBefore)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1) // walk-in only; no invoice posted by the challan
    // Idempotent replay of the challan → same challan, exactly one document.
    const dc1Replay = await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'stk02-dc-1', items: [{ orderLineId: activeV.id, qtyUnits: 10, freeQtyUnits: 1 }, { orderLineId: activeS.id, qtyUnits: 1, freeQtyUnits: 1 }], receivedBy: 'Synthetic Receiver', vehicleRef: 'MH-12-AB-0000' })
    expect(dc1Replay.status).toBe(200)
    expect(dc1Replay.body.challan.challan.id).toBe(dc1Id)
    expect(countRows(h, 'SELECT COUNT(*) FROM delivery_challans')).toBe(1)
    const dc1KeyConflict = await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'stk02-dc-1', items: [{ orderLineId: activeV.id, qtyUnits: 5 }] })
    expect(dc1KeyConflict.status).toBe(409)
    expect(dc1KeyConflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    // SYS-12 print reuse: order & delivery-challan previews/print jobs/reprint with original reference.
    const orderPreview = await as(cashier).post('/api/print/preview', { documentType: 'order', documentId: orderId })
    expect(orderPreview.status, JSON.stringify(orderPreview.body)).toBe(200)
    expect(orderPreview.body.html).toContain('NOT A TAX INVOICE')
    expect(orderPreview.body.html).toContain('SO-0001')
    expect(orderPreview.body.html).toContain('STK02-VITC')
    expect(orderPreview.body.html).toContain('STK02-PACK10+1')
    expect(orderPreview.body.document.documentNo).toBe('SO-0001')
    const challanPreview = await as(cashier).post('/api/print/preview', { documentType: 'challan', documentId: dc1Id })
    expect(challanPreview.status, JSON.stringify(challanPreview.body)).toBe(200)
    expect(challanPreview.body.html).toContain('NOT A TAX INVOICE')
    expect(challanPreview.body.html).toContain('DC-0001')
    expect(challanPreview.body.html).toContain('SO-0001')
    expect(challanPreview.body.html).toContain('VC-A')
    expect(challanPreview.body.html).toContain('VC-B')
    const docsOrder = await as(cashier).get('/api/print/documents?documentType=order&q=SO-0001')
    expect(docsOrder.status).toBe(200)
    expect(docsOrder.body.items.some((i: any) => i.id === orderId && i.no === 'SO-0001')).toBe(true)
    const docsChallan = await as(cashier).get('/api/print/documents?documentType=challan&q=DC-0001')
    expect(docsChallan.status).toBe(200)
    expect(docsChallan.body.items.some((i: any) => i.id === dc1Id && i.no === 'DC-0001' && String(i.detail).includes('NOT A TAX INVOICE'))).toBe(true)
    const printJob = await as(cashier).post('/api/print/jobs', { documentType: 'challan', documentId: dc1Id, idempotencyKey: 'stk02-print-challan-1' })
    expect(printJob.status, JSON.stringify(printJob.body)).toBe(200)
    expect(printJob.body.html).toContain('DC-0001')
    expect(printJob.body.html).toContain('NOT A TAX INVOICE')
    expect(printJob.body.duplicate).toBe(false)
    const printJobReplay = await as(cashier).post('/api/print/jobs', { documentType: 'challan', documentId: dc1Id, idempotencyKey: 'stk02-print-challan-1' })
    expect(printJobReplay.body.duplicate).toBe(true)
    expect(printJobReplay.body.attempt.id).toBe(printJob.body.attempt.id)
    const reprint = await as(cashier).post('/api/print/jobs', { documentType: 'challan', documentId: dc1Id, reprintOf: printJob.body.attempt.id, reason: 'Customer copy', idempotencyKey: 'stk02-print-challan-reprint' })
    expect(reprint.status, JSON.stringify(reprint.body)).toBe(200)
    expect(reprint.body.html).toContain('DC-0001')
    expect(reprint.body.originalSnapshotMatches).toBe(true)
    // Immutability: challan lines/lots/identity cannot be edited or deleted.
    const chLineId = dc1.body.challan.challan.lines[0].id as string
    expect(() => h.db.prepare('UPDATE delivery_challan_lines SET qty_base = 1 WHERE id = ?').run(chLineId)).toThrow(/immutable/)
    expect(() => h.db.prepare('DELETE FROM delivery_challans WHERE id = ?').run(dc1Id)).toThrow(/retained/)
    expect(() => h.db.prepare("UPDATE delivery_challans SET challan_no = 'DC-9999' WHERE id = ?").run(dc1Id)).toThrow(/immutable/)
    // Over-delivery beyond remaining undelivered quantity is refused.
    const overDc = await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'stk02-dc-over', items: [{ orderLineId: activeS.id, qtyUnits: 1, freeQtyUnits: 1 }] })
    expect(overDc.status).toBe(409)
    expect(overDc.body.error.code).toBe('CHALLAN_QTY_EXCEEDED')

    // ── Reprice gate: owner changes the VITC rule rate after confirmation ──
    const ruleChange = await as(owner).patch(`/api/wholesale/price-rules/${setup.vitcRuleId}`, { ratePaise: 3500 })
    expect(ruleChange.status, JSON.stringify(ruleChange.body)).toBe(200)
    const changedPreview = await as(cashier).post(`/api/sale-orders/${orderId}/invoice-preview`, { challanId: dc1Id })
    expect(changedPreview.status, JSON.stringify(changedPreview.body)).toBe(200)
    expect(changedPreview.body.changed).toBe(true)
    expect(changedPreview.body.canPost).toBe(false)
    expect(changedPreview.body.changes[0].fields).toEqual(expect.arrayContaining(['unitPricePaise', 'ruleRatePaise']))
    const changedInvoice = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-1', challanId: dc1Id, tenders: [{ mode: 'credit', amountPaise: changedPreview.body.totals.totalPaise }] })
    expect(changedInvoice.status).toBe(409)
    expect(changedInvoice.body.error.code).toBe('ORDER_PRICE_CHANGED')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(1) // only the earlier walk-in sale; no order invoice posted
    // Explicit reprice records the new quote; preview then becomes postable.
    const repriced = await as(cashier).post(`/api/sale-orders/${orderId}/reprice`)
    expect(repriced.status, JSON.stringify(repriced.body)).toBe(200)
    expect(repriced.body.lines.find((l: any) => l.productId === VITC()).unitPricePaise).toBe(3500)
    const repricedPreview = await as(cashier).post(`/api/sale-orders/${orderId}/invoice-preview`, { challanId: dc1Id })
    expect(repricedPreview.body.changed).toBe(false)
    const total1 = repricedPreview.body.totals.totalPaise as number
    expect(total1).toBeGreaterThan(0)

    // ── Invoice 1 from challan 1: partial (VITC 10+1, SYRUP 1+1) — credit, links, stock, COGS, ledger ──
    const inv1 = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-1', challanId: dc1Id, tenders: [{ mode: 'credit', amountPaise: total1 }] })
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(200)
    const sale1Id = inv1.body.sale.sale.id as string
    expect(inv1.body.sale.sale).toMatchObject({ sale_mode: 'wholesale', total_paise: total1, customer_id: setup.customerId })
    expect(inv1.body.sale.lines.find((l: any) => l.product_id === VITC())).toMatchObject({ qty_units: 10, free_qty_units: 1, qty_base: 110, paid_qty_base: 100, free_qty_base: 10, unit_price_paise: 3500, price_basis: 'ptr', price_rule_code: 'STK02-VITC', trade_scheme_code: 'STK02-PACK10+1' })
    expect(inv1.body.sale.lines.find((l: any) => l.product_id === SYRUP())).toMatchObject({ qty_units: 1, free_qty_units: 1, qty_base: 24, unit_price_paise: 3700, trade_scheme_code: 'STK02-BOX1+1' })
    expect(inv1.body.order.order.status).toBe('partially_fulfilled')
    expect(inv1.body.order.invoices).toHaveLength(1)
    expect(inv1.body.order.invoices[0]).toMatchObject({ invoiceNo: expect.stringMatching(/^DEMO/), status: 'posted', totalPaise: total1, challanId: dc1Id, challanNo: 'DC-0001' })
    expect(inv1.body.order.invoices[0].links).toHaveLength(2)
    // Reservation consumption: both holds fully consumed; VITC remaining 50 base = 5 paid packs, SYRUP fully invoiced.
    expect(countRows(h, "SELECT COUNT(*) FROM reservations WHERE source_type = 'sale_order' AND source_id = ? AND status = 'active'", orderId)).toBe(0)
    expect(countRows(h, "SELECT COUNT(*) FROM reservations WHERE source_type = 'sale_order' AND source_id = ? AND status = 'consumed'", orderId)).toBe(3)
    expect(stateQty(h, VC_A(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_A(), 'reserved')).toBe(0)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(40)
    expect(stateQty(h, SY_A(), 'saleable')).toBe(0)
    const afterInv1 = await as(cashier).get(`/api/sale-orders/${orderId}`)
    expect(afterInv1.body.lines.find((l: any) => l.productId === VITC())).toMatchObject({ invoicedPaidBase: 100, invoicedFreeBase: 10, remainingPaidBase: 50, remainingFreeBase: 0, remainingPaidUnits: 5, remainingFreeUnits: 0, deliveredPaidBase: 100, deliveredFreeBase: 10 })
    expect(afterInv1.body.lines.find((l: any) => l.productId === SYRUP())).toMatchObject({ invoicedPaidBase: 12, invoicedFreeBase: 12, remainingPaidBase: 0, remainingFreeBase: 0 })
    expect(afterInv1.body.outstanding).toMatchObject({ paidBase: 50, freeBase: 0, totalBase: 50, reservedBase: 0, shortageBase: 50 })
    // Credit ledger + sale links.
    const ledgerBalance = Number((h.db.prepare("SELECT COALESCE(SUM(amount_paise), 0) AS q FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?").get(setup.customerId) as { q: number }).q)
    expect(ledgerBalance).toBe(total1)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_order_sales WHERE order_id = ?', orderId)).toBe(1)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_order_sale_lines WHERE order_id = ?', orderId)).toBe(2)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_order_sale_lines WHERE sale_line_id IN (SELECT id FROM sale_lines WHERE sale_id = ?)', sale1Id)).toBe(2)
    // Idempotent replay: same sale, exactly one stock/ledger effect.
    const inv1Replay = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-1', challanId: dc1Id, tenders: [{ mode: 'credit', amountPaise: total1 }] })
    expect(inv1Replay.status, JSON.stringify(inv1Replay.body)).toBe(200)
    expect(inv1Replay.body.sale.sale.id).toBe(sale1Id)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2) // walk-in + invoice 1
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_order_sale_lines WHERE order_id = ?', orderId)).toBe(2)

    // Over-fulfilment & challan limits are refused before any write.
    const overInvoice = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-over', items: [{ orderLineId: activeV.id, qtyUnits: 6 }], tenders: [{ mode: 'cash', amountPaise: 1 }] })
    expect(overInvoice.status).toBe(409)
    expect(overInvoice.body.error.code).toBe('ORDER_QTY_EXCEEDED')
    expect(overInvoice.body.error.details).toMatchObject({ remainingPaidUnits: 5 })
    const dc1Already = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-dc1-again', challanId: dc1Id, tenders: [{ mode: 'cash', amountPaise: 1 }] })
    expect(dc1Already.status).toBe(409)
    expect(['CHALLAN_QTY_EXCEEDED', 'ORDER_NOTHING_TO_INVOICE']).toContain(dc1Already.body.error.code)
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2)

    // ── Shortage: only 40 saleable remain (VC-B) for the final 5 paid VITC packs (50 base) ──
    const shortPreview = await as(cashier).post(`/api/sale-orders/${orderId}/invoice-preview`, {})
    expect(shortPreview.status, JSON.stringify(shortPreview.body)).toBe(200)
    expect(shortPreview.body.lines).toHaveLength(1)
    expect(shortPreview.body.lines[0]).toMatchObject({ productId: VITC(), qtyUnits: 5, freeQtyUnits: 0 })
    const shortInvoice = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-2', tenders: [{ mode: 'cash', amountPaise: shortPreview.body.totals.totalPaise }] })
    expect(shortInvoice.status).toBe(409)
    expect(shortInvoice.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(countRows(h, 'SELECT COUNT(*) FROM sales')).toBe(2) // walk-in + invoice 1 only
    expect(afterInv1.body.order.status).toBe('partially_fulfilled')
    // Receive fresh stock (new lot VC-C) and retry.
    addLot(h, { productId: VITC(), batchNo: 'VC-C', expiryDate: '2028-01-31', qtyBase: 50, costPaisePerBase: 300, mrpPaise: 5000 })
    const reserve2 = await as(cashier).post(`/api/sale-orders/${orderId}/reserve`, {})
    expect(reserve2.status, JSON.stringify(reserve2.body)).toBe(200)
    expect(reserve2.body.reserve).toMatchObject({ requestedBase: 50, reservedBase: 50, shortageBase: 0 })
    expect(stateQty(h, VC_A(), 'reserved')).toBe(0)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_B(), 'reserved')).toBe(40)
    expect(stateQty(h, VC_C(), 'reserved')).toBe(10)
    const dc2 = await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'stk02-dc-2' })
    expect(dc2.status, JSON.stringify(dc2.body)).toBe(200)
    const dc2Id = dc2.body.challan.challan.id as string
    expect(dc2.body.challan.challan).toMatchObject({ challanNo: 'DC-0002', status: 'issued' })
    expect(dc2.body.challan.challan.lines[0].lots).toEqual(expect.arrayContaining([expect.objectContaining({ batchNo: 'VC-B', qtyBase: 40 }), expect.objectContaining({ batchNo: 'VC-C', qtyBase: 10 })]))
    const inv2Preview = await as(cashier).post(`/api/sale-orders/${orderId}/invoice-preview`, { challanId: dc2Id })
    expect(inv2Preview.status, JSON.stringify(inv2Preview.body)).toBe(200)
    expect(inv2Preview.body.changed).toBe(false)
    expect(inv2Preview.body.lines[0]).toMatchObject({ productId: VITC(), qtyUnits: 5, freeQtyUnits: 0, unitPricePaise: 3500 })
    const inv2 = await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-2', challanId: dc2Id, tenders: [{ mode: 'cash', amountPaise: inv2Preview.body.totals.totalPaise }] })
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(200)
    const sale2Id = inv2.body.sale.sale.id as string
    expect(inv2.body.order.order.status).toBe('completed')
    expect(inv2.body.order.invoices).toHaveLength(2)
    expect(inv2.body.order.challans).toHaveLength(2)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_order_sales WHERE order_id = ?', orderId)).toBe(2)
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_order_sale_lines WHERE order_id = ?', orderId)).toBe(3)
    // Final reconciliation: VITC all 160 base invoiced; VC-A 0, VC-B 0, VC-C 40 saleable; SYRUP 0; no active holds.
    expect(stateQty(h, VC_A(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_A(), 'reserved')).toBe(0)
    expect(stateQty(h, VC_B(), 'saleable')).toBe(0)
    expect(stateQty(h, VC_B(), 'reserved')).toBe(0)
    expect(stateQty(h, VC_C(), 'saleable')).toBe(40)
    expect(countRows(h, "SELECT COUNT(*) FROM reservations WHERE source_type = 'sale_order' AND source_id = ? AND status = 'active'", orderId)).toBe(0)
    const done = await as(cashier).get(`/api/sale-orders/${orderId}`)
    expect(done.body.order.status).toBe('completed')
    expect(done.body.outstanding).toMatchObject({ paidBase: 0, freeBase: 0, totalBase: 0, reservedBase: 0, shortageBase: 0 })
    const doneV = done.body.lines.find((l: any) => l.productId === VITC())
    expect(doneV.invoicedPaidBase + doneV.invoicedFreeBase).toBe(160)
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale_order.completed' AND entity_id = ?", orderId)).toBe(1)
    // Completed order cannot be invoiced/challenged/cancelled again.
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-3', tenders: [{ mode: 'cash', amountPaise: 1 }] })).body.error.code).toBe('ORDER_COMPLETED')
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/challans`, { idempotencyKey: 'stk02-dc-3' })).body.error.code).toBe('ORDER_NOT_CONFIRMED')
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/cancel`, { reason: 'no' })).body.error.code).toBe('ORDER_COMPLETED')

    // ── Linked reversal: owner voids invoice 2 (cash) → order reopens remaining 50 base; then cancel remaining ──
    const voidRes = await as(owner).post(`/api/sales/${sale2Id}/void`, { idempotencyKey: 'stk02-void-inv2', reason: 'Synthetic linked reversal demonstration' })
    expect(voidRes.status, JSON.stringify(voidRes.body)).toBe(200)
    const reopened = await as(cashier).get(`/api/sale-orders/${orderId}`)
    expect(reopened.body.order.status).toBe('partially_fulfilled')
    expect(reopened.body.outstanding).toMatchObject({ totalBase: 50, paidBase: 50, freeBase: 0 })
    expect(reopened.body.invoices.find((i: any) => i.id === sale2Id).status).toBe('voided')
    // Cancel remaining unfulfilled quantity: releases reservations (none active) and closes as cancelled.
    const cancelled = await as(cashier).post(`/api/sale-orders/${orderId}/cancel`, { reason: 'Balance cancelled after synthetic reversal' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.order.status).toBe('cancelled')
    expect(cancelled.body.order.cancelReason).toContain('Balance cancelled')
    // Issued documents remain linked as history; invoice 1 remains posted; no further invoice allowed.
    expect(cancelled.body.invoices).toHaveLength(2)
    expect(cancelled.body.challans).toHaveLength(2)
    expect((await as(cashier).post(`/api/sale-orders/${orderId}/invoice`, { idempotencyKey: 'stk02-inv-4', tenders: [{ mode: 'cash', amountPaise: 1 }] })).body.error.code).toBe('ORDER_CANCELLED')
    // Owner cancelling an invoiced challan is refused (linked invoice exists).
    const cancelDc1 = await as(owner).post(`/api/delivery-challans/${dc1Id}/cancel`, { reason: 'attempt after invoice' })
    expect(cancelDc1.status).toBe(409)
    expect(cancelDc1.body.error.code).toBe('CHALLAN_INVOICED')
  })
})

describe('STK-02 sale orders — guards, RBAC, cancel/expiry reservation release, independent order numbering', () => {
  it('enforces permissions, duplicate-product and over-fulfilment guards, challan-cancel authority, cancellation/expiry release and per-store numbering', async () => {
    const setup = await setupWholesale()
    const base = orderBody(setup)

    // RBAC: only owner/pharmacist/cashier manage orders; stock clerk & accountant read-only.
    for (const session of [stock, accountant]) {
      const denied = await as(session).post('/api/sale-orders', { ...base, idempotencyKey: 'rbac-create' })
      expect(denied.status).toBe(403)
    }
    expect((await as(accountant).get('/api/sale-orders')).status).toBe(200)
    expect((await as(accountant).get('/api/delivery-challans')).status).toBe(200)
    // Duplicate product on one order is refused.
    const dup = await as(cashier).post('/api/sale-orders', { ...base, idempotencyKey: 'dup-product', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 10 }, { productId: VITC(), unitCode: 'strip', qtyUnits: 1 }] })
    expect(dup.status).toBe(400)
    expect(dup.body.error.code).toBe('DUPLICATE_ORDER_PRODUCT')
    // Unknown/expired/invalid dates are refused.
    const badDate = await as(cashier).post('/api/sale-orders', { ...base, idempotencyKey: 'bad-date', requestedDate: '2026-12-22', expiresOn: '2026-12-01' })
    expect(badDate.status).toBe(400)
    expect(badDate.body.error.code).toBe('INVALID_EXPIRY')
    // A wholesale quote needing an unconfigured scheme policy is blocked at order creation (no order row).
    expect((await as(owner).put('/api/wholesale/settings', { schemeGstPolicy: null, policyReference: null })).status).toBe(200)
    const blocked = await as(cashier).post('/api/sale-orders', { ...base, idempotencyKey: 'blocked-policy' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED')
    expect(countRows(h, 'SELECT COUNT(*) FROM sale_orders')).toBe(0)
    expect((await as(owner).put('/api/wholesale/settings', { schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-ACCT-2026-12-23', attestation: true })).status).toBe(200)

    // Build a VITC-only order (10 paid + 1 free pack) to test reserve/release/cancel.
    const smallBody = { idempotencyKey: 'stk02-small-1', customerId: setup.customerId, source: 'counter', requestedDate: '2026-12-22', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 10, tradeSchemeId: setup.vitcSchemeId, freeQtyUnits: 1 }] }
    const small = await as(cashier).post('/api/sale-orders', smallBody)
    expect(small.status, JSON.stringify(small.body)).toBe(200)
    expect(small.body.order.orderNo).toBe('SO-0001') // independent per-store numbering starts at SO-0001
    const smallId = small.body.order.id as string
    const smallLine = small.body.lines[0]
    expect((await as(pharmacist).post(`/api/sale-orders/${smallId}/confirm`)).body.order.status).toBe('confirmed')
    const res = await as(cashier).post(`/api/sale-orders/${smallId}/reserve`, {})
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.reserve).toMatchObject({ requestedBase: 110, reservedBase: 110, shortageBase: 0 })
    expect(stateQty(h, VC_A(), 'reserved')).toBe(110)
    // Hold/resume only allowed on draft; confirmed cannot be held. Cancel releases reservations.
    expect((await as(cashier).post(`/api/sale-orders/${smallId}/hold`)).status).toBe(409)
    const cancelled = await as(pharmacist).post(`/api/sale-orders/${smallId}/cancel`, { reason: 'Synthetic customer cancelled before dispatch' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.order.status).toBe('cancelled')
    expect(stateQty(h, VC_A(), 'reserved')).toBe(0)
    expect(stateQty(h, VC_A(), 'saleable')).toBe(150)
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale_order.cancelled' AND entity_id = ?", smallId)).toBe(1)
    // Cancelled order: no reserve/challan/invoice/confirm; cancel replay is idempotent.
    expect((await as(cashier).post(`/api/sale-orders/${smallId}/reserve`, {})).body.error.code).toBe('ORDER_CANCELLED')
    expect((await as(cashier).post(`/api/sale-orders/${smallId}/challans`, { idempotencyKey: 'cancelled-dc' })).body.error.code).toBe('ORDER_CANCELLED')
    expect((await as(cashier).post(`/api/sale-orders/${smallId}/cancel`, { reason: 'again' })).body.order.status).toBe('cancelled')
    // Cancel requires a reason.
    expect((await as(cashier).post(`/api/sale-orders/${smallId}/cancel`, {})).status).toBe(400)

    // Expired order: expiresOn before today (22 Dec) -> lazy expiry releases holds; cannot invoice.
    const expBody = { idempotencyKey: 'stk02-expire-1', customerId: setup.customerId, requestedDate: '2026-12-21', expiresOn: '2026-12-21', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 10, tradeSchemeId: setup.vitcSchemeId, freeQtyUnits: 1 }] }
    const exp = await as(cashier).post('/api/sale-orders', expBody)
    expect(exp.status, JSON.stringify(exp.body)).toBe(200)
    const expId = exp.body.order.id as string
    // Confirm happens before lazy expiry; reservation created against the past expiry is immediately stale.
    expect((await as(cashier).post(`/api/sale-orders/${expId}/confirm`)).status).toBe(200)
    await as(cashier).post(`/api/sale-orders/${expId}/reserve`, {})
    const expView = await as(cashier).get(`/api/sale-orders/${expId}`)
    expect(expView.body.order.status).toBe('expired')
    expect(stateQty(h, VC_A(), 'reserved')).toBe(0)
    expect(stateQty(h, VC_A(), 'saleable')).toBe(150)
    expect(countRows(h, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale_order.expired' AND entity_id = ?", expId)).toBe(1)
    expect((await as(cashier).post(`/api/sale-orders/${expId}/invoice`, { idempotencyKey: 'expired-inv', tenders: [{ mode: 'cash', amountPaise: 1 }] })).body.error.code).toBe('ORDER_EXPIRED')
    expect((await as(cashier).post(`/api/sale-orders/${expId}/confirm`)).body.error.code).toBe('ORDER_EXPIRED')

    // ── Challan cancel authority + cancellation of an uninvoiced challan ──
    const o2 = await as(cashier).post('/api/sale-orders', { idempotencyKey: 'stk02-o2', customerId: setup.customerId, requestedDate: '2026-12-22', items: [{ productId: VITC(), unitCode: 'pack', qtyUnits: 10, tradeSchemeId: setup.vitcSchemeId, freeQtyUnits: 1 }] })
    const o2Id = o2.body.order.id as string
    await as(cashier).post(`/api/sale-orders/${o2Id}/confirm`)
    await as(cashier).post(`/api/sale-orders/${o2Id}/reserve`, {})
    const dc = await as(cashier).post(`/api/sale-orders/${o2Id}/challans`, { idempotencyKey: 'stk02-dc-o2' })
    expect(dc.status).toBe(200)
    const dcId = dc.body.challan.challan.id as string
    // Cashier/pharmacist cannot cancel a challan (owner-only sale.void); only owner can.
    for (const session of [cashier, pharmacist, accountant]) {
      const denied = await as(session).post(`/api/delivery-challans/${dcId}/cancel`, { reason: 'unauthorised' })
      expect(denied.status).toBe(403)
    }
    expect((await as(owner).get(`/api/delivery-challans/${dcId}`)).body.challan.status).toBe('issued')
    const cancelledDc = await as(owner).post(`/api/delivery-challans/${dcId}/cancel`, { reason: 'Synthetic dispatch cancelled before invoice' })
    expect(cancelledDc.status).toBe(200)
    expect(cancelledDc.body.challan.status).toBe('cancelled')
    expect(cancelledDc.body.challan.cancelledBy).toBeTruthy()
    // Cancelled challan cannot be invoiced; the order can be re-challenged (delivered qty excludes cancelled).
    expect((await as(cashier).post(`/api/sale-orders/${o2Id}/invoice`, { idempotencyKey: 'cancelled-dc-inv', challanId: dcId, tenders: [{ mode: 'cash', amountPaise: 1 }] })).body.error.code).toBe('CHALLAN_CANCELLED')
    const dcAgain = await as(cashier).post(`/api/sale-orders/${o2Id}/challans`, { idempotencyKey: 'stk02-dc-o2b' })
    expect(dcAgain.status, JSON.stringify(dcAgain.body)).toBe(200)
    expect(dcAgain.body.challan.challan.challanNo).toBe('DC-0002')
    // Invoice with a challan from another order is refused.
    const otherInv = await as(cashier).post(`/api/sale-orders/${o2Id}/invoice`, { idempotencyKey: 'wrong-challan', challanId: 'not-a-challan', tenders: [{ mode: 'cash', amountPaise: 1 }] })
    expect(otherInv.status).toBe(404)

    // ── RBAC on an already confirmed order / invoice: stock clerk cannot invoice. ──
    for (const session of [stock, accountant]) {
      expect((await as(session).post(`/api/sale-orders/${o2Id}/invoice`, { idempotencyKey: 'rbac-inv', tenders: [{ mode: 'cash', amountPaise: 1 }] })).status).toBe(403)
    }
    expect((await as(accountant).post(`/api/sale-orders/${o2Id}/reserve`, {})).status).toBe(403)
    expect((await as(accountant).get(`/api/sale-orders/${o2Id}`)).status).toBe(200)
  })
})
