/**
 * Cross-module flows on the seeded demo store (synthetic fixtures only).
 *
 * These tests deliberately sit on the seams between modules that each already
 * has its own suite: POS → inventory → finance ledger ↔ shift → returns and
 * pharmacist disposition → GST/COGS/stock/dashboard reports, purchasing →
 * lots/stock/payable → supplier payment/allocation → aging, and credit limit
 * ↔ customer receipt ↔ ledger. Every write goes through the real HTTP routes
 * and services; SQL is used only to read the append-only ledgers and to assert
 * that rollbacks left no partial rows.
 *
 * Coverage and known gaps are summarised in docs/validation/cross-module.md.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { BUSINESS_DATE, count, firstStoreId, stateQty, userId } from './sales-fixtures'

// Shared host: scrypt logins and FULL-sync SQLite writes can be slow under load.
vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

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

/** Log in only the roles a flow needs (logins are scrypt-based). */
async function sessions(h: TestHarness, roles: RoleKey[]): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

const get = (h: TestHarness, s: Session, path: string) => request(h.app).get(path).set(authHeaders(s))
const post = (h: TestHarness, s: Session, path: string, body: Record<string, unknown> = {}) =>
  request(h.app).post(path).set(authHeaders(s)).send(body)

function productId(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(firstStoreId(h.db), sku) as { id: string }).id
}

function lotId(h: TestHarness, batchNo: string): string {
  return (h.db.prepare('SELECT id FROM lots WHERE batch_no = ?').get(batchNo) as { id: string }).id
}

function supplierId(h: TestHarness, code: string): string {
  return (h.db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(firstStoreId(h.db), code) as { id: string }).id
}

/** Close the shift seeded by seedDemo so a flow can start from a known opening float. */
async function closeSeededShift(h: TestHarness, s: Session, key: string): Promise<void> {
  const current = await get(h, s, '/api/shifts/current')
  expect(current.status).toBe(200)
  expect(current.body.expectedCashPaise).toBe(200000)
  const closed = await post(h, s, `/api/shifts/${current.body.shift.id}/close`, { countedCashPaise: 200000, idempotencyKey: key })
  expect(closed.status).toBe(200)
  expect(closed.body.variancePaise).toBe(0)
}

