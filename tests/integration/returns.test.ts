import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import {
  BUSINESS_DATE,
  count,
  createCustomer,
  createTestProduct,
  firstStoreId,
  ledgerBalance,
  openShiftId,
  para80,
  stateQty,
  userId,
} from './sales-fixtures'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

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

async function postSale(h: ReturnType<typeof makeHarness>, session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/sales').set(authHeaders(session)).send(body)
}

async function postReturn(h: ReturnType<typeof makeHarness>, session: Session, saleId: string, body: Record<string, unknown>) {
  return request(h.app).post(`/api/sales/${saleId}/returns`).set(authHeaders(session)).send(body)
}

describe('POS-09 return quantities, cumulative exact reversal and cash refund', () => {
  it('returns 1 then rejects excess, reverses taxable/tax/COGS with cumulative rounding, and is idempotent', async () => {
    const h = harness()
    const s = await sessions(h, ['accountant', 'cashier', 'stock'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const shiftId = openShiftId(h.db)

    const sale = await postSale(h, s.cashier, {
      idempotencyKey: 'ret-sale-1',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 2400 }],
    })
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id
    const saleLineId = sale.body.lines[0].id
    const originalSaleLineLotId = sale.body.lines[0].lots[0].id
    expect(stateQty(h.db, lotId, 'saleable')).toBe(117)

    // Return 1 of 3: gross 800, taxable 714, CGST 43 + SGST 43, total 800, COGS 500.
    const returnBody = { idempotencyKey: 'ret-1', items: [{ saleLineId, qtyBase: 1 }], reason: 'Damaged strip', refundMode: 'cash' }
    const first = await postReturn(h, s.cashier, saleId, returnBody)
    expect(first.status).toBe(200)
    expect(first.body.return).toMatchObject({
      return_no: 'RET-DEMO0001-01',
      sale_id: saleId,
      business_date: BUSINESS_DATE,
      reason: 'Damaged strip',
      refund_mode: 'cash',
      refund_total_paise: 800,
      taxable_reversed_paise: 714,
      tax_reversed_paise: 86,
      cogs_reversed_paise: 500,
      created_by: userId(h.db, 'cashier'),
    })
    expect(first.body.sale).toMatchObject({ invoice_no: 'DEMO0001', status: 'posted', total_paise: 2400 })
    expect(first.body.lines).toHaveLength(1)
    expect(first.body.lines[0]).toMatchObject({
      sale_line_id: saleLineId,
      qty_units: 1,
      qty_base: 1,
      unit_price_paise: 800,
      gross_reversed_paise: 800,
      discount_reversed_paise: 0,
      taxable_reversed_paise: 714,
      cgst_reversed_paise: 43,
      sgst_reversed_paise: 43,
      igst_reversed_paise: 0,
      total_reversed_paise: 800,
      cogs_reversed_paise: 500,
      tax_rate_bp: 1200,
    })
    expect(first.body.lines[0].lots).toHaveLength(1)
    expect(first.body.lines[0].lots[0]).toMatchObject({
      sale_line_lot_id: originalSaleLineLotId,
      lot_id: lotId,
      product_id: para.productId,
      qty_base: 1,
      cogs_reversed_paise: 500,
      disposition: 'quarantined',
      disposition_by: null,
      disposition_at: null,
    })

    // Stock only moves into quarantined; saleable stock stays at 117.
    expect(stateQty(h.db, lotId, 'saleable')).toBe(117)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(1)
    const qMove = h.db.prepare("SELECT * FROM stock_movements WHERE type = 'sale_return'").all() as Array<Record<string, any>>
    expect(qMove).toHaveLength(1)
    expect(qMove[0]).toMatchObject({ lot_id: lotId, state: 'quarantined', qty_delta: 1, source_type: 'sale_return', source_id: first.body.return.id })
    // Cash refund: negative cash movement on the open shift, no ledger movement for a walk-in.
    const cashRows = h.db.prepare("SELECT * FROM cash_movements WHERE type = 'sale_refund'").all() as Array<Record<string, any>>
    expect(cashRows).toHaveLength(1)
    expect(cashRows[0]).toMatchObject({ amount_paise: -800, shift_id: shiftId, reference_type: 'sale_return', reference_id: first.body.return.id })
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.returned'")).toBe(1)
    expect(first.body.auditEvents.map((e: { action: string }) => e.action)).toContain('sale.returned')

    // Idempotent retry returns the same body and creates no second refund or movement.
    const retry = await postReturn(h, s.cashier, saleId, returnBody)
    expect(retry.status).toBe(200)
    expect(retry.body).toEqual(first.body)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale_return'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_refund'")).toBe(1)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(1)

    // Over-return: only 2 remain on the line → 409 with the remaining quantity; no writes.
    const excess = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'ret-excess', items: [{ saleLineId, qtyBase: 3 }], reason: 'Too many', refundMode: 'cash' })
    expect(excess.status).toBe(409)
    expect(excess.body.error.code).toBe('RETURN_QTY_EXCEEDED')
    expect(excess.body.error.details).toMatchObject({ saleLineId, soldQtyBase: 3, alreadyReturnedQtyBase: 1, requestedQtyBase: 3, remainingQtyBase: 2 })
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(1)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(1)

    // Return the remaining 2: cumulative rounding gives 800 + 800 = 1600, taxable 715, tax 85, COGS 1000.
    const second = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'ret-2', items: [{ saleLineId, qtyBase: 2 }], reason: 'Remaining damaged stock', refundMode: 'cash' })
    expect(second.status).toBe(200)
    expect(second.body.return).toMatchObject({
      return_no: 'RET-DEMO0001-02',
      refund_total_paise: 1600,
      taxable_reversed_paise: 1429,
      tax_reversed_paise: 171,
      cogs_reversed_paise: 1000,
    })
    expect(second.body.lines[0]).toMatchObject({
      qty_base: 2,
      gross_reversed_paise: 1600,
      taxable_reversed_paise: 1429,
      cgst_reversed_paise: 86,
      sgst_reversed_paise: 85,
      total_reversed_paise: 1600,
      cogs_reversed_paise: 1000,
    })
    expect(second.body.lines[0].lots[0]).toMatchObject({ sale_line_lot_id: originalSaleLineLotId, qty_base: 2, cogs_reversed_paise: 1000 })

    // Full return reverses the original line exactly, bucket by bucket.
    const totals = h.db
      .prepare('SELECT SUM(refund_total_paise) AS refund, SUM(taxable_reversed_paise) AS taxable, SUM(tax_reversed_paise) AS tax, SUM(cogs_reversed_paise) AS cogs FROM sale_returns WHERE sale_id = ?')
      .get(saleId) as Record<string, number>
    expect(Number(totals.refund)).toBe(sale.body.sale.total_paise)
    expect(Number(totals.taxable)).toBe(sale.body.sale.taxable_paise)
    expect(Number(totals.tax)).toBe(sale.body.sale.cgst_paise + sale.body.sale.sgst_paise + sale.body.sale.igst_paise)
    expect(Number(totals.cogs)).toBe(sale.body.sale.cogs_paise)
    const lineSums = h.db
      .prepare('SELECT SUM(gross_reversed_paise) AS gross, SUM(discount_reversed_paise) AS discount, SUM(taxable_reversed_paise) AS taxable, SUM(cgst_reversed_paise) AS cgst, SUM(sgst_reversed_paise) AS sgst, SUM(total_reversed_paise) AS total FROM sale_return_lines WHERE sale_id = ?')
      .get(saleId) as Record<string, number>
    expect(Number(lineSums.gross)).toBe(sale.body.lines[0].gross_paise)
    expect(Number(lineSums.discount)).toBe(sale.body.lines[0].discount_paise)
    expect(Number(lineSums.taxable)).toBe(sale.body.lines[0].taxable_paise)
    expect(Number(lineSums.cgst)).toBe(sale.body.lines[0].cgst_paise)
    expect(Number(lineSums.sgst)).toBe(sale.body.lines[0].sgst_paise)
    expect(Number(lineSums.total)).toBe(sale.body.lines[0].line_total_paise)

    // Stock reconciles: 117 saleable + 3 quarantined = 120 original.
    expect(stateQty(h.db, lotId, 'saleable')).toBe(117)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(3)
    // A third return with a fresh key is a duplicate/over-return attempt.
    const again = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'ret-3', items: [{ saleLineId, qtyBase: 1 }], reason: 'Extra', refundMode: 'cash' })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('RETURN_QTY_EXCEEDED')
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(2)

    // Return history: list, filters, detail.
    const list = await request(h.app).get('/api/returns').set(authHeaders(s.cashier))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(2)
    expect(list.body.items[0].return_no).toBe('RET-DEMO0001-02')
    expect(list.body.items[0].invoice_no).toBe('DEMO0001')
    expect((await request(h.app).get(`/api/returns?saleId=${saleId}`).set(authHeaders(s.cashier))).body.total).toBe(2)
    expect((await request(h.app).get('/api/returns?refundMode=credit').set(authHeaders(s.cashier))).body.total).toBe(0)
    expect((await request(h.app).get('/api/returns?from=2026-12-23').set(authHeaders(s.cashier))).body.total).toBe(0)
    expect((await request(h.app).get('/api/returns?from=bad-date').set(authHeaders(s.cashier))).status).toBe(400)
    const detail = await request(h.app).get(`/api/returns/${first.body.return.id}`).set(authHeaders(s.cashier))
    expect(detail.status).toBe(200)
    expect(detail.body.return.return_no).toBe('RET-DEMO0001-01')
    expect(detail.body.lines).toHaveLength(1)
    expect(detail.body.lines[0].lots).toHaveLength(1)
    expect(detail.body.auditEvents.map((e: { action: string }) => e.action)).toEqual(['sale.returned'])
    expect((await request(h.app).get('/api/returns/not-a-return').set(authHeaders(s.cashier))).status).toBe(404)

    // Permissions and validation.
    expect((await postReturn(h, s.stock, saleId, { idempotencyKey: 'stock-ret', items: [{ saleLineId, qtyBase: 1 }], reason: 'x', refundMode: 'cash' })).status).toBe(403)
    expect((await postReturn(h, s.accountant, saleId, { idempotencyKey: 'acct-ret', items: [{ saleLineId, qtyBase: 1 }], reason: 'x', refundMode: 'cash' })).status).toBe(403)
    expect((await request(h.app).get('/api/returns').set(authHeaders(s.stock))).status).toBe(403)
    expect((await request(h.app).get('/api/returns').set(authHeaders(s.accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/returns')).status).toBe(401)

    const noReason = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'no-reason', items: [{ saleLineId, qtyBase: 1 }], reason: '', refundMode: 'cash' })
    expect(noReason.status).toBe(400)
    const noItems = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'no-items', items: [], reason: 'x', refundMode: 'cash' })
    expect(noItems.status).toBe(400)
    const badLine = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'bad-line', items: [{ saleLineId: 'not-a-line', qtyBase: 1 }], reason: 'x', refundMode: 'cash' })
    expect(badLine.status).toBe(400)
    expect(badLine.body.error.code).toBe('SALE_LINE_NOT_IN_SALE')
    const dupLine = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'dup-line', items: [{ saleLineId, qtyBase: 1 }, { saleLineId, qtyBase: 1 }], reason: 'x', refundMode: 'cash' })
    expect(dupLine.status).toBe(400)
    expect(dupLine.body.error.code).toBe('DUPLICATE_RETURN_LINE')
    const zeroQty = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'zero-qty', items: [{ saleLineId, qtyBase: 0 }], reason: 'x', refundMode: 'cash' })
    expect(zeroQty.status).toBe(400)
    const missingKey = await postReturn(h, s.cashier, saleId, { items: [{ saleLineId, qtyBase: 1 }], reason: 'x', refundMode: 'cash' })
    expect(missingKey.status).toBe(400)
    expect((await postReturn(h, s.cashier, 'not-a-sale', { idempotencyKey: 'no-sale', items: [{ saleLineId, qtyBase: 1 }], reason: 'x', refundMode: 'cash' })).status).toBe(404)
  })

  it('rejects returns on voided sales and credit refunds without a customer', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner'])
    const para = para80(h.db)

    const walkin = await postSale(h, s.cashier, {
      idempotencyKey: 'ret-walkin-sale',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 2400 }],
    })
    expect(walkin.status).toBe(200)
    const creditRefund = await postReturn(h, s.cashier, walkin.body.sale.id, {
      idempotencyKey: 'ret-walkin-credit',
      items: [{ saleLineId: walkin.body.lines[0].id, qtyBase: 1 }],
      reason: 'Return to account',
      refundMode: 'credit',
    })
    expect(creditRefund.status).toBe(409)
    expect(creditRefund.body.error.code).toBe('CUSTOMER_REQUIRED')
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(0)

    const voided = await postSale(h, s.cashier, {
      idempotencyKey: 'ret-void-sale',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'cash', amountPaise: 800 }],
    })
    const voidRes = await request(h.app).post(`/api/sales/${voided.body.sale.id}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: 'ret-void', reason: 'mistake' })
    expect(voidRes.status).toBe(200)
    const onVoid = await postReturn(h, s.cashier, voided.body.sale.id, {
      idempotencyKey: 'ret-on-void',
      items: [{ saleLineId: voided.body.lines[0].id, qtyBase: 1 }],
      reason: 'Too late',
      refundMode: 'cash',
    })
    expect(onVoid.status).toBe(409)
    expect(onVoid.body.error.code).toBe('SALE_VOIDED')
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(0)
    expect(stateQty(h.db, para.lotIds[0], 'quarantined')).toBe(0)
  })
})

describe('POS-09 cash refunds require an open shift (FIN-01 expected cash)', () => {
  it('rejects a cash return with no open shift before any write, allows credit returns without a shift, and binds the cash refund to the open shift', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner'])
    const para = para80(h.db)
    const lotId = para.lotIds[0]
    const storeId = firstStoreId(h.db)
    const cust = createCustomer(h.db, { name: 'Shift Credit Return Customer', creditLimitPaise: 100000 })

    const cashSale = await postSale(h, s.cashier, {
      idempotencyKey: 'shift-ret-cash-sale',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'cash', amountPaise: 2400 }],
    })
    expect(cashSale.status).toBe(200)
    const cashSaleId = cashSale.body.sale.id
    const cashLineId = cashSale.body.lines[0].id
    const creditSale = await postSale(h, s.cashier, {
      idempotencyKey: 'shift-ret-credit-sale',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'credit', amountPaise: 2400 }],
    })
    expect(creditSale.status).toBe(200)
    const creditSaleId = creditSale.body.sale.id
    const creditLineId = creditSale.body.lines[0].id
    expect(stateQty(h.db, lotId, 'saleable')).toBe(114)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1) // cash sale only
    expect(ledgerBalance(h.db, cust)).toBe(2400)

    // Close the only open shift: a cash refund must be refused with 409 NO_OPEN_SHIFT and zero side effects.
    const seedShiftId = openShiftId(h.db)
    h.db.prepare("UPDATE shifts SET status = 'closed', closed_at = ? WHERE id = ?").run('2026-12-22T09:10:00.000Z', seedShiftId)

    const cashBody = { idempotencyKey: 'shift-ret-cash', items: [{ saleLineId: cashLineId, qtyBase: 1 }], reason: 'Damaged strip', refundMode: 'cash' }
    const rejected = await postReturn(h, s.cashier, cashSaleId, cashBody)
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(rejected.body.error.details).toMatchObject({ saleId: cashSaleId, refundMode: 'cash' })
    // Zero side effects: no return header/line/lot, no quarantine movement, no cash refund, no audit, no idempotency key.
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_return_lines')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_return_lots')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'sale_return'")).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_refund'")).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'sale.returned'")).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM idempotency_keys WHERE key = 'shift-ret-cash'")).toBe(0)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(0)
    expect(stateQty(h.db, lotId, 'saleable')).toBe(114)

    // Credit refunds write no cash movement and therefore need no open shift.
    const creditReturn = await postReturn(h, s.cashier, creditSaleId, {
      idempotencyKey: 'shift-ret-credit',
      items: [{ saleLineId: creditLineId, qtyBase: 1 }],
      reason: 'Returned to account',
      refundMode: 'credit',
    })
    expect(creditReturn.status).toBe(200)
    expect(creditReturn.body.return).toMatchObject({ refund_mode: 'credit', refund_total_paise: 800, roundoff_reversed_paise: 0 })
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1) // unchanged: no cash row for the credit refund
    expect(ledgerBalance(h.db, cust)).toBe(1600)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(1)

    // Open a new shift: the same cash-return key now succeeds and the refund is attached to the open shift.
    const newShiftId = 'shift-return-open'
    h.db
      .prepare("INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise) VALUES (?, ?, 'open', ?, ?, 100000)")
      .run(newShiftId, storeId, userId(h.db, 'cashier'), '2026-12-22T09:15:00.000Z')
    const accepted = await postReturn(h, s.cashier, cashSaleId, cashBody)
    expect(accepted.status).toBe(200)
    expect(accepted.body.return).toMatchObject({ refund_total_paise: 800, refund_mode: 'cash', roundoff_reversed_paise: 0 })
    const refundRows = h.db.prepare("SELECT * FROM cash_movements WHERE type = 'sale_refund'").all() as Array<Record<string, any>>
    expect(refundRows).toHaveLength(1)
    expect(refundRows[0]).toMatchObject({ amount_paise: -800, shift_id: newShiftId, reference_type: 'sale_return', reference_id: accepted.body.return.id })
    // Cash rows never carry a NULL shift; the original cash sale remains on the now-closed shift (immutable history).
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements WHERE shift_id IS NULL')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(1)
    expect(stateQty(h.db, lotId, 'quarantined')).toBe(2)
  })
})

describe('POS-09 round-off reversal on returns (FIN-04 reconciliation)', () => {
  it('stores roundoff_reversed_paise so line totals + round-off = refund total for partial and full returns', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier', 'owner'])
    const para = para80(h.db)

    // 3 loose @ 299 paise = 897 paise; round to the nearest rupee +3 → 900 payable.
    const sale = await postSale(h, s.cashier, {
      idempotencyKey: 'roundoff-sale',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3, unitPricePaise: 299 }],
      roundOff: true,
      tenders: [{ mode: 'cash', amountPaise: 900 }],
    })
    expect(sale.status).toBe(200)
    expect(sale.body.sale).toMatchObject({ gross_paise: 897, taxable_paise: 801, cgst_paise: 48, sgst_paise: 48, roundoff_paise: 3, total_paise: 900 })
    expect(sale.body.lines[0]).toMatchObject({ gross_paise: 897, line_total_paise: 897 })
    // Round-off is not stored as a per-line bucket: the return view exposes the derived
    // reversal (refund_total - SUM(line totals)), the same derivation finance #93 reconciles.
    const lineId = sale.body.lines[0].id
    const saleId = sale.body.sale.id

    // Partial return 1 of 3: line total 299, cumulative round-off share 1 → refund 300.
    const r1 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'roundoff-ret-1', items: [{ saleLineId: lineId, qtyBase: 1 }], reason: 'Partial round-off return', refundMode: 'cash' })
    expect(r1.status).toBe(200)
    expect(r1.body.return).toMatchObject({ refund_total_paise: 300, taxable_reversed_paise: 267, tax_reversed_paise: 32, roundoff_reversed_paise: 1 })
    expect(r1.body.lines[0]).toMatchObject({ total_reversed_paise: 299, taxable_reversed_paise: 267, cgst_reversed_paise: 16, sgst_reversed_paise: 16 })
    expect(r1.body.lines[0].total_reversed_paise + r1.body.return.roundoff_reversed_paise).toBe(r1.body.return.refund_total_paise)

    // Remaining 2 of 3 (full return): line total 598, cumulative round-off 3 − 1 = 2 → refund 600.
    const r2 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'roundoff-ret-2', items: [{ saleLineId: lineId, qtyBase: 2 }], reason: 'Remaining round-off return', refundMode: 'cash' })
    expect(r2.status).toBe(200)
    expect(r2.body.return).toMatchObject({ refund_total_paise: 600, taxable_reversed_paise: 534, tax_reversed_paise: 64, roundoff_reversed_paise: 2 })
    expect(r2.body.lines[0]).toMatchObject({ total_reversed_paise: 598, taxable_reversed_paise: 534, cgst_reversed_paise: 32, sgst_reversed_paise: 32 })
    expect(r2.body.lines[0].total_reversed_paise + r2.body.return.roundoff_reversed_paise).toBe(r2.body.return.refund_total_paise)

    // Reconciliation over the sale: line totals 897 + round-off 3 = refund 900 = sale total; tax value 801 + 96 = 897.
    const agg = h.db
      .prepare('SELECT SUM(refund_total_paise) AS refund, SUM(taxable_reversed_paise) AS taxable, SUM(tax_reversed_paise) AS tax, SUM(roundoff_reversed_paise) AS roundoff FROM sale_returns WHERE sale_id = ?')
      .get(saleId) as Record<string, number>
    expect(Number(agg.refund)).toBe(900)
    expect(Number(agg.taxable)).toBe(801)
    expect(Number(agg.tax)).toBe(96)
    expect(Number(agg.roundoff)).toBe(3)
    const lineAgg = h.db
      .prepare('SELECT SUM(total_reversed_paise) AS total, SUM(taxable_reversed_paise) AS taxable, SUM(cgst_reversed_paise + sgst_reversed_paise + igst_reversed_paise) AS tax FROM sale_return_lines WHERE sale_id = ?')
      .get(saleId) as Record<string, number>
    expect(Number(lineAgg.total)).toBe(897)
    expect(Number(lineAgg.taxable)).toBe(801)
    expect(Number(lineAgg.tax)).toBe(96)
    expect(Number(lineAgg.total) + Number(agg.roundoff)).toBe(Number(agg.refund))
    // Cash refunds are 300 + 600 = 900 and never land on a NULL shift.
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_refund' AND shift_id IS NULL")).toBe(0)
    expect(count(h.db, "SELECT COALESCE(SUM(amount_paise),0) FROM cash_movements WHERE type = 'sale_refund'")).toBe(-900)

    // Full return in one step on a fresh 1-unit 299 +1 round-off sale: refund 300 = line 299 + round-off 1.
    const one = await postSale(h, s.cashier, {
      idempotencyKey: 'roundoff-sale-one',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1, unitPricePaise: 299 }],
      roundOff: true,
      tenders: [{ mode: 'cash', amountPaise: 300 }],
    })
    expect(one.status).toBe(200)
    expect(one.body.sale).toMatchObject({ gross_paise: 299, taxable_paise: 267, cgst_paise: 16, sgst_paise: 16, roundoff_paise: 1, total_paise: 300 })
    const full = await postReturn(h, s.cashier, one.body.sale.id, {
      idempotencyKey: 'roundoff-full',
      items: [{ saleLineId: one.body.lines[0].id, qtyBase: 1 }],
      reason: 'Full round-off return',
      refundMode: 'cash',
    })
    expect(full.status).toBe(200)
    expect(full.body.return).toMatchObject({ refund_total_paise: 300, roundoff_reversed_paise: 1, taxable_reversed_paise: 267, tax_reversed_paise: 32 })
    expect(full.body.lines[0]).toMatchObject({ total_reversed_paise: 299, gross_reversed_paise: 299, taxable_reversed_paise: 267, cgst_reversed_paise: 16, sgst_reversed_paise: 16 })
    expect(full.body.lines[0].total_reversed_paise + full.body.return.roundoff_reversed_paise).toBe(full.body.return.refund_total_paise)
    const stored = h.db.prepare('SELECT refund_total_paise FROM sale_returns WHERE id = ?').get(full.body.return.id) as { refund_total_paise: number }
    expect(stored).toEqual({ refund_total_paise: 300 })
    const storedLine = h.db.prepare('SELECT total_reversed_paise FROM sale_return_lines WHERE return_id = ?').get(full.body.return.id) as { total_reversed_paise: number }
    expect(storedLine.total_reversed_paise).toBe(299)
    // Finance #93 derives round-off the same way: refund_total (300) - line totals (299) = 1.
    expect(stored.refund_total_paise - storedLine.total_reversed_paise).toBe(1)
  })
})

describe('POS-09 discounted / mixed-tax original lines reverse exactly and link to credit', () => {
  it('reverses bill-discount shares and mixed GST rates over several partial returns, and credits the customer ledger exactly', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const para = para80(h.db)
    const five = createTestProduct(h.db, {
      sku: 'TEST-FIVE',
      name: 'Test Five Percent',
      packSizeBase: 10,
      gstRateBp: 500,
      lots: [{ batch: 'FIVE-A', expiry: '2027-07-31', qty: 50, mrpPaise: 2000, costMicros: 300_000_000 }],
    })
    const cust = createCustomer(h.db, { name: 'Return Credit Customer', creditLimitPaise: 500_000 })

    // 3 loose para (₹24) + 5 loose five (₹10) = ₹34 gross; ₹2 bill discount allocated 141/59.
    const sale = await postSale(h, s.cashier, {
      idempotencyKey: 'mixed-sale',
      customerId: cust,
      items: [
        { productId: para.productId, unitCode: 'tablet', qtyUnits: 3 },
        { productId: five.productId, unitCode: 'tablet', qtyUnits: 5 },
      ],
      billDiscountPaise: 200,
      tenders: [{ mode: 'credit', amountPaise: 3200 }],
    })
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id
    const [lineA, lineB] = sale.body.lines
    // Line A: gross 2400, discount 141, net 2259, 12% inclusive → taxable 2017, CGST 121, SGST 121.
    expect(lineA).toMatchObject({ gross_paise: 2400, discount_paise: 141, taxable_paise: 2017, cgst_paise: 121, sgst_paise: 121, line_total_paise: 2259, cogs_paise: 1500 })
    // Line B: gross 1000, discount 59, net 941, 5% inclusive → taxable 896, CGST 23, SGST 22.
    expect(lineB).toMatchObject({ gross_paise: 1000, discount_paise: 59, taxable_paise: 896, cgst_paise: 23, sgst_paise: 22, line_total_paise: 941, cogs_paise: 1500 })
    expect(sale.body.sale).toMatchObject({ gross_paise: 3400, discount_paise: 200, taxable_paise: 2913, cgst_paise: 144, sgst_paise: 143, igst_paise: 0, total_paise: 3200, cogs_paise: 3000 })
    expect(ledgerBalance(h.db, cust)).toBe(3200)

    // Return line A in three single-unit credit returns: cumulative rounding, the first is 752 total / 672 taxable / 47 discount / COGS 500.
    const returns: Array<{ id: string; body: Record<string, any> }> = []
    const rA1 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'mixed-a1', items: [{ saleLineId: lineA.id, qtyBase: 1 }], reason: 'Partial return A', refundMode: 'credit' })
    expect(rA1.status).toBe(200)
    expect(rA1.body.return).toMatchObject({ refund_mode: 'credit', refund_total_paise: 752, taxable_reversed_paise: 672, tax_reversed_paise: 80, cogs_reversed_paise: 500 })
    expect(rA1.body.lines[0]).toMatchObject({
      gross_reversed_paise: 799,
      discount_reversed_paise: 47,
      taxable_reversed_paise: 672,
      cgst_reversed_paise: 40,
      sgst_reversed_paise: 40,
      total_reversed_paise: 752,
      cogs_reversed_paise: 500,
    })
    expect(rA1.body.lines[0].taxable_reversed_paise + rA1.body.lines[0].cgst_reversed_paise + rA1.body.lines[0].sgst_reversed_paise).toBe(rA1.body.lines[0].total_reversed_paise)
    returns.push({ id: rA1.body.return.id, body: rA1.body })
    const rA2 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'mixed-a2', items: [{ saleLineId: lineA.id, qtyBase: 1 }], reason: 'Partial return A', refundMode: 'credit' })
    expect(rA2.status).toBe(200)
    returns.push({ id: rA2.body.return.id, body: rA2.body })
    const rA3 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'mixed-a3', items: [{ saleLineId: lineA.id, qtyBase: 1 }], reason: 'Partial return A', refundMode: 'credit' })
    expect(rA3.status).toBe(200)
    returns.push({ id: rA3.body.return.id, body: rA3.body })

    // After the three A returns, A is fully reversed (gross 2400, discount 141, taxable 2017, CGST 121, SGST 121, COGS 1500, refund 2259).
    const sumA = (pick: (body: Record<string, any>) => number) => returns.slice(0, 3).reduce((sum, r) => sum + pick(r.body), 0)
    expect(sumA((b) => b.lines[0].gross_reversed_paise)).toBe(2400)
    expect(sumA((b) => b.lines[0].discount_reversed_paise)).toBe(141)
    expect(sumA((b) => b.lines[0].taxable_reversed_paise)).toBe(2017)
    expect(sumA((b) => b.lines[0].cgst_reversed_paise)).toBe(121)
    expect(sumA((b) => b.lines[0].sgst_reversed_paise)).toBe(121)
    expect(sumA((b) => b.lines[0].total_reversed_paise)).toBe(2259)
    expect(sumA((b) => b.lines[0].cogs_reversed_paise)).toBe(1500)
    for (const r of returns.slice(0, 3)) {
      const l = r.body.lines[0]
      expect(l.taxable_reversed_paise + l.cgst_reversed_paise + l.sgst_reversed_paise).toBe(l.total_reversed_paise)
      expect(l.gross_reversed_paise - l.discount_reversed_paise).toBe(l.total_reversed_paise)
    }
    // Extra unit on line A is refused; B still has its full 5 units.
    const aExtra = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'mixed-a4', items: [{ saleLineId: lineA.id, qtyBase: 1 }], reason: 'extra A', refundMode: 'credit' })
    expect(aExtra.status).toBe(409)
    expect(aExtra.body.error.code).toBe('RETURN_QTY_EXCEEDED')
    expect(aExtra.body.error.details.remainingQtyBase).toBe(0)

    // Return all of line B: gross 1000, discount 59, taxable 896, CGST 23, SGST 22, total 941, COGS 1500.
    const rB = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'mixed-b', items: [{ saleLineId: lineB.id, qtyBase: 5 }], reason: 'Full return B', refundMode: 'credit' })
    expect(rB.status).toBe(200)
    expect(rB.body.return).toMatchObject({ refund_total_paise: 941, taxable_reversed_paise: 896, tax_reversed_paise: 45, cogs_reversed_paise: 1500 })
    expect(rB.body.lines[0]).toMatchObject({
      gross_reversed_paise: 1000,
      discount_reversed_paise: 59,
      taxable_reversed_paise: 896,
      cgst_reversed_paise: 23,
      sgst_reversed_paise: 22,
      total_reversed_paise: 941,
      cogs_reversed_paise: 1500,
    })
    returns.push({ id: rB.body.return.id, body: rB.body })

    // Whole invoice is now reversed exactly; ledger returns to zero; no cash refund rows.
    const allReturns = h.db.prepare('SELECT * FROM sale_returns WHERE sale_id = ?').all(saleId) as Array<Record<string, any>>
    expect(allReturns).toHaveLength(4)
    expect(allReturns.reduce((sum, r) => sum + r.refund_total_paise, 0)).toBe(3200)
    expect(allReturns.reduce((sum, r) => sum + r.taxable_reversed_paise, 0)).toBe(2913)
    expect(allReturns.reduce((sum, r) => sum + r.tax_reversed_paise, 0)).toBe(287)
    expect(allReturns.reduce((sum, r) => sum + r.cogs_reversed_paise, 0)).toBe(3000)
    expect(allReturns.every((r) => r.refund_mode === 'credit')).toBe(true)
    expect(ledgerBalance(h.db, cust)).toBe(0)
    const ledger = h.db.prepare("SELECT * FROM ledger_entries WHERE party_type = 'customer' AND party_id = ? ORDER BY rowid").all(cust) as Array<Record<string, any>>
    expect(ledger.map((l) => [l.entry_type, l.amount_paise])).toEqual([
      ['sale', 3200],
      ['sale_return', -752],
      ['sale_return', -755],
      ['sale_return', -752],
      ['sale_return', -941],
    ])
    expect(ledger.slice(1).every((l) => l.doc_type === 'sale_return' && l.doc_no.startsWith('RET-DEMO0001-'))).toBe(true)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'sale_refund'")).toBe(0)
    // Return numbers are deterministic per sale: -01, -02, -03, -04.
    expect(allReturns.map((r) => r.return_no)).toEqual(['RET-DEMO0001-01', 'RET-DEMO0001-02', 'RET-DEMO0001-03', 'RET-DEMO0001-04'])
    // Quarantined stock = 8 units total across both products; no saleable stock returned.
    expect(stateQty(h.db, para.lotIds[0], 'quarantined')).toBe(3)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(117)
    expect(stateQty(h.db, five.lotIds[0], 'quarantined')).toBe(5)
    expect(stateQty(h.db, five.lotIds[0], 'saleable')).toBe(45)
  })
})

describe('POS-10 returned-medicine disposition', () => {
  it('quarantines returned stock, lets only a pharmacist move it (owner alone is denied) and rejects double/unauthorized dispositions', async () => {
    const h = harness()
    const s = await sessions(h, ['accountant', 'cashier', 'owner', 'pharmacist', 'stock'])
    const fefo = createTestProduct(h.db, {
      sku: 'TEST-RETURN-FEFO',
      name: 'Test Return FEFO',
      packSizeBase: 10,
      lots: [
        { batch: 'RF-A', expiry: '2027-01-31', qty: 2, mrpPaise: 3000, costMicros: 180_000_000 },
        { batch: 'RF-B', expiry: '2027-06-30', qty: 10, mrpPaise: 3200, costMicros: 190_000_000 },
      ],
    })
    const [lotA, lotB] = fefo.lotIds
    const sale = await postSale(h, s.cashier, {
      idempotencyKey: 'disp-sale',
      items: [{ productId: fefo.productId, unitCode: 'tablet', qtyUnits: 5 }],
      tenders: [{ mode: 'cash', amountPaise: 1560 }],
    })
    expect(sale.status).toBe(200)
    const saleId = sale.body.sale.id
    const saleLineId = sale.body.lines[0].id
    expect(sale.body.lines[0].lots.map((l: { lot_id: string; qty_base: number; cogs_paise: number }) => [l.lot_id, l.qty_base, l.cogs_paise])).toEqual([
      [lotA, 2, 360],
      [lotB, 3, 570],
    ])

    // Return 3 of 5: takes 2 from lot A and 1 from lot B (original allocation order).
    const r1 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'disp-ret-1', items: [{ saleLineId, qtyBase: 3 }], reason: 'Returned strips', refundMode: 'cash' })
    expect(r1.status).toBe(200)
    expect(r1.body.return).toMatchObject({ refund_total_paise: 936, taxable_reversed_paise: 836, tax_reversed_paise: 100, cogs_reversed_paise: 550 })
    expect(r1.body.lines[0]).toMatchObject({ qty_base: 3, gross_reversed_paise: 936, taxable_reversed_paise: 836, cgst_reversed_paise: 50, sgst_reversed_paise: 50, total_reversed_paise: 936, cogs_reversed_paise: 550 })
    expect(r1.body.lines[0].lots.map((l: Record<string, any>) => [l.lot_id, l.qty_base, l.cogs_reversed_paise, l.disposition])).toEqual([
      [lotA, 2, 360, 'quarantined'],
      [lotB, 1, 190, 'quarantined'],
    ])
    // Quarantine only: saleable A is 0, B is 7; quarantined A is 2, B is 1.
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(7)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(2)
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(1)

    // Second return of the remaining 2 units: COGS 380 from B (cumulative 190 + 380 = 570), total 624.
    const r2 = await postReturn(h, s.cashier, saleId, { idempotencyKey: 'disp-ret-2', items: [{ saleLineId, qtyBase: 2 }], reason: 'Remaining strips', refundMode: 'cash' })
    expect(r2.status).toBe(200)
    expect(r2.body.return).toMatchObject({ refund_total_paise: 624, taxable_reversed_paise: 557, tax_reversed_paise: 67, cogs_reversed_paise: 380 })
    expect(r2.body.lines[0].lots.map((l: Record<string, any>) => [l.lot_id, l.qty_base, l.cogs_reversed_paise, l.disposition])).toEqual([[lotB, 2, 380, 'quarantined']])
    // Full return exactly reverses COGS (550 + 380 = 930) and stock: 2 quarantined A, 3 quarantined B, saleable 0/7.
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(2)
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(3)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(7)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'return_disposition'")).toBe(0)

    const ret1Id = r1.body.return.id
    const returnLotA = r1.body.lines[0].lots[0].id as string
    const returnLotB1 = r1.body.lines[0].lots[1].id as string
    const ret2Id = r2.body.return.id
    const returnLotB2 = r2.body.lines[0].lots[0].id as string
    const cashBefore = count(h.db, 'SELECT COUNT(*) FROM cash_movements')
    const ledgerBefore = count(h.db, 'SELECT COUNT(*) FROM ledger_entries')

    // Unauthorized users cannot dispose: cashier, stock clerk, accountant and an owner without the pharmacist role all lack return.disposition.
    for (const session of [s.cashier, s.stock, s.accountant, s.owner]) {
      const denied = await request(h.app)
        .post(`/api/sales/${saleId}/returns/${ret1Id}/dispositions`)
        .set(authHeaders(session))
        .send({ returnLotId: returnLotA, decision: 'saleable', reason: 'Sealed strip' })
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'return_disposition'")).toBe(0)

    // Pharmacist approves saleable disposition for the 2 units in lot A: quarantined → saleable, one linked movement pair.
    const saleable = await request(h.app)
      .post(`/api/sales/${saleId}/returns/${ret1Id}/dispositions`)
      .set(authHeaders(s.pharmacist))
      .send({ returnLotId: returnLotA, decision: 'saleable', reason: 'Sealed strips returned intact' })
    expect(saleable.status).toBe(200)
    const disposedLotA = saleable.body.lines[0].lots[0]
    expect(disposedLotA).toMatchObject({ id: returnLotA, disposition: 'saleable', disposition_by: userId(h.db, 'pharmacist'), disposition_reason: 'Sealed strips returned intact' })
    expect(disposedLotA.disposition_at).toBeTruthy()
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(0)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(2)
    const dispMoves1 = h.db.prepare("SELECT * FROM stock_movements WHERE type = 'return_disposition' ORDER BY rowid").all() as Array<Record<string, any>>
    expect(dispMoves1.map((m) => [m.lot_id, m.state, m.qty_delta])).toEqual([
      [lotA, 'quarantined', -2],
      [lotA, 'saleable', 2],
    ])
    // Financial records are untouched by disposition.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(ledgerBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM sale_returns')).toBe(2)
    expect((await request(h.app).get(`/api/returns/${ret1Id}`).set(authHeaders(s.cashier))).body.return.refund_total_paise).toBe(936)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'return.disposition'")).toBe(1)

    // Double disposition (same or different decision) is rejected and changes nothing.
    for (const decision of ['saleable', 'disposed', 'supplier_return']) {
      const dup = await request(h.app)
        .post(`/api/returns/${ret1Id}/dispositions`)
        .set(authHeaders(s.pharmacist))
        .send({ returnLotId: returnLotA, decision, reason: 'again' })
      expect(dup.status).toBe(409)
      expect(dup.body.error.code).toBe('ALREADY_DISPOSED')
      expect(dup.body.error.details).toMatchObject({ returnLotId: returnLotA, disposition: 'saleable' })
    }
    expect(stateQty(h.db, lotA, 'saleable')).toBe(2)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(0)

    // Disposed: lot B's 1 returned unit from return 1 moves quarantined → disposed by the pharmacist.
    const disposed = await request(h.app)
      .post(`/api/returns/${ret1Id}/dispositions`)
      .set(authHeaders(s.pharmacist))
      .send({ returnLotId: returnLotB1, decision: 'disposed', reason: 'Damaged packaging — destroy' })
    expect(disposed.status).toBe(200)
    expect(disposed.body.lines[0].lots[1]).toMatchObject({ disposition: 'disposed', disposition_by: userId(h.db, 'pharmacist') })
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(2)
    expect(stateQty(h.db, lotB, 'disposed')).toBe(1)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(7)

    // supplier_return: keeps the stock quarantined and only records the decision (singular alias route).
    const supplier = await request(h.app)
      .post(`/api/returns/${ret2Id}/disposition`)
      .set(authHeaders(s.pharmacist))
      .send({ returnLotId: returnLotB2, decision: 'supplier_return', reason: 'Return to distributor' })
    expect(supplier.status).toBe(200)
    expect(supplier.body.lines[0].lots[0]).toMatchObject({ disposition: 'supplier_return', disposition_by: userId(h.db, 'pharmacist') })
    expect(stateQty(h.db, lotB, 'quarantined')).toBe(2) // unchanged: still held for the supplier return
    expect(stateQty(h.db, lotB, 'disposed')).toBe(1)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(7)
    // Financial state still unchanged by any disposition.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(cashBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(ledgerBefore)
    expect(count(h.db, "SELECT COUNT(*) FROM stock_movements WHERE type = 'return_disposition'")).toBe(4) // 2 for saleable + 2 for disposed
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'return.disposition'")).toBe(3)

    // A second disposition of a supplier_return lot is rejected too (only quarantined-disposition rows can be decided once).
    const againSupplier = await request(h.app)
      .post(`/api/returns/${ret2Id}/dispositions`)
      .set(authHeaders(s.pharmacist))
      .send({ returnLotId: returnLotB2, decision: 'saleable', reason: 'changed mind' })
    expect(againSupplier.status).toBe(409)
    expect(againSupplier.body.error.code).toBe('ALREADY_DISPOSED')

    // Validation and scoping: bad decision, missing reason, unknown lot, wrong sale path, unknown return.
    const badDecision = await request(h.app).post(`/api/returns/${ret2Id}/dispositions`).set(authHeaders(s.pharmacist)).send({ returnLotId: returnLotB2, decision: 'burn', reason: 'x' })
    expect(badDecision.status).toBe(400)
    const noReason = await request(h.app).post(`/api/returns/${ret2Id}/dispositions`).set(authHeaders(s.pharmacist)).send({ returnLotId: returnLotB2, decision: 'saleable', reason: '' })
    expect(noReason.status).toBe(400)
    const unknownLot = await request(h.app).post(`/api/returns/${ret2Id}/dispositions`).set(authHeaders(s.pharmacist)).send({ returnLotId: 'not-a-return-lot', decision: 'saleable', reason: 'x' })
    expect(unknownLot.status).toBe(404)
    const wrongSale = await request(h.app).post(`/api/sales/not-this-sale/returns/${ret2Id}/dispositions`).set(authHeaders(s.pharmacist)).send({ returnLotId: returnLotB2, decision: 'saleable', reason: 'x' })
    expect(wrongSale.status).toBe(404)
    const unknownReturn = await request(h.app).post('/api/returns/not-a-return/dispositions').set(authHeaders(s.pharmacist)).send({ returnLotId: returnLotB2, decision: 'saleable', reason: 'x' })
    expect(unknownReturn.status).toBe(404)

    // The return detail exposes updated dispositions and the full audit trail.
    const detail = await request(h.app).get(`/api/returns/${ret1Id}`).set(authHeaders(s.cashier))
    expect(detail.body.lines[0].lots.map((l: { disposition: string }) => l.disposition)).toEqual(['saleable', 'disposed'])
    expect(detail.body.auditEvents.map((e: { action: string }) => e.action)).toEqual(['sale.returned', 'return.disposition', 'return.disposition'])
  })
})