// ────────────────────────────────────────────────────────────────────────────
// 1. Cash sale → return/disposition → shift close → reports
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: FEFO cash sale → returns/dispositions → shift close → reports', () => {
  it('keeps stock, cash, customer/supplier dues, GST, COGS, round-off and drawer cash in agreement end to end', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'pharmacist'])

    // ---- Known opening float: close the seeded shift, open a fresh one. ----
    await closeSeededShift(h, s.cashier, 'cross-t1-close-seed')
    const opened = await post(h, s.owner, '/api/shifts/open', {
      openingCashPaise: 150000,
      notes: 'Cross-module day shift',
      idempotencyKey: 'cross-t1-open',
    })
    expect(opened.status).toBe(200)
    expect(opened.body.expectedCashPaise).toBe(150000)
    const shiftId = opened.body.shift.id as string

    const inventoryBefore = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventoryBefore.status).toBe(200)
    expect(inventoryBefore.body.movementSummary.reconciles).toBe(true)
    const beforeCost = inventoryBefore.body.totals.costValuePaise as number
    const beforeQty = inventoryBefore.body.totals.qtyBase as number
    const beforeSaleableQty = inventoryBefore.body.totals.saleableQtyBase as number

    const paraId = productId(h, 'DEMO-PARA-500')
    const lotA = lotId(h, 'DP500-A') // expires 2027-02-28, 120 tablets, 1.8 paise landed per tablet
    const lotB = lotId(h, 'DP500-B') // expires 2027-06-30, 100 tablets, 1.9 paise landed per tablet
    expect(stateQty(h.db, lotA, 'saleable')).toBe(120)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(100)

    // ---- Sell 15 packs at ₹29.99 each (≤ MRP) with round-off: FEFO must take
    // 12 packs from lot A (MRP ₹30) and 3 from lot B (MRP ₹32). ----
    const saleRes = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t1-sale',
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 15, unitPricePaise: 2999 }],
      roundOff: true,
      tenders: [{ mode: 'cash', amountPaise: 45000, tenderedPaise: 50000 }],
    })
    expect(saleRes.status).toBe(200)
    expect(saleRes.body.warnings).toEqual([])
    const saleId = saleRes.body.sale.id as string
    expect(saleRes.body.sale).toMatchObject({
      invoice_no: 'DEMO0001',
      status: 'posted',
      shift_id: shiftId,
      business_date: BUSINESS_DATE,
      gross_paise: 44985,
      taxable_paise: 40165,
      cgst_paise: 2410,
      sgst_paise: 2410,
      igst_paise: 0,
      roundoff_paise: 15,
      total_paise: 45000,
      cogs_paise: 273,
    })
    const saleLine = saleRes.body.lines[0]
    expect(saleLine.qty_base).toBe(150)
    // FEFO across two lots, each costed at its own landed cost.
    expect(saleLine.lots.map((l: { lot_id: string; qty_base: number; cogs_paise: number; unit_cost_micros: number }) => [l.lot_id, l.qty_base, l.cogs_paise, l.unit_cost_micros])).toEqual([
      [lotA, 120, 216, 1_800_000],
      [lotB, 30, 57, 1_900_000],
    ])
    expect(saleRes.body.tenders[0]).toMatchObject({ mode: 'cash', amount_paise: 45000, tendered_paise: 50000, change_paise: 5000, status: 'confirmed' })

    // Stock ledger: one sale movement per allocated lot; cash + shift rows only
    // the ₹45,000 sale amount (not the ₹50,000 tendered), no customer ledger row.
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(70)
    const saleMovements = h.db.prepare("SELECT lot_id, qty_delta, state, business_date FROM stock_movements WHERE type = 'sale' AND source_id = ? ORDER BY qty_delta").all(saleId) as Array<Record<string, unknown>>
    expect(saleMovements).toEqual([
      { lot_id: lotA, qty_delta: -120, state: 'saleable', business_date: BUSINESS_DATE },
      { lot_id: lotB, qty_delta: -30, state: 'saleable', business_date: BUSINESS_DATE },
    ])
    const cashSaleRows = h.db.prepare("SELECT * FROM cash_movements WHERE type = 'cash_sale'").all() as Array<Record<string, any>>
    expect(cashSaleRows).toHaveLength(1)
    expect(cashSaleRows[0]).toMatchObject({ amount_paise: 45000, shift_id: shiftId, reference_type: 'sale', reference_id: saleId })
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)

    // Finance mid-flow: expected drawer = 150000 + 45000; dashboard agrees.
    const midShift = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(midShift.status).toBe(200)
    expect(midShift.body).toMatchObject({
      openingCashPaise: 150000,
      netCashMovementsPaise: 45000,
      expectedCashPaise: 195000,
      totalSalesPaise: 45000,
      salesCount: 1,
    })
    expect(midShift.body.sales.cogsPaise).toBe(273)
    const midDash = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(midDash.status).toBe(200)
    expect(midDash.body.sales).toMatchObject({ count: 1, totalPaise: 45000, cogsPaise: 273, roundoffPaise: 15 })
    expect(midDash.body.collections).toMatchObject({ totalPaise: 45000, confirmedTenderCollectionsPaise: 45000, customerPaymentsPaise: 0 })
    expect(midDash.body.customerDuesPaise).toBe(0)
    expect(midDash.body.supplierDuesPaise).toBe(0)
    expect(midDash.body.openShift).toMatchObject({ id: shiftId, openingCashPaise: 150000, expectedCashPaise: 195000 })

    // ---- Return 2 packs, then 3 more. Returns reverse cumulative buckets, so the
    // 2-pack credit note is ₹59.99 (₹59.97 line + ₹0.02 round-off) and the 3-pack
    // note is ₹90.00 (₹89.97 line + the next ₹0.03 round-off). Both pull from lot A. ----
    const ret1 = await post(h, s.cashier, `/api/sales/${saleId}/returns`, {
      idempotencyKey: 'cross-t1-ret-1',
      items: [{ saleLineId: saleLine.id, qtyBase: 20 }],
      reason: 'Sealed strips returned; outer pack damaged',
      refundMode: 'cash',
    })
    expect(ret1.status).toBe(200)
    const ret1Id = ret1.body.return.id as string
    expect(ret1.body.return).toMatchObject({
      refund_mode: 'cash',
      refund_total_paise: 5999,
      roundoff_reversed_paise: 2,
      cogs_reversed_paise: 36,
      business_date: BUSINESS_DATE,
    })
    expect(ret1.body.lines[0]).toMatchObject({ qty_base: 20, total_reversed_paise: 5997 })
    const ret1Lot = ret1.body.lines[0].lots[0]
    expect(ret1Lot).toMatchObject({ lot_id: lotA, qty_base: 20, cogs_reversed_paise: 36, disposition: 'quarantined' })
    expect(ret1.body.lines[0].total_reversed_paise + ret1.body.return.roundoff_reversed_paise).toBe(ret1.body.return.refund_total_paise)

    const ret2 = await post(h, s.cashier, `/api/sales/${saleId}/returns`, {
      idempotencyKey: 'cross-t1-ret-2',
      items: [{ saleLineId: saleLine.id, qtyBase: 30 }],
      reason: 'Crushed strips; not resaleable',
      refundMode: 'cash',
    })
    expect(ret2.status).toBe(200)
    const ret2Id = ret2.body.return.id as string
    expect(ret2.body.return).toMatchObject({
      refund_mode: 'cash',
      refund_total_paise: 9000,
      roundoff_reversed_paise: 3,
      cogs_reversed_paise: 54,
      business_date: BUSINESS_DATE,
    })
    expect(ret2.body.lines[0]).toMatchObject({ qty_base: 30, total_reversed_paise: 8997 })
    const ret2Lot = ret2.body.lines[0].lots[0]
    expect(ret2Lot).toMatchObject({ lot_id: lotA, qty_base: 30, cogs_reversed_paise: 54, disposition: 'quarantined' })

    // Returned stock is quarantined only; cash refunds hit the open shift and
    // leave the customer ledger untouched (walk-in cash sale).
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(50)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    const refundRows = h.db.prepare("SELECT * FROM cash_movements WHERE type = 'sale_refund' ORDER BY amount_paise").all() as Array<Record<string, any>>
    expect(refundRows.map((r) => [r.amount_paise, r.shift_id, r.reference_type, r.reference_id])).toEqual([
      [-9000, shiftId, 'sale_return', ret2Id],
      [-5999, shiftId, 'sale_return', ret1Id],
    ])

    // ---- Pharmacist disposition: owner alone cannot approve clinical stock;
    // 2 packs go back to saleable, 3 packs are disposed. Finances are untouched. ----
    const ownerDenied = await post(h, s.owner, `/api/sales/${saleId}/returns/${ret1Id}/dispositions`, {
      returnLotId: ret1Lot.id,
      decision: 'saleable',
      reason: 'Owner is not the pharmacist',
    })
    expect(ownerDenied.status).toBe(403)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(50)

    const disposedSaleable = await post(h, s.pharmacist, `/api/sales/${saleId}/returns/${ret1Id}/dispositions`, {
      returnLotId: ret1Lot.id,
      decision: 'saleable',
      reason: 'Sealed strips intact; returned to shelf',
    })
    expect(disposedSaleable.status).toBe(200)
    expect(disposedSaleable.body.lines[0].lots[0]).toMatchObject({
      id: ret1Lot.id,
      disposition: 'saleable',
      disposition_by: userId(h.db, 'pharmacist'),
      disposition_reason: 'Sealed strips intact; returned to shelf',
    })
    const disposedOut = await post(h, s.pharmacist, `/api/sales/${saleId}/returns/${ret2Id}/dispositions`, {
      returnLotId: ret2Lot.id,
      decision: 'disposed',
      reason: 'Crushed strips destroyed',
    })
    expect(disposedOut.status).toBe(200)
    expect(disposedOut.body.lines[0].lots[0]).toMatchObject({ disposition: 'disposed', disposition_by: userId(h.db, 'pharmacist') })

    // Disposition changed stock states only: 20 saleable, 30 disposed, 0 quarantined.
    expect(stateQty(h.db, lotA, 'saleable')).toBe(20)
    expect(stateQty(h.db, lotA, 'quarantined')).toBe(0)
    expect(stateQty(h.db, lotA, 'disposed')).toBe(30)
    expect(stateQty(h.db, lotB, 'saleable')).toBe(70)

    // ---- Sales / tax / profit / inventory reports: one set of numbers. ----
    const salesReport = await get(h, s.owner, `/api/reports/sales?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(salesReport.status).toBe(200)
    expect(salesReport.body.summary).toMatchObject({
      count: 1,
      grossPaise: 44985,
      roundoffPaise: 15,
      totalPaise: 45000,
      cogsPaise: 273,
    })
    expect(salesReport.body.returns).toMatchObject({ count: 2, refundTotalPaise: 14999, cogsReversedPaise: 90 })
    expect(salesReport.body.returns.taxableReversedPaise + salesReport.body.net.revenueExTaxPaise).toBe(salesReport.body.summary.taxablePaise)
    expect(salesReport.body.returns.taxReversedPaise + salesReport.body.net.netTaxPaise).toBe(salesReport.body.summary.taxPaise)
    // Cumulative rounding means the two credit notes total ₹149.99, not ₹150.00.
    expect(salesReport.body.net).toMatchObject({ cogsPaise: 183, netSalesValuePaise: 30001 })

    const profit = await get(h, s.owner, `/api/reports/profit?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(profit.status).toBe(200)
    expect(profit.body).toMatchObject({
      basis: 'accrual',
      revenueExTaxPaise: salesReport.body.net.revenueExTaxPaise,
      cogsPaise: 183,
      grossProfitPaise: salesReport.body.net.grossProfitPaise,
      missingCostFlag: false,
    })
    expect(profit.body.sales).toMatchObject({ lineCount: 1, taxablePaise: salesReport.body.summary.taxablePaise, cogsPaise: 273 })
    expect(profit.body.returns).toMatchObject({ count: 2, cogsReversedPaise: 90, refundTotalPaise: 14999 })
    expect(profit.body.returns.taxableReversedPaise).toBe(salesReport.body.returns.taxableReversedPaise)

    const tax = await get(h, s.owner, `/api/reports/tax?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(tax.status).toBe(200)
    expect(tax.body.reconciliation.reconciles).toBe(true)
    expect(tax.body.reconciliation.sales.reconciles).toBe(true)
    expect(tax.body.reconciliation.returns.reconciles).toBe(true)
    expect(tax.body.reconciliation.sales.header.totalPaise).toBe(45000)
    expect(tax.body.reconciliation.returns.header.refundTotalPaise).toBe(14999)
    // Round-off is derived by the tax register, not stored on the return: (9000-8997) + (5999-5997) = 5.
    expect(tax.body.reconciliation.returns.header.roundoffReversedPaise).toBe(5)
    expect(tax.body.registers.sales.rows).toHaveLength(1)
    expect(tax.body.registers.returns.rows).toHaveLength(2)
    expect(tax.body.registers.sales.totals.taxablePaise).toBe(salesReport.body.summary.taxablePaise)
    expect(tax.body.registers.sales.totals.taxPaise).toBe(salesReport.body.summary.taxPaise)
    expect(tax.body.registers.returns.totals.taxablePaise).toBe(salesReport.body.returns.taxableReversedPaise)
    expect(tax.body.registers.returns.totals.taxPaise).toBe(salesReport.body.returns.taxReversedPaise)

    const inventoryAfter = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventoryAfter.status).toBe(200)
    expect(inventoryAfter.body.movementSummary.reconciles).toBe(true)
    // 150 units left on sale, 50 came back (20 re-shelved, 30 disposed): on-hand qty is
    // 100 lower and the saleable bucket is 130 lower; the 30 disposed units still carry cost.
    expect(inventoryAfter.body.totals.qtyBase).toBe(beforeQty - 100)
    expect(inventoryAfter.body.totals.saleableQtyBase).toBe(beforeSaleableQty - 130)
    expect(inventoryAfter.body.totals.quarantinedQtyBase).toBe(0)
    // Stock valuation falls by exactly the net COGS (30 disposed units still carry cost).
    expect(beforeCost - inventoryAfter.body.totals.costValuePaise).toBe(profit.body.cogsPaise)
    const lotARow = inventoryAfter.body.lots.find((l: { lotId: string }) => l.lotId === lotA)
    expect(lotARow).toMatchObject({ batchNo: 'DP500-A', totalQtyBase: 50, costValuePaise: 90 })
    expect(lotARow.states).toMatchObject({ saleable: 20, quarantined: 0, disposed: 30 })
    const lotBRow = inventoryAfter.body.lots.find((l: { lotId: string }) => l.lotId === lotB)
    expect(lotBRow).toMatchObject({ batchNo: 'DP500-B', totalQtyBase: 70, costValuePaise: 133 })
    expect(lotBRow.states.saleable).toBe(70)

    // ---- Finance close: expected drawer 150000 + 45000 - 14999 = 180001. ----
    const beforeClose = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(beforeClose.status).toBe(200)
    expect(beforeClose.body).toMatchObject({
      openingCashPaise: 150000,
      netCashMovementsPaise: 30001,
      expectedCashPaise: 180001,
      countedCashPaise: null,
      variancePaise: null,
      refundsPaise: 14999,
      totalSalesPaise: 45000,
      salesCount: 1,
    })
    expect(beforeClose.body.sales.cogsPaise).toBe(273)
    expect(beforeClose.body.reconciliation).toMatchObject({
      pendingDigitalExcludedFromCash: true,
      expenseRowsMatchCashMovements: true,
      postCloseChangeDetected: false,
    })
    const cashByType = Object.fromEntries(beforeClose.body.cashByType.map((r: { type: string; count: number; amountPaise: number }) => [r.type, [r.count, r.amountPaise]]))
    expect(cashByType).toEqual({ opening: [1, 150000], cash_sale: [1, 45000], sale_refund: [2, -14999] })
    const drawerNet = count(h.db, "SELECT COALESCE(SUM(amount_paise),0) FROM cash_movements WHERE shift_id = ? AND type <> 'opening'", shiftId)
    expect(150000 + drawerNet).toBe(beforeClose.body.expectedCashPaise)

    // A variance without a reason is refused and leaves the shift open.
    const noReason = await post(h, s.owner, `/api/shifts/${shiftId}/close`, { countedCashPaise: 179500, idempotencyKey: 'cross-t1-close-noreason' })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('VARIANCE_REASON_REQUIRED')
    expect((await get(h, s.owner, '/api/shifts/current')).body.shift.id).toBe(shiftId)

    const closed = await post(h, s.owner, `/api/shifts/${shiftId}/close`, {
      countedCashPaise: 179500,
      varianceReason: 'Short by ₹5.01 at physical count',
      idempotencyKey: 'cross-t1-close',
    })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({ expectedCashPaise: 180001, countedCashPaise: 179500, variancePaise: -501 })
    expect(closed.body.shift).toMatchObject({ status: 'closed', varianceReason: 'Short by ₹5.01 at physical count' })
    expect(closed.body.computedExpectedCashPaise).toBe(180001)
    expect(closed.body.reconciliation.postCloseChangeDetected).toBe(false)

    const afterClose = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(afterClose.body.shift.status).toBe('closed')
    expect(afterClose.body).toMatchObject({ expectedCashPaise: 180001, computedExpectedCashPaise: 180001, countedCashPaise: 179500, variancePaise: -501 })
    expect(afterClose.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect((await get(h, s.owner, '/api/shifts/current')).body.shift).toBeNull()

    // The closed shift is immutable from the finance side: the only cash rows are
    // the opening row, one sale and the two refunds (still 4 rows, no post-close drift).
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE shift_id = ?", shiftId)).toBe(4)

    // POS obeys the close too: a late cash refund with no open shift is refused
    // atomically, leaving the return/stock/cash ledgers untouched.
    const rowsBeforeLateReturn = {
      returns: count(h.db, 'SELECT COUNT(*) FROM sale_returns'),
      returnLots: count(h.db, 'SELECT COUNT(*) FROM sale_return_lots'),
      stock: count(h.db, 'SELECT COUNT(*) FROM stock_movements'),
      cash: count(h.db, 'SELECT COUNT(*) FROM cash_movements'),
      ledger: count(h.db, 'SELECT COUNT(*) FROM ledger_entries'),
    }
    const lateReturn = await post(h, s.cashier, `/api/sales/${saleId}/returns`, {
      idempotencyKey: 'cross-t1-ret-after-close',
      items: [{ saleLineId: saleLine.id, qtyBase: 10 }],
      reason: 'Late cash refund after close',
      refundMode: 'cash',
    })
    expect(lateReturn.status).toBe(409)
    expect(lateReturn.body.error.code).toBe('NO_OPEN_SHIFT')
    expect({
      returns: count(h.db, 'SELECT COUNT(*) FROM sale_returns'),
      returnLots: count(h.db, 'SELECT COUNT(*) FROM sale_return_lots'),
      stock: count(h.db, 'SELECT COUNT(*) FROM stock_movements'),
      cash: count(h.db, 'SELECT COUNT(*) FROM cash_movements'),
      ledger: count(h.db, 'SELECT COUNT(*) FROM ledger_entries'),
    }).toEqual(rowsBeforeLateReturn)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(20)

    // Final dashboard: sales + collections match the reports, no open shift, dues still zero.
    const dash = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash.status).toBe(200)
    expect(dash.body.sales).toMatchObject({ count: 1, totalPaise: 45000, taxablePaise: 40165, cogsPaise: 273 })
    expect(dash.body.collections).toMatchObject({ totalPaise: 45000, confirmedTenderCollectionsPaise: 45000 })
    expect(dash.body.customerDuesPaise).toBe(0)
    expect(dash.body.supplierDuesPaise).toBe(0)
    expect(dash.body.openShift).toBeNull()
    expect(dash.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 2a. Credit purchase → lot/stock/payable → supplier payment/allocation → dues & reports
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: credit purchase → store receipt → supplier payment/allocation → payables', () => {
  it('posts a credit purchase without a shift, then settles it bill-wise and reconciles ledger, aging, dashboard, tax and stock', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'accountant'])

    // No shift is needed for a credit purchase or a bank payment.
    await closeSeededShift(h, s.cashier, 'cross-t2a-close-seed')
    expect((await get(h, s.cashier, '/api/shifts/current')).body.shift).toBeNull()

    const supId = supplierId(h, 'SUP-01')
    const p650 = productId(h, 'DEMO-PARA-650')
    const inventoryBefore = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventoryBefore.status).toBe(200)
    expect(inventoryBefore.body.movementSummary.reconciles).toBe(true)
    const beforeQty = inventoryBefore.body.totals.qtyBase as number
    const beforeCost = inventoryBefore.body.totals.costValuePaise as number

    // Draft: 5 packs billed + 1 free pack at ₹25 PTR, 12% GST. ₹125 taxable, ₹15 tax, ₹140 payable.
    const created = await post(h, s.owner, '/api/purchases', {
      supplierId: supId,
      invoiceNo: 'CROSS-PUR-001',
      invoiceDate: BUSINESS_DATE,
      paymentMode: 'credit',
      lines: [
        {
          productId: p650,
          batchNo: 'CROSS-P650-A',
          expiryDate: '2027-11-30',
          qtyUnits: 5,
          freeUnits: 1,
          unitCode: 'pack',
          ptrPaise: 2500,
          mrpPaise: 3600,
          taxRateBp: 1200,
        },
      ],
    })
    expect(created.status).toBe(200)
    expect(created.body.purchase.status).toBe('draft')
    expect(created.body.validation.valid).toBe(true)
    expect(created.body.purchase).toMatchObject({ taxable_paise: 12500, tax_paise: 1500, total_paise: 14000 })
    const purchaseId = created.body.purchase.id as string
    // Drafts never touch stock, lots, ledger or cash.
    expect(count(h.db, 'SELECT COUNT(*) FROM lots WHERE purchase_id = ?', purchaseId)).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM stock_movements WHERE source_id = ?', purchaseId)).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries WHERE doc_id = ?', purchaseId)).toBe(0)

    const posted = await post(h, s.owner, `/api/purchases/${purchaseId}/post`, { idempotencyKey: 'cross-t2a-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.purchase).toMatchObject({
      status: 'posted',
      payment_mode: 'credit',
      payment_amount_paise: 0,
      taxable_paise: 12500,
      tax_paise: 1500,
      total_paise: 14000,
    })
    const lot = posted.body.lots[0]
    expect(posted.body.lots).toHaveLength(1)
    expect(lot).toMatchObject({
      batch_no: 'CROSS-P650-A',
      expiry_date: '2027-11-30',
      mrp_paise: 3600,
      pack_size_base: 10,
      received_base_qty: 60,
      supplier_id: supId,
      purchase_id: purchaseId,
    })
    // Effective landed cost spreads the billed 5 packs over the 5+1 free packs: 12500/60 = 208.333333 paise per tablet.
    expect(lot.landed_cost_micros).toBe(208333333)
    expect(stateQty(h.db, lot.id, 'saleable')).toBe(60)
    const lotMoves = h.db.prepare('SELECT type, state, qty_delta, source_type, source_id, business_date FROM stock_movements WHERE lot_id = ?').all(lot.id) as Array<Record<string, unknown>>
    expect(lotMoves).toEqual([{ type: 'purchase_receipt', state: 'saleable', qty_delta: 60, source_type: 'purchase', source_id: purchaseId, business_date: BUSINESS_DATE }])

    // Credit purchase: one positive supplier ledger row, no payment, no cash movement.
    const ledger1 = await get(h, s.accountant, `/api/ledger/supplier/${supId}`)
    expect(ledger1.status).toBe(200)
    expect(ledger1.body).toMatchObject({ totalOutstandingPaise: 14000, totalBalancePaise: 14000, totalUnappliedPaise: 0, reconciles: true })
    expect(ledger1.body.entries).toHaveLength(1)
    const bill = ledger1.body.entries[0]
    expect(bill).toMatchObject({ entryType: 'purchase', docType: 'purchase', docId: purchaseId, amountPaise: 14000, allocatedPaise: 0, outstandingPaise: 14000 })
    const billEntryId = bill.id as string
    expect(count(h.db, 'SELECT COUNT(*) FROM payments')).toBe(0)
    // The seeded shift stores its float on the shift row only (no opening cash row) and is now closed.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)

    // Aging and dashboard both report the full ₹140 payable in the 0-30 day bucket.
    const aging1 = await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${BUSINESS_DATE}`)
    expect(aging1.status).toBe(200)
    expect(aging1.body).toMatchObject({ totalOutstandingPaise: 14000 })
    expect(aging1.body.totals).toMatchObject({ '0-30': 14000, '31-60': 0, '61-90': 0, '90+': 0 })
    expect(aging1.body.parties).toHaveLength(1)
    expect(aging1.body.parties[0]).toMatchObject({ partyId: supId, totalOutstandingPaise: 14000, maxDaysOverdue: 0 })
    const dash1 = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash1.status).toBe(200)
    expect(dash1.body.supplierDuesPaise).toBe(14000)
    expect(dash1.body.dues.supplier.totalPaise).toBe(14000)
    expect(dash1.body.customerDuesPaise).toBe(0)

    // Stock and tax registers picked up the posted purchase at the same amounts.
    const inventoryAfter = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventoryAfter.body.movementSummary.reconciles).toBe(true)
    expect(inventoryAfter.body.totals.qtyBase).toBe(beforeQty + 60)
    // Purchase-tax input is excluded from stock cost: valuation rises by the taxable ₹125, not ₹140.
    expect(inventoryAfter.body.totals.costValuePaise).toBe(beforeCost + 12500)
    const lotRow = inventoryAfter.body.lots.find((l: { lotId: string }) => l.lotId === lot.id)
    expect(lotRow).toMatchObject({ batchNo: 'CROSS-P650-A', totalQtyBase: 60, costValuePaise: 12500 })
    expect(lotRow.states.saleable).toBe(60)

    const tax1 = await get(h, s.owner, `/api/reports/tax?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(tax1.status).toBe(200)
    expect(tax1.body.reconciliation.reconciles).toBe(true)
    expect(tax1.body.reconciliation.purchases.reconciles).toBe(true)
    expect(tax1.body.registers.purchases.rows).toHaveLength(1)
    expect(tax1.body.registers.purchases.rows[0]).toMatchObject({
      register: 'purchases',
      documentNo: 'CROSS-PUR-001',
      partyName: 'Demo Distributors',
      taxablePaise: 12500,
      taxPaise: 1500,
      totalPaise: 14000,
    })
    expect(tax1.body.registers.purchases.totals).toMatchObject({ taxablePaise: 12500, taxPaise: 1500, totalPaise: 14000 })

    // ---- First payment: ₹100 bank, allocated to the bill. ₹40 remains outstanding. ----
    const pay1 = await post(h, s.accountant, '/api/payments', {
      partyType: 'supplier',
      partyId: supId,
      amountPaise: 10000,
      mode: 'bank',
      reference: 'NEFT-CROSS-001',
      allocations: [{ entryId: billEntryId, amountPaise: 10000 }],
      idempotencyKey: 'cross-t2a-pay-1',
    })
    expect(pay1.status).toBe(200)
    expect(pay1.body).toMatchObject({ allocatedPaise: 10000, unappliedPaise: 0, ledgerBalancePaise: 4000 })
    expect(pay1.body.payment).toMatchObject({ partyType: 'supplier', amountPaise: 10000, allocatedPaise: 10000, unappliedPaise: 0, mode: 'bank', status: 'confirmed' })

    const ledger2 = await get(h, s.accountant, `/api/ledger/supplier/${supId}`)
    expect(ledger2.body).toMatchObject({ totalOutstandingPaise: 4000, totalBalancePaise: 4000, reconciles: true })
    expect(ledger2.body.entries[0]).toMatchObject({ outstandingPaise: 4000, allocatedPaise: 10000 })
    expect(ledger2.body.entries[0].allocations).toEqual([expect.objectContaining({ amountPaise: 10000, mode: 'bank', paymentStatus: 'confirmed', reference: 'NEFT-CROSS-001' })])
    const aging2 = await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${BUSINESS_DATE}`)
    expect(aging2.body.totalOutstandingPaise).toBe(4000)
    expect(aging2.body.totals['0-30']).toBe(4000)
    const dash2 = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash2.body.supplierDuesPaise).toBe(4000)
    // A bank payment is not a cash movement and needs no shift.
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type = 'supplier_payment'")).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)

    // ---- Second payment: the remaining ₹40 clears the bill. ----
    const pay2 = await post(h, s.accountant, '/api/payments', {
      partyType: 'supplier',
      partyId: supId,
      amountPaise: 4000,
      mode: 'bank',
      reference: 'NEFT-CROSS-002',
      allocations: [{ entryId: billEntryId, amountPaise: 4000 }],
      idempotencyKey: 'cross-t2a-pay-2',
    })
    expect(pay2.status).toBe(200)
    expect(pay2.body).toMatchObject({ allocatedPaise: 4000, unappliedPaise: 0, ledgerBalancePaise: 0 })

    // Bill is fully paid: outstanding 0, no unapplied money, aging empties and dues are zero.
    const ledger3 = await get(h, s.accountant, `/api/ledger/supplier/${supId}`)
    expect(ledger3.body).toMatchObject({
      totalOutstandingPaise: 0,
      totalBalancePaise: 0,
      totalUnappliedPaise: 0,
      totalUnappliedPaymentsPaise: 0,
      reconciles: true,
    })
    expect(ledger3.body.entries[0]).toMatchObject({ outstandingPaise: 0, allocatedPaise: 14000 })
    expect(ledger3.body.entries[0].allocations.map((a: { amountPaise: number; mode: string }) => [a.amountPaise, a.mode])).toEqual([
      [10000, 'bank'],
      [4000, 'bank'],
    ])
    const aging3 = await get(h, s.accountant, `/api/ledger/aging?partyType=supplier&asOf=${BUSINESS_DATE}`)
    expect(aging3.body.totalOutstandingPaise).toBe(0)
    expect(aging3.body.parties).toEqual([])
    const dash3 = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash3.body.supplierDuesPaise).toBe(0)

    // Payment history shows both confirmed bank payments and their allocations.
    const payments = await get(h, s.accountant, `/api/payments?partyType=supplier&partyId=${supId}`)
    expect(payments.status).toBe(200)
    expect(payments.body.total).toBe(2)
    expect(payments.body.items.map((p: { amountPaise: number; status: string; mode: string }) => [p.amountPaise, p.status, p.mode]).sort()).toEqual([
      [10000, 'confirmed', 'bank'],
      [4000, 'confirmed', 'bank'],
    ])
    expect(payments.body.items.flatMap((p: { allocations: Array<{ amountPaise: number }> }) => p.allocations).reduce((sum: number, a: { amountPaise: number }) => sum + a.amountPaise, 0)).toBe(14000)

    // The purchase stays in the tax register after settlement (settlement is not a tax event).
    const tax2 = await get(h, s.owner, `/api/reports/tax?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(tax2.body.reconciliation.reconciles).toBe(true)
    expect(tax2.body.registers.purchases.totals).toMatchObject({ taxablePaise: 12500, taxPaise: 1500, totalPaise: 14000 })
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 2b. Cash purchase requires an open shift; then posts payment + cash + lot
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: cash purchase is gated by an open shift and settles in the drawer', () => {
  it('blocks a cash purchase with no open shift (zero side effects), then posts it to the new shift and closes the drawer', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])

    await closeSeededShift(h, s.cashier, 'cross-t2b-close-seed')

    const supId = supplierId(h, 'SUP-01')
    const paraId = productId(h, 'DEMO-PARA-500')
    const inventoryBefore = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    const beforeQty = inventoryBefore.body.totals.qtyBase as number
    const beforeCost = inventoryBefore.body.totals.costValuePaise as number

    // 2 packs @ ₹30 PTR, 12% GST → ₹60 taxable, ₹7.20 tax, ₹67.20 cash.
    const created = await post(h, s.owner, '/api/purchases', {
      supplierId: supId,
      invoiceNo: 'CROSS-CASH-001',
      invoiceDate: BUSINESS_DATE,
      paymentMode: 'cash',
      lines: [
        {
          productId: paraId,
          batchNo: 'CROSS-CASH-A',
          expiryDate: '2027-12-31',
          qtyUnits: 2,
          unitCode: 'pack',
          ptrPaise: 3000,
          mrpPaise: 3200,
          taxRateBp: 1200,
        },
      ],
    })
    expect(created.status).toBe(200)
    expect(created.body.purchase.total_paise).toBe(6720)
    const purchaseId = created.body.purchase.id as string

    const snapshot = () => ({
      lots: count(h.db, 'SELECT COUNT(*) FROM lots'),
      stock: count(h.db, 'SELECT COUNT(*) FROM stock_movements'),
      ledger: count(h.db, 'SELECT COUNT(*) FROM ledger_entries'),
      payments: count(h.db, 'SELECT COUNT(*) FROM payments'),
      allocations: count(h.db, 'SELECT COUNT(*) FROM allocations'),
      cash: count(h.db, 'SELECT COUNT(*) FROM cash_movements'),
      posted: count(h.db, "SELECT COUNT(*) FROM purchases WHERE status = 'posted'"),
    })
    const beforeBlocked = snapshot()

    const blocked = await post(h, s.owner, `/api/purchases/${purchaseId}/post`, { idempotencyKey: 'cross-t2b-post' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(blocked.body.error.message).toMatch(/cash shift/i)
    // The rejected post is atomic: no lot, stock, ledger, payment, cash or posted flag.
    expect(snapshot()).toEqual(beforeBlocked)
    expect((await get(h, s.owner, `/api/purchases/${purchaseId}`)).body.purchase.status).toBe('draft')
    expect(count(h.db, "SELECT COUNT(*) FROM lots WHERE batch_no = 'CROSS-CASH-A'")).toBe(0)

    // Open a shift, then the same idempotency key posts the cash purchase.
    const opened = await post(h, s.cashier, '/api/shifts/open', {
      openingCashPaise: 100000,
      notes: 'Cash purchase run',
      idempotencyKey: 'cross-t2b-open',
    })
    expect(opened.status).toBe(200)
    expect(opened.body.expectedCashPaise).toBe(100000)
    const shiftId = opened.body.shift.id as string

    const posted = await post(h, s.owner, `/api/purchases/${purchaseId}/post`, { idempotencyKey: 'cross-t2b-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.purchase).toMatchObject({ status: 'posted', payment_mode: 'cash', payment_amount_paise: 6720, total_paise: 6720 })
    const lot = posted.body.lots[0]
    expect(lot).toMatchObject({ batch_no: 'CROSS-CASH-A', received_base_qty: 20, landed_cost_micros: 300000000 })
    expect(stateQty(h.db, lot.id, 'saleable')).toBe(20)

    // Cash purchase creates a supplier payment + allocation + negative cash movement on the open shift.
    const pay = h.db.prepare("SELECT party_type, party_id, amount_paise, mode, status, shift_id, reference FROM payments WHERE reference = ?").get(`purchase:${purchaseId}`) as Record<string, unknown>
    expect(pay).toMatchObject({ party_type: 'supplier', party_id: supId, amount_paise: 6720, mode: 'cash', status: 'confirmed', shift_id: shiftId })
    expect(count(h.db, 'SELECT COUNT(*) FROM allocations WHERE payment_id = (SELECT id FROM payments WHERE reference = ?)', `purchase:${purchaseId}`)).toBe(1)
    const cashMove = h.db.prepare("SELECT type, amount_paise, shift_id, reference_type, reference_id FROM cash_movements WHERE reference_id = ?").get(purchaseId) as Record<string, unknown>
    expect(cashMove).toMatchObject({ type: 'supplier_payment', amount_paise: -6720, shift_id: shiftId, reference_type: 'purchase' })

    // Ledger nets to zero: purchase +6720, payment -6720, fully allocated; no dues or aging.
    const ledger = await get(h, s.owner, `/api/ledger/supplier/${supId}`)
    expect(ledger.body).toMatchObject({ totalOutstandingPaise: 0, totalBalancePaise: 0, totalUnappliedPaise: 0, reconciles: true })
    expect(ledger.body.entries.map((e: { entryType: string; amountPaise: number }) => [e.entryType, e.amountPaise]).sort()).toEqual([
      ['payment', -6720],
      ['purchase', 6720],
    ])
    const aging = await get(h, s.owner, `/api/ledger/aging?partyType=supplier&asOf=${BUSINESS_DATE}`)
    expect(aging.body.totalOutstandingPaise).toBe(0)
    expect(aging.body.parties).toEqual([])

    // The drawer now carries the supplier payment: expected = 100000 - 6720 = 93280.
    const summary = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(summary.status).toBe(200)
    expect(summary.body).toMatchObject({ openingCashPaise: 100000, netCashMovementsPaise: -6720, expectedCashPaise: 93280, salesCount: 0, totalSalesPaise: 0 })
    expect(Object.fromEntries(summary.body.cashByType.map((r: { type: string; count: number; amountPaise: number }) => [r.type, [r.count, r.amountPaise]]))).toEqual({
      opening: [1, 100000],
      supplier_payment: [1, -6720],
    })

    // Stock/tax reports agree with the posted purchase; input tax is not stock cost.
    const inventoryAfter = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventoryAfter.body.movementSummary.reconciles).toBe(true)
    expect(inventoryAfter.body.totals.qtyBase).toBe(beforeQty + 20)
    expect(inventoryAfter.body.totals.costValuePaise).toBe(beforeCost + 6000)
    const tax = await get(h, s.owner, `/api/reports/tax?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(tax.body.reconciliation.reconciles).toBe(true)
    expect(tax.body.registers.purchases.rows).toHaveLength(1)
    expect(tax.body.registers.purchases.rows[0]).toMatchObject({ documentNo: 'CROSS-CASH-001', taxablePaise: 6000, taxPaise: 720, totalPaise: 6720 })

    // Close the shift against the cash-only expected amount: no variance.
    const closed = await post(h, s.cashier, `/api/shifts/${shiftId}/close`, { countedCashPaise: 93280, idempotencyKey: 'cross-t2b-close' })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({ expectedCashPaise: 93280, countedCashPaise: 93280, variancePaise: 0 })
    expect(closed.body.shift.status).toBe('closed')
    expect(closed.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect((await get(h, s.cashier, '/api/shifts/current')).body.shift).toBeNull()
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE shift_id = ?", shiftId)).toBe(2)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 2c. Purchase landed cost (incl. free packs) flows into sale COGS and profit
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: purchase landed cost → lot COGS → profit and inventory valuation', () => {
  it('sells a freshly purchased lot and reconciles its effective unit cost through COGS, gross profit and stock value', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])

    const supId = supplierId(h, 'SUP-01')
    const p650 = productId(h, 'DEMO-PARA-650')
    const inventoryBefore = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    const beforeCost = inventoryBefore.body.totals.costValuePaise as number
    const beforeQty = inventoryBefore.body.totals.qtyBase as number

    // 5 billed + 1 free pack @ ₹25 PTR, 12% GST → ₹125 taxable + ₹15 tax = ₹140 payable.
    // Effective landed cost = 12500 paise / 60 tablets = 208.333333 paise per tablet.
    const created = await post(h, s.owner, '/api/purchases', {
      supplierId: supId,
      invoiceNo: 'CROSS-PUR-COGS-001',
      invoiceDate: BUSINESS_DATE,
      paymentMode: 'credit',
      lines: [
        {
          productId: p650,
          batchNo: 'CROSS-P650-COGS',
          expiryDate: '2027-11-30',
          qtyUnits: 5,
          freeUnits: 1,
          unitCode: 'pack',
          ptrPaise: 2500,
          mrpPaise: 3600,
          taxRateBp: 1200,
        },
      ],
    })
    expect(created.status).toBe(200)
    const purchaseId = created.body.purchase.id as string
    const posted = await post(h, s.owner, `/api/purchases/${purchaseId}/post`, { idempotencyKey: 'cross-t2c-post' })
    expect(posted.status).toBe(200)
    const lot = posted.body.lots[0]
    expect(lot.landed_cost_micros).toBe(208333333)
    expect(stateQty(h.db, lot.id, 'saleable')).toBe(60)

    // Sell 2 packs from the new lot explicitly (the demo lot DP650-A expires earlier, so
    // FEFO alone would not reach this batch): 2 × ₹36 = ₹72 incl. tax; COGS 20 × 208.333333 → 4167.
    const sale = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t2c-sale',
      items: [{ productId: p650, unitCode: 'pack', qtyUnits: 2, lots: [{ lotId: lot.id, qtyBase: 20 }] }],
      tenders: [{ mode: 'cash', amountPaise: 7200 }],
    })
    expect(sale.status).toBe(200)
    expect(sale.body.sale).toMatchObject({ status: 'posted', gross_paise: 7200, total_paise: 7200, cogs_paise: 4167 })
    expect(sale.body.lines[0].lots).toEqual([
      expect.objectContaining({ lot_id: lot.id, qty_base: 20, unit_cost_micros: 208333333, cogs_paise: 4167, batch_snapshot: 'CROSS-P650-COGS' }),
    ])
    // The existing earlier-expiry demo lot was not touched by the explicit allocation.
    expect(stateQty(h.db, lotId(h, 'DP650-A'), 'saleable')).toBe(80)
    expect(stateQty(h.db, lot.id, 'saleable')).toBe(40)

    // Profit uses the purchase landed cost as COGS, not the demo lot cost.
    const profit = await get(h, s.owner, `/api/reports/profit?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(profit.status).toBe(200)
    expect(profit.body).toMatchObject({ revenueExTaxPaise: 6429, cogsPaise: 4167, grossProfitPaise: 2262, missingCostFlag: false })
    expect(profit.body.sales).toMatchObject({ lineCount: 1, taxablePaise: 6429, cogsPaise: 4167 })
    expect(profit.body.byLot).toEqual([expect.objectContaining({ lotId: lot.id, qtySoldBase: 20, cogsPaise: 4167 })])

    // Inventory valuation drops by exactly the COGS (purchase cost + sale cost net to 12500 - 4167 = 8333).
    const inventoryAfter = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventoryAfter.body.movementSummary.reconciles).toBe(true)
    expect(inventoryAfter.body.totals.qtyBase).toBe(beforeQty + 40)
    expect(inventoryAfter.body.totals.costValuePaise).toBe(beforeCost + 8333)
    expect(beforeCost + 12500 - inventoryAfter.body.totals.costValuePaise).toBe(profit.body.cogsPaise)
    const lotRow = inventoryAfter.body.lots.find((l: { lotId: string }) => l.lotId === lot.id)
    expect(lotRow).toMatchObject({ batchNo: 'CROSS-P650-COGS', totalQtyBase: 40, costValuePaise: 8333 })
    expect(lotRow.states.saleable).toBe(40)

    // The sale is a real tax invoice and the purchase register still reconciles.
    const tax = await get(h, s.owner, `/api/reports/tax?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(tax.body.reconciliation.reconciles).toBe(true)
    expect(tax.body.registers.sales.rows).toHaveLength(1)
    expect(tax.body.registers.sales.rows[0]).toMatchObject({ documentNo: 'DEMO0001', taxablePaise: 6429, taxPaise: 771, totalPaise: 7200 })
    expect(tax.body.registers.purchases.rows).toHaveLength(1)

    // Dashboard shows the sale and the still-unpaid ₹140 supplier bill side by side.
    const dash = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash.body.sales).toMatchObject({ count: 1, totalPaise: 7200, cogsPaise: 4167 })
    expect(dash.body.supplierDuesPaise).toBe(14000)
    expect(dash.body.customerDuesPaise).toBe(0)
  })
})


// ────────────────────────────────────────────────────────────────────────────
// 3. Credit sale → customer receipt/allocation → credit limit freed
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: credit sale → customer payment/allocation → credit limit freed', () => {
  it('derives the credit limit from the customer ledger, frees it with a bank receipt, and reconciles dues, aging and collections', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'accountant'])

    const cust = await post(h, s.owner, '/api/customers', {
      name: 'Cross Module Credit Customer',
      phone: '9000000777',
      type: 'individual',
      state: '27',
      address: '7 Synthetic Lane',
      creditLimitPaise: 9000,
      consent: true,
    })
    expect(cust.status).toBe(200)
    expect(cust.body).toMatchObject({ creditLimitPaise: 9000, outstandingPaise: 9000 - 9000 })
    const custId = cust.body.id as string

    const paraId = productId(h, 'DEMO-PARA-500')
    const lotA = lotId(h, 'DP500-A')

    // ---- Credit sale 1: 3 packs @ ₹30 = ₹90, exactly the ₹90 limit. ----
    const sale1 = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t3-credit-1',
      customerId: custId,
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 3 }],
      tenders: [{ mode: 'credit', amountPaise: 9000 }],
    })
    expect(sale1.status).toBe(200)
    expect(sale1.body.sale).toMatchObject({ status: 'posted', customer_id: custId, total_paise: 9000, cogs_paise: 54 })
    expect(sale1.body.tenders[0]).toMatchObject({ mode: 'credit', amount_paise: 9000, status: 'confirmed' })
    const sale1Id = sale1.body.sale.id as string
    // A credit sale creates a customer ledger row, not a cash movement.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(90)

    const ledger1 = await get(h, s.accountant, `/api/ledger/customer/${custId}`)
    expect(ledger1.status).toBe(200)
    expect(ledger1.body).toMatchObject({ totalOutstandingPaise: 9000, totalBalancePaise: 9000, totalUnappliedPaise: 0, reconciles: true })
    const invoiceEntry = ledger1.body.entries[0]
    expect(invoiceEntry).toMatchObject({ entryType: 'sale', docType: 'sale', docId: sale1Id, docNo: 'DEMO0001', amountPaise: 9000, outstandingPaise: 9000 })
    const invoiceEntryId = invoiceEntry.id as string

    // ---- Limit is exhausted: a further ₹30 credit sale is rejected before any write. ----
    const overLimit = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t3-credit-over',
      customerId: custId,
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: 3000 }],
    })
    expect(overLimit.status).toBe(409)
    expect(overLimit.body.error.code).toBe('CREDIT_LIMIT_EXCEEDED')
    expect(overLimit.body.error.details).toMatchObject({ creditLimitPaise: 9000, outstandingPaise: 9000, creditTotalPaise: 3000, availablePaise: 0 })
    expect(stateQty(h.db, lotA, 'saleable')).toBe(90)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(1)

    // ---- Customer pays ₹30 by bank, allocated to invoice 1. ----
    const pay1 = await post(h, s.accountant, '/api/payments', {
      partyType: 'customer',
      partyId: custId,
      amountPaise: 3000,
      mode: 'bank',
      reference: 'NEFT-CROSS-CUST-001',
      allocations: [{ entryId: invoiceEntryId, amountPaise: 3000 }],
      idempotencyKey: 'cross-t3-pay-1',
    })
    expect(pay1.status).toBe(200)
    expect(pay1.body).toMatchObject({ allocatedPaise: 3000, unappliedPaise: 0, ledgerBalancePaise: 6000 })
    expect(pay1.body.payment).toMatchObject({ partyType: 'customer', mode: 'bank', status: 'confirmed', amountPaise: 3000 })
    // A bank receipt is not a drawer movement.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(0)

    // Ledger now: invoice ₹90 - receipt ₹30 = ₹60 outstanding; the bill's allocation is visible.
    const ledger2 = await get(h, s.accountant, `/api/ledger/customer/${custId}`)
    expect(ledger2.body).toMatchObject({ totalOutstandingPaise: 6000, totalBalancePaise: 6000, totalUnappliedPaise: 0, reconciles: true })
    const billAfterPay = ledger2.body.entries.find((e: { id: string }) => e.id === invoiceEntryId)
    expect(billAfterPay).toMatchObject({ amountPaise: 9000, allocatedPaise: 3000, outstandingPaise: 6000 })
    expect(billAfterPay.allocations).toEqual([expect.objectContaining({ amountPaise: 3000, mode: 'bank', reference: 'NEFT-CROSS-CUST-001', paymentStatus: 'confirmed' })])

    // Dues / aging / dashboard agree on ₹60; the bank receipt is a ₹30 collection, not a tender.
    const aging2 = await get(h, s.accountant, `/api/ledger/aging?partyType=customer&asOf=${BUSINESS_DATE}`)
    expect(aging2.body.totalOutstandingPaise).toBe(6000)
    expect(aging2.body.totals['0-30']).toBe(6000)
    expect(aging2.body.parties[0]).toMatchObject({ partyId: custId, totalOutstandingPaise: 6000 })
    const dash2 = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash2.body.customerDuesPaise).toBe(6000)
    expect(dash2.body.collections).toMatchObject({
      totalPaise: 3000,
      customerPaymentsPaise: 3000,
      customerPaymentCount: 1,
      confirmedTenderCollectionsPaise: 0,
      creditIsNotCollection: true,
    })

    // ---- Limit is freed by the net ledger balance: another ₹30 credit sale now succeeds. ----
    const sale2 = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t3-credit-2',
      customerId: custId,
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: 3000 }],
    })
    expect(sale2.status).toBe(200)
    expect(sale2.body.sale).toMatchObject({ customer_id: custId, total_paise: 3000, cogs_paise: 18 })
    expect(stateQty(h.db, lotA, 'saleable')).toBe(80)

    // The freed limit is fully used again: a third ₹30 credit sale is refused.
    const overAgain = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t3-credit-over-2',
      customerId: custId,
      items: [{ productId: paraId, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: 3000 }],
    })
    expect(overAgain.status).toBe(409)
    expect(overAgain.body.error.code).toBe('CREDIT_LIMIT_EXCEEDED')
    expect(overAgain.body.error.details).toMatchObject({ creditLimitPaise: 9000, outstandingPaise: 9000, availablePaise: 0 })
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(2)

    // Final ledger: two invoices (₹90 + ₹30) less the ₹30 receipt = ₹90 outstanding, fully allocated.
    const ledger3 = await get(h, s.accountant, `/api/ledger/customer/${custId}`)
    expect(ledger3.body).toMatchObject({ totalOutstandingPaise: 9000, totalBalancePaise: 9000, totalUnappliedPaise: 0, reconciles: true })
    expect(ledger3.body.entries.map((e: { entryType: string; amountPaise: number; outstandingPaise: number }) => [e.entryType, e.amountPaise, e.outstandingPaise])).toEqual([
      ['sale', 9000, 6000],
      ['payment_receipt', -3000, 0],
      ['sale', 3000, 3000],
    ])
    const aging3 = await get(h, s.accountant, `/api/ledger/aging?partyType=customer&asOf=${BUSINESS_DATE}`)
    expect(aging3.body.totalOutstandingPaise).toBe(9000)
    expect(aging3.body.totals['0-30']).toBe(9000)

    const customer = await get(h, s.owner, `/api/customers/${custId}`)
    expect(customer.status).toBe(200)
    expect(customer.body).toMatchObject({ creditLimitPaise: 9000, outstandingPaise: 9000, balancePaise: 9000 })
    expect(customer.body.ledger).toMatchObject({ balancePaise: 9000, outstandingPaise: 9000, debitsPaise: 12000, creditsPaise: 3000 })
    expect(customer.body.payments).toHaveLength(1)

    const dash3 = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dash3.body.customerDuesPaise).toBe(9000)
    expect(dash3.body.collections).toMatchObject({ totalPaise: 3000, customerPaymentsPaise: 3000, confirmedTenderCollectionsPaise: 0 })

    // Sales and tender reports include both credit sales (₹120) and never count them as collections.
    const salesReport = await get(h, s.owner, `/api/reports/sales?from=${BUSINESS_DATE}&to=${BUSINESS_DATE}`)
    expect(salesReport.body.summary).toMatchObject({ count: 2, grossPaise: 12000, totalPaise: 12000, cogsPaise: 72 })
    const creditTenders = await get(h, s.owner, `/api/tenders?date=${BUSINESS_DATE}&mode=credit`)
    expect(creditTenders.status).toBe(200)
    expect(creditTenders.body.total).toBe(2)
    expect(creditTenders.body.summary).toMatchObject({ count: 2, amountPaise: 12000 })
    expect(creditTenders.body.items.every((t: { status: string; mode: string }) => t.status === 'confirmed' && t.mode === 'credit')).toBe(true)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 4. Pending digital tender → confirm/fail → no cash movement; close unaffected
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: pending digital tenders → confirm/fail → shift close unaffected', () => {
  it('keeps pending/failed/confirmed digital tenders out of the drawer, lists them for reconciliation, and closes on cash only', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])

    // The seeded shift is already open with a ₹2,000 float. It needs no reopening here.
    const current = await get(h, s.cashier, '/api/shifts/current')
    expect(current.status).toBe(200)
    expect(current.body.expectedCashPaise).toBe(200000)
    const shiftId = current.body.shift.id as string

    const vitc = productId(h, 'DEMO-VITC-500')
    const lotA = lotId(h, 'VC-A')

    // Sale A: 2 packs @ ₹42 = ₹84; ₹34 cash + ₹50 pending UPI.
    const saleA = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t4-sale-a',
      items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 2 }],
      tenders: [
        { mode: 'cash', amountPaise: 3400, tenderedPaise: 3400 },
        { mode: 'upi', amountPaise: 5000, reference: 'UPI-CROSS-PENDING-1' },
      ],
    })
    expect(saleA.status).toBe(200)
    expect(saleA.body.sale).toMatchObject({ total_paise: 8400, status: 'posted' })
    expect(saleA.body.warnings).toEqual([expect.objectContaining({ code: 'PENDING_TENDER', mode: 'upi', amountPaise: 5000 })])
    const upiTender = saleA.body.tenders.find((t: { mode: string }) => t.mode === 'upi')
    expect(upiTender).toMatchObject({ mode: 'upi', status: 'pending', amount_paise: 5000, reference: 'UPI-CROSS-PENDING-1' })

    // Sale B: 1 pack @ ₹42 on a pending card tender. Only the ₹34 cash from sale A is in the drawer.
    const saleB = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t4-sale-b',
      items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 1 }],
      tenders: [{ mode: 'card', amountPaise: 4200, reference: 'CARD-CROSS-PENDING-1' }],
    })
    expect(saleB.status).toBe(200)
    expect(saleB.body.sale).toMatchObject({ total_paise: 4200, status: 'posted' })
    expect(saleB.body.warnings).toEqual([expect.objectContaining({ code: 'PENDING_TENDER', mode: 'card', amountPaise: 4200 })])
    const cardTender = saleB.body.tenders[0]
    expect(cardTender).toMatchObject({ mode: 'card', status: 'pending', amount_paise: 4200 })
    expect(stateQty(h.db, lotA, 'saleable')).toBe(120)

    // Cash ledger: one ₹34 cash_sale movement; no ledger row; no movement for either pending digital tender.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, "SELECT COALESCE(SUM(amount_paise), 0) FROM cash_movements WHERE type = 'cash_sale'")).toBe(3400)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)

    // ---- Before resolution: shift/drawer ignore the ₹92 pending digital; lists expose it. ----
    const summaryBefore = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(summaryBefore.status).toBe(200)
    expect(summaryBefore.body).toMatchObject({ openingCashPaise: 200000, netCashMovementsPaise: 3400, expectedCashPaise: 203400, salesCount: 2, totalSalesPaise: 12600 })
    expect(summaryBefore.body.pendingDigital).toMatchObject({ count: 2, amountPaise: 9200, excludedFromCash: true })
    expect(summaryBefore.body.pendingDigitalPaise).toBe(9200)
    expect(summaryBefore.body.reconciliation.pendingDigitalExcludedFromCash).toBe(true)

    const dashBefore = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dashBefore.body.pendingDigital).toMatchObject({ count: 2, amountPaise: 9200, excludedFromCollections: true })
    expect(dashBefore.body.collections).toMatchObject({ totalPaise: 3400, confirmedTenderCollectionsPaise: 3400 })
    expect(dashBefore.body.sales).toMatchObject({ count: 2, totalPaise: 12600 })
    // RPT-01 drill-down link is real and points at the same pending tenders.
    const drill = await get(h, s.owner, dashBefore.body.drillDowns.pendingDigital as string)
    expect(drill.status).toBe(200)
    expect(drill.body.total).toBe(2)
    expect(drill.body.summary.pendingDigital).toMatchObject({ count: 2, amountPaise: 9200 })
    expect(drill.body.items.map((t: { mode: string; status: string; amountPaise: number }) => [t.mode, t.status, t.amountPaise]).sort()).toEqual([
      ['card', 'pending', 4200],
      ['upi', 'pending', 5000],
    ])

    const pendingList = await get(h, s.owner, `/api/tenders?pendingDigital=1&date=${BUSINESS_DATE}`)
    expect(pendingList.status).toBe(200)
    expect(pendingList.body.total).toBe(2)
    expect(pendingList.body.summary).toMatchObject({ count: 2, amountPaise: 9200 })
    expect(pendingList.body.items.map((t: { mode: string }) => t.mode).sort()).toEqual(['card', 'upi'])

    // ---- Resolve: confirm the card tender, fail the UPI tender. Neither touches cash. ----
    const confirmed = await post(h, s.cashier, `/api/tenders/${cardTender.id}/confirm`, { reference: 'CARD-CROSS-SETTLED-1' })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.tender).toMatchObject({ status: 'confirmed', provider_status: 'manual_confirmed', reference: 'CARD-CROSS-SETTLED-1' })
    expect(confirmed.body.sale).toMatchObject({ id: saleB.body.sale.id, status: 'posted', invoice_no: 'DEMO0002' })
    expect(confirmed.body.events.map((e: { action: string }) => e.action)).toEqual(['recorded', 'confirmed'])

    const failed = await post(h, s.cashier, `/api/tenders/${upiTender.id}/fail`, { note: 'Customer cancelled the UPI request' })
    expect(failed.status).toBe(200)
    expect(failed.body.tender).toMatchObject({ status: 'failed', provider_status: 'manual_failed', reference: 'UPI-CROSS-PENDING-1' })
    expect(failed.body.events.map((e: { action: string }) => e.action)).toEqual(['recorded', 'failed'])

    // No cash or ledger movement from resolving tenders; the sale stays posted.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) FROM ledger_entries')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM cash_movements WHERE type IN ('tender_confirmed','tender_failed')")).toBe(0)
    expect((await get(h, s.cashier, `/api/sales/${saleB.body.sale.id}`)).body.sale.status).toBe('posted')

    // Idempotent repeats add no events; terminal states cannot be flipped.
    const confirmedAgain = await post(h, s.cashier, `/api/tenders/${cardTender.id}/confirm`, {})
    expect(confirmedAgain.status).toBe(200)
    expect(confirmedAgain.body.events).toHaveLength(2)
    const failedAgain = await post(h, s.cashier, `/api/tenders/${upiTender.id}/fail`, {})
    expect(failedAgain.status).toBe(200)
    expect(failedAgain.body.events).toHaveLength(2)
    const confirmFailed = await post(h, s.cashier, `/api/tenders/${upiTender.id}/confirm`, {})
    expect(confirmFailed.status).toBe(409)
    expect(confirmFailed.body.error.code).toBe('TENDER_NOT_CONFIRMABLE')
    const failConfirmed = await post(h, s.cashier, `/api/tenders/${cardTender.id}/fail`, {})
    expect(failConfirmed.status).toBe(409)
    expect(failConfirmed.body.error.code).toBe('TENDER_ALREADY_CONFIRMED')

    // ---- After resolution: pending list empties, collections reflect only the confirmed tender. ----
    const pendingAfter = await get(h, s.owner, `/api/tenders?pendingDigital=1&date=${BUSINESS_DATE}`)
    expect(pendingAfter.body.total).toBe(0)
    expect(pendingAfter.body.items).toEqual([])
    const allTenders = await get(h, s.owner, `/api/tenders?date=${BUSINESS_DATE}`)
    expect(allTenders.body.total).toBe(3)
    const byStatus = Object.fromEntries(allTenders.body.summary.byStatus.map((r: { status: string; count: number; amountPaise: number }) => [r.status, [r.count, r.amountPaise]]))
    expect(byStatus).toEqual({ confirmed: [2, 7600], failed: [1, 5000] })

    const dashAfter = await get(h, s.owner, `/api/reports/dashboard?date=${BUSINESS_DATE}`)
    expect(dashAfter.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(dashAfter.body.pendingDigitalPaise).toBe(0)
    // ₹34 cash + ₹42 confirmed card = ₹76 collected; the failed ₹50 UPI is never a collection.
    expect(dashAfter.body.collections).toMatchObject({ totalPaise: 7600, confirmedTenderCollectionsPaise: 7600, customerPaymentsPaise: 0 })
    expect(dashAfter.body.sales).toMatchObject({ count: 2, totalPaise: 12600 })

    const summaryAfter = await get(h, s.owner, `/api/shifts/${shiftId}/summary`)
    expect(summaryAfter.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect(summaryAfter.body).toMatchObject({ openingCashPaise: 200000, netCashMovementsPaise: 3400, expectedCashPaise: 203400, salesCount: 2, totalSalesPaise: 12600 })
    expect(Object.fromEntries(summaryAfter.body.tenderTotalsByModeStatus.map((t: { mode: string; status: string; amountPaise: number }) => [`${t.mode}:${t.status}`, t.amountPaise]))).toEqual({
      'card:confirmed': 4200,
      'cash:confirmed': 3400,
      'upi:failed': 5000,
    })

    // ---- Close on cash only: counted ₹2,034 vs expected ₹2,034 → zero variance. ----
    const closed = await post(h, s.cashier, `/api/shifts/${shiftId}/close`, { countedCashPaise: 203400, idempotencyKey: 'cross-t4-close' })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({ expectedCashPaise: 203400, countedCashPaise: 203400, variancePaise: 0 })
    expect(closed.body.shift.status).toBe('closed')
    expect(closed.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect(closed.body.pendingDigital).toMatchObject({ count: 0, amountPaise: 0 })
    expect((await get(h, s.owner, '/api/shifts/current')).body.shift).toBeNull()
    // No row was added by confirm/fail/close: only the single cash sale touches the drawer.
    expect(count(h.db, 'SELECT COUNT(*) FROM cash_movements WHERE shift_id = ?', shiftId)).toBe(1)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 5. Reservation seam: reserved stock leaves the saleable pool, release restores it
// ────────────────────────────────────────────────────────────────────────────

describe('cross-module: an active stock reservation blocks FEFO sale availability until released', () => {
  it('keeps reserved tablets out of the POS saleable pool and returns them to saleable on release', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])

    const vitc = productId(h, 'DEMO-VITC-500')
    const lotA = lotId(h, 'VC-A') // 150 tablets saleable
    expect(stateQty(h.db, lotA, 'saleable')).toBe(150)

    // Reserve 100 of the 150 tablets for a synthetic counter hold.
    const reserved = await post(h, s.owner, '/api/reservations', {
      lotId: lotA,
      qtyBase: 100,
      sourceType: 'manual',
      sourceId: 'cross-t5-hold',
      expiresAt: '2027-01-01T00:00:00.000Z',
    })
    expect(reserved.status).toBe(200)
    const reservationId = reserved.body.reservation.id as string
    expect(reserved.body.reservation).toMatchObject({ status: 'active', qtyBase: 100, lotId: lotA })
    expect(reserved.body.balances).toMatchObject({ saleable: 50, reserved: 100 })
    expect(stateQty(h.db, lotA, 'saleable')).toBe(50)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(100)

    // FEFO sees only the 50 unreserved tablets: 6 packs (60 tablets) is 10 short and must not oversell.
    const tooMany = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t5-sale-over',
      items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 6 }],
      tenders: [{ mode: 'cash', amountPaise: 25200 }],
    })
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error.code).toBe('INSUFFICIENT_STOCK')
    expect(tooMany.body.error.details).toMatchObject({ requestedBase: 60, shortfallBase: 10 })
    expect(tooMany.body.error.details.eligibleLots).toEqual([expect.objectContaining({ lotId: lotA, saleable: 50 })])
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(50)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(100)

    // Exactly the unreserved 50 tablets can be sold.
    const five = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t5-sale-5',
      items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 5 }],
      tenders: [{ mode: 'cash', amountPaise: 21000 }],
    })
    expect(five.status).toBe(200)
    expect(five.body.sale).toMatchObject({ total_paise: 21000, status: 'posted' })
    expect(stateQty(h.db, lotA, 'saleable')).toBe(0)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(100)

    // Inventory valuation still counts reserved stock as on hand, but reports it separately from saleable.
    const inventory = await get(h, s.owner, `/api/reports/inventory?asOf=${BUSINESS_DATE}`)
    expect(inventory.body.movementSummary.reconciles).toBe(true)
    const row = inventory.body.lots.find((l: { lotId: string }) => l.lotId === lotA)
    expect(row.states).toMatchObject({ saleable: 0, reserved: 100 })
    expect(row.totalQtyBase).toBe(100)

    // Release the hold: the 100 tablets return to the saleable pool and can now be sold.
    const released = await post(h, s.owner, `/api/reservations/${reservationId}/release`, { reason: 'Counter hold no longer needed' })
    expect(released.status).toBe(200)
    expect(released.body.reservation).toMatchObject({ id: reservationId, status: 'released', qtyBase: 100 })
    expect(released.body.reservation.releasedAt).toBeTruthy()
    expect(released.body.balances).toMatchObject({ saleable: 100, reserved: 0 })
    expect(stateQty(h.db, lotA, 'saleable')).toBe(100)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(0)

    const sellAgain = await post(h, s.cashier, '/api/sales', {
      idempotencyKey: 'cross-t5-sale-5-again',
      items: [{ productId: vitc, unitCode: 'pack', qtyUnits: 5 }],
      tenders: [{ mode: 'cash', amountPaise: 21000 }],
    })
    expect(sellAgain.status).toBe(200)
    expect(stateQty(h.db, lotA, 'saleable')).toBe(50)
    expect(stateQty(h.db, lotA, 'reserved')).toBe(0)

    const active = await get(h, s.owner, '/api/reservations?status=active')
    expect(active.body.total).toBe(0)
    const releasedList = await get(h, s.owner, '/api/reservations?status=released')
    expect(releasedList.body.items.map((r: { id: string; status: string }) => [r.id, r.status])).toEqual([[reservationId, 'released']])
  })
})
