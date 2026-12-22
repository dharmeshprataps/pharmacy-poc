import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { closeOpenShifts, insertCashMovement, insertSale, seedLookup } from './finance-fixtures'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('FIN-01 / FIN-03 shift open, expenses and daily close', () => {
  it('reconciles opening ₹1000 + cash ₹300 - refund ₹50 - expense ₹100 = ₹1150; variance -₹10 needs a reason; pending UPI is excluded and close is final', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)

    expect(ids.openShiftId).toBeTruthy()
    const seedShiftId = ids.openShiftId as string

    // The seeded shift opens at ₹2000 with no movements; cashier closes it with no variance (idempotency key required).
    const seedCloseBody = { countedCashPaise: 200000, idempotencyKey: 'seed-close-1' }
    const seedClose = await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(cashier)).send(seedCloseBody)
    expect(seedClose.status).toBe(200)
    expect(seedClose.body.variancePaise).toBe(0)
    expect(seedClose.body.shift.status).toBe('closed')
    expect(seedClose.body.expectedCashPaise).toBe(200000)
    expect(seedClose.body.sales.cogsPaise).toBeUndefined() // cashier lacks report.financial/report.profit
    expect(seedClose.body.cogsRedacted).toBe(true)

    // Replaying the same close key returns the original response and writes no second close/audit.
    const seedCloseReplay = await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(cashier)).send(seedCloseBody)
    expect(seedCloseReplay.status).toBe(200)
    expect(seedCloseReplay.body.shift).toMatchObject({ id: seedShiftId, status: 'closed', closedAt: seedClose.body.shift.closedAt })
    expect(seedCloseReplay.body.variancePaise).toBe(0)
    expect(Number((h.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'shift.closed' AND entity_id = ?").get(seedShiftId) as { c: number }).c)).toBe(1)

    // Current shift is now null.
    const none = await request(h.app).get('/api/shifts/current').set(authHeaders(cashier))
    expect(none.status).toBe(200)
    expect(none.body.shift).toBeNull()
    expect(none.body.expectedCashPaise).toBeNull()

    // Double close with a different key is rejected; the same key with a different payload is an idempotency conflict.
    const doubleSeedClose = await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(cashier)).send({ countedCashPaise: 200000, idempotencyKey: 'seed-close-2' })
    expect(doubleSeedClose.status).toBe(409)
    expect(doubleSeedClose.body.error.code).toBe('SHIFT_ALREADY_CLOSED')
    const conflictingSeedClose = await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(cashier)).send({ countedCashPaise: 199000, idempotencyKey: 'seed-close-1' })
    expect(conflictingSeedClose.status).toBe(409)
    expect(conflictingSeedClose.body.error.code).toBe('IDEMPOTENCY_CONFLICT')

    // Open a fresh shift with ₹1000.
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 100000, notes: 'Main counter morning' })
    expect(opened.status).toBe(200)
    expect(opened.body.shift).toMatchObject({ status: 'open', openingCashPaise: 100000, notes: 'Main counter morning', openedBy: ids.ownerId })
    expect(opened.body.expectedCashPaise).toBe(100000)
    const shiftId = opened.body.shift.id as string

    // Opening cash is mirrored as an 'opening' cash movement.
    const openingRows = h.db.prepare("SELECT * FROM cash_movements WHERE shift_id = ? AND type = 'opening'").all(shiftId) as Array<Record<string, any>>
    expect(openingRows).toHaveLength(1)
    expect(openingRows[0]).toMatchObject({ amount_paise: 100000, reference_type: 'shift', reference_id: shiftId, created_by: ids.ownerId })

    // A second open shift is rejected.
    const secondOpen = await request(h.app).post('/api/shifts/open').set(authHeaders(cashier)).send({ openingCashPaise: 5000 })
    expect(secondOpen.status).toBe(409)
    expect(secondOpen.body.error.code).toBe('SHIFT_ALREADY_OPEN')

    // Fixture sales on this shift: a confirmed cash sale ₹300 and a pending UPI sale ₹500.
    const cashSale = insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-1001',
      businessDate: '2026-12-22',
      shiftId,
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [
        {
          productId: ids.productIds['DEMO-PARA-500'],
          productSnapshot: { name: 'Demo Para 500' },
          hsn: '30049099',
          taxRateBp: 1200,
          qtyBase: 5,
          qtyUnits: 1,
          unitPricePaise: 30000,
          taxablePaise: 26786,
          cgstPaise: 1607,
          sgstPaise: 1607,
          lineTotalPaise: 30000,
          cogsPaise: 15000,
        },
      ],
      tenders: [{ mode: 'cash', amountPaise: 30000 }],
    })
    insertCashMovement(h.db, { storeId: ids.storeId, shiftId, type: 'sale', amountPaise: 30000, referenceType: 'sale', referenceId: cashSale.saleId, createdBy: ids.cashierId, createdAt: '2026-12-22T09:10:00.000Z' })

    insertSale(h.db, {
      storeId: ids.storeId,
      invoiceNo: 'FIX-1002',
      businessDate: '2026-12-22',
      shiftId,
      createdBy: ids.cashierId,
      customerSnapshot: {},
      lines: [
        {
          productId: ids.productIds['DEMO-VITC-500'],
          productSnapshot: { name: 'Demo Vitamin C' },
          hsn: '30045090',
          taxRateBp: 1200,
          qtyBase: 10,
          qtyUnits: 1,
          unitPricePaise: 50000,
          taxablePaise: 44643,
          cgstPaise: 2679,
          sgstPaise: 2678,
          lineTotalPaise: 50000,
          cogsPaise: 20000,
        },
      ],
      tenders: [{ mode: 'upi', amountPaise: 50000, status: 'pending', reference: 'UPI-PENDING-1' }],
    })

    // Refund cash movement ₹50 (sales/returns coder writes this directly; no customer payable here).
    insertCashMovement(h.db, { storeId: ids.storeId, shiftId, type: 'refund', amountPaise: -5000, referenceType: 'sale_return', referenceId: 'FIX-RET-1', note: 'Cash refund', createdBy: ids.cashierId, createdAt: '2026-12-22T09:20:00.000Z' })

    // Expense ₹100 via API (owner has expense.manage).
    const expense = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Cleaning', amountPaise: 10000, note: 'Shop cleaning', paidTo: 'Demo Vendor', idempotencyKey: 'exp-cleaning-1' })
    expect(expense.status).toBe(200)
    expect(expense.body.expense).toMatchObject({ category: 'Cleaning', amountPaise: 10000, shiftId, paidTo: 'Demo Vendor' })
    expect(expense.body.expectedCashPaise).toBe(115000)

    // Expense created a negative cash movement of type expense.
    const expenseCash = h.db.prepare("SELECT * FROM cash_movements WHERE shift_id = ? AND type = 'expense'").all(shiftId) as Array<Record<string, any>>
    expect(expenseCash).toHaveLength(1)
    expect(expenseCash[0]).toMatchObject({ amount_paise: -10000, reference_type: 'expense', reference_id: expense.body.expense.id })

    // Shift summary: expected = 1000 + 300 - 50 - 100 = 1150; pending UPI 500 is shown but excluded.
    const summary = await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(owner))
    expect(summary.status).toBe(200)
    expect(summary.body.openingCashPaise).toBe(100000)
    expect(summary.body.netCashMovementsPaise).toBe(15000)
    expect(summary.body.expectedCashPaise).toBe(115000)
    expect(summary.body.computedExpectedCashPaise).toBe(115000)
    expect(summary.body.refundsPaise).toBe(5000)
    expect(summary.body.refundCashMovementPaise).toBe(-5000)
    expect(summary.body.expensesTotalPaise).toBe(10000)
    expect(summary.body.cashMovementExpensesPaise).toBe(10000)
    expect(summary.body.reconciliation.expenseRowsMatchCashMovements).toBe(true)
    expect(summary.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect(summary.body.cashByType).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'opening', amountPaise: 100000 }),
        expect.objectContaining({ type: 'sale', amountPaise: 30000 }),
        expect.objectContaining({ type: 'refund', amountPaise: -5000 }),
        expect.objectContaining({ type: 'expense', amountPaise: -10000 }),
      ]),
    )
    // opening + sale + refund + expense
    expect(summary.body.cashMovements).toHaveLength(4)
    expect(summary.body.totalSalesPaise).toBe(80000)
    expect(summary.body.salesCount).toBe(2)
    // Owner holds report.financial/report.profit: COGS is present; cashier/pharmacist do not get it (tested below).
    expect(summary.body.sales.cogsPaise).toBe(35000)
    expect(summary.body.cogsRedacted).toBeUndefined()
    expect(summary.body.pendingDigital).toMatchObject({ count: 1, amountPaise: 50000, excludedFromCash: true })
    expect(summary.body.pendingDigitalPaise).toBe(50000)
    expect(summary.body.pendingDigitalCount).toBe(1)
    expect(summary.body.tenderTotals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: 'cash', confirmedPaise: 30000, pendingPaise: 0 }),
        expect.objectContaining({ mode: 'upi', confirmedPaise: 0, pendingPaise: 50000 }),
      ]),
    )
    expect(summary.body.variancePaise).toBeNull()

    // Move the injected clock to the evening so close timestamps come after the day's movements.
    h.setNow(new Date('2026-12-22T18:00:00.000Z'))

    // Closing with a variance but no reason is rejected and leaves the shift open.
    const noReason = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 114000, idempotencyKey: 'close-noreason-1' })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('VARIANCE_REASON_REQUIRED')
    expect(noReason.body.error.details).toMatchObject({ expectedCashPaise: 115000, countedCashPaise: 114000, variancePaise: -1000 })
    const blankReason = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 114000, varianceReason: '   ', idempotencyKey: 'close-blankreason-1' })
    expect(blankReason.status).toBe(400)
    expect((await request(h.app).get('/api/shifts/current').set(authHeaders(owner))).body.shift.id).toBe(shiftId)

    // Closing with a reason succeeds: counted 1140 vs expected 1150 -> variance -10.
    const closeBody = { countedCashPaise: 114000, varianceReason: 'Short by ten rupees', notes: 'Evening close', idempotencyKey: 'close-main-1' }
    const closed = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(owner)).send(closeBody)
    expect(closed.status).toBe(200)
    expect(closed.body.shift.status).toBe('closed')
    expect(closed.body.shift.closedBy).toBe(ids.ownerId)
    expect(closed.body.shift.varianceReason).toBe('Short by ten rupees')
    expect(closed.body.expectedCashPaise).toBe(115000)
    expect(closed.body.countedCashPaise).toBe(114000)
    expect(closed.body.variancePaise).toBe(-1000)
    expect(closed.body.computedVariancePaise).toBe(-1000)

    // Retry with the same key + payload replays the original close (no second close, no extra audit).
    const closeReplay = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(owner)).send(closeBody)
    expect(closeReplay.status).toBe(200)
    expect(closeReplay.body.shift).toMatchObject({ id: shiftId, status: 'closed', closedAt: closed.body.shift.closedAt, variancePaise: -1000 })
    expect(closeReplay.body.variancePaise).toBe(-1000)
    expect(closeReplay.body.expectedCashPaise).toBe(115000)
    expect(Number((h.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'shift.closed' AND entity_id = ?").get(shiftId) as { c: number }).c)).toBe(1)

    // Same key with a different payload is an idempotency conflict (checked before the already-closed check).
    const closeConflict = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(owner)).send({ ...closeBody, countedCashPaise: 115000, varianceReason: 'Oops' })
    expect(closeConflict.status).toBe(409)
    expect(closeConflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')

    // Second close with a different key rejected.
    const secondClose = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 115000, varianceReason: 'Oops', idempotencyKey: 'close-main-2' })
    expect(secondClose.status).toBe(409)
    expect(secondClose.body.error.code).toBe('SHIFT_ALREADY_CLOSED')

    // Post-close changes through the API are rejected.
    const postCloseExpense = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Late expense', amountPaise: 500, shiftId, idempotencyKey: 'exp-late-1' })
    expect(postCloseExpense.status).toBe(409)
    expect(postCloseExpense.body.error.code).toBe('SHIFT_CLOSED')
    const postClosePayment = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 1000, mode: 'cash', shiftId, idempotencyKey: 'post-close-payment-1' })
    expect(postClosePayment.status).toBe(409)
    expect(postClosePayment.body.error.code).toBe('SHIFT_CLOSED')

    // Migration v3 DB guard: a direct cash movement into the closed shift is rejected at the database layer,
    // so no post-close drift can be written even outside the service (the summary's drift detector stays as a
    // safety net for legacy rows written before the migration).
    expect(() => insertCashMovement(h.db, { storeId: ids.storeId, shiftId, type: 'receipt', amountPaise: 1000, note: 'Injected after close', createdAt: '2026-12-22T20:00:00.000Z' })).toThrow(/SHIFT_CLOSED/)
    const afterBlocked = await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(owner))
    expect(afterBlocked.status).toBe(200)
    expect(afterBlocked.body.expectedCashPaise).toBe(115000) // persisted close snapshot
    expect(afterBlocked.body.computedExpectedCashPaise).toBe(115000)
    expect(afterBlocked.body.computedVariancePaise).toBe(-1000)
    expect(afterBlocked.body.variancePaise).toBe(-1000)
    expect(afterBlocked.body.reconciliation.postCloseChangeDetected).toBe(false)
    expect(afterBlocked.body.reconciliation.postCloseCashMovements).toBe(0)
    expect(Number((h.db.prepare("SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ? AND created_at > ?").get(shiftId, closed.body.shift.closedAt) as { c: number }).c)).toBe(0)

    // No current shift after close; lists expose both closed shifts to permitted roles.
    expect((await request(h.app).get('/api/shifts/current').set(authHeaders(owner))).body.shift).toBeNull()
    const closedList = await request(h.app).get('/api/shifts?status=closed').set(authHeaders(accountant))
    expect(closedList.status).toBe(200)
    expect(closedList.body.total).toBe(2)
    expect(closedList.body.items.map((s: { id: string }) => s.id)).toEqual(expect.arrayContaining([seedShiftId, shiftId]))
    const closedItems = closedList.body.items as Array<Record<string, any>>
    expect(closedItems.find((s) => s.id === shiftId)).toMatchObject({ status: 'closed', variancePaise: -1000, countedCashPaise: 114000, expectedCashPaise: 115000 })
  })

  it('enforces shift/expense permissions and validations; only owner/accountant may record expenses', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const stock = await login(h.app, ...DEMO.stock)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)

    const seedShiftId = ids.openShiftId as string
    closeOpenShifts(h.db)

    // No open shift -> expense rejected.
    const noShift = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Rent', amountPaise: 5000, idempotencyKey: 'exp-rent-noshift-1' })
    expect(noShift.status).toBe(409)
    expect(noShift.body.error.code).toBe('NO_OPEN_SHIFT')

    // Cashier (shift.open) can open; stock clerk cannot.
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(cashier)).send({ openingCashPaise: 50000 })
    expect(opened.status).toBe(200)
    const shiftId = opened.body.shift.id as string
    expect((await request(h.app).post('/api/shifts/open').set(authHeaders(stock)).send({ openingCashPaise: 1000 })).status).toBe(403)

    // B2: GET /shifts/current is gated by shift/report permission, not merely authentication.
    // stock_clerk has no shift.*, report.* or expense.* permission and must not see opening/expected cash.
    const stockCurrent = await request(h.app).get('/api/shifts/current').set(authHeaders(stock))
    expect(stockCurrent.status).toBe(403)
    expect(stockCurrent.body.error.code).toBe('FORBIDDEN')
    for (const session of [owner, cashier, accountant, pharmacist]) {
      const cur = await request(h.app).get('/api/shifts/current').set(authHeaders(session))
      expect(cur.status).toBe(200)
      expect(cur.body.shift.id).toBe(shiftId)
      expect(typeof cur.body.expectedCashPaise).toBe('number')
    }

    // Cashier cannot record an expense without expense.manage.
    const cashierExpense = await request(h.app).post('/api/expenses').set(authHeaders(cashier)).send({ category: 'Tea', amountPaise: 500, idempotencyKey: 'exp-tea-1' })
    expect(cashierExpense.status).toBe(403)

    // Accountant has expense.manage.
    const expense = await request(h.app).post('/api/expenses').set(authHeaders(accountant)).send({ category: 'Rent', amountPaise: 12345, paidTo: 'Synthetic Landlord', idempotencyKey: 'exp-rent-1' })
    expect(expense.status).toBe(200)
    expect(expense.body.expense).toMatchObject({ category: 'Rent', amountPaise: 12345, shiftId, paidTo: 'Synthetic Landlord', createdBy: ids.accountantId })

    // Expense list permissions: cashier via shift.close can read; stock clerk cannot.
    const list = await request(h.app).get('/api/expenses').set(authHeaders(cashier))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(1)
    expect(list.body.items[0]).toMatchObject({ id: expense.body.expense.id, amountPaise: 12345, shiftId })
    expect((await request(h.app).get('/api/expenses').set(authHeaders(stock))).status).toBe(403)
    const byCategory = await request(h.app).get('/api/expenses?category=Rent&from=2026-12-22&to=2026-12-22').set(authHeaders(accountant))
    expect(byCategory.body.total).toBe(1)
    expect((await request(h.app).get('/api/expenses?category=Utilities').set(authHeaders(accountant))).body.total).toBe(0)

    // Expense validation.
    expect((await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Bad', amountPaise: 0, idempotencyKey: 'exp-bad-0' })).status).toBe(400)
    expect((await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Bad', amountPaise: -100, idempotencyKey: 'exp-bad-neg' })).status).toBe(400)
    expect((await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: '   ', amountPaise: 100, idempotencyKey: 'exp-bad-cat' })).status).toBe(400)
    // Explicitly pointing at the already-closed seeded shift is rejected.
    const closedShiftExpense = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Late', amountPaise: 100, shiftId: seedShiftId, idempotencyKey: 'exp-late-closed-1' })
    expect(closedShiftExpense.status).toBe(409)
    expect(closedShiftExpense.body.error.code).toBe('SHIFT_CLOSED')

    // Summary permissions.
    expect((await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(stock))).status).toBe(403)
    // Pharmacist role holds shift.open/shift.close in the canonical permission matrix.
    expect((await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(pharmacist))).status).toBe(200)
    // COGS gate on the shift summary: cashier (shift.close only) must not see sales.cogsPaise; report.profit /
    // report.financial holders do (pharmacist has report.profit, accountant has report.financial).
    const cashierSummary = await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(cashier))
    expect(cashierSummary.status).toBe(200)
    expect(cashierSummary.body.sales.cogsPaise).toBeUndefined()
    expect(cashierSummary.body.cogsRedacted).toBe(true)
    expect(cashierSummary.body.salesCount).toBe(0)
    expect(cashierSummary.body.expectedCashPaise).toBe(50000 - 12345)
    const ownerSummary = await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(owner))
    expect(ownerSummary.body.sales.cogsPaise).toBe(0)
    expect(ownerSummary.body.cogsRedacted).toBeUndefined()
    expect((await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get(`/api/shifts/${shiftId}/summary`).set(authHeaders(pharmacist))).body.sales.cogsPaise).toBe(0)
    expect((await request(h.app).get('/api/shifts/00000000-0000-0000-0000-000000000000/summary').set(authHeaders(owner))).status).toBe(404)

    // Listing shifts: stock clerk has no shift/report permissions; the other roles can list.
    expect((await request(h.app).get('/api/shifts').set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get('/api/shifts').set(authHeaders(cashier))).status).toBe(200)
    expect((await request(h.app).get('/api/shifts').set(authHeaders(pharmacist))).status).toBe(200)
    expect((await request(h.app).get('/api/shifts').set(authHeaders(stock))).status).toBe(403)
    // Unauthenticated requests are rejected.
    expect((await request(h.app).get('/api/shifts/current')).status).toBe(401)
    expect((await request(h.app).get('/api/expenses')).status).toBe(401)

    // Accountant cannot close a shift (no shift.close).
    const accountantClose = await request(h.app).post(`/api/shifts/${shiftId}/close`).set(authHeaders(accountant)).send({ countedCashPaise: 37655 })
    expect(accountantClose.status).toBe(403)
  })

  it('handles zero-variance close without a reason, rejects negative counts, invalid opening and unknown shifts', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, ...DEMO.owner)
    const ids = seedLookup(h.db)
    closeOpenShifts(h.db)

    // Opening cash validation.
    expect((await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: -1 })).status).toBe(400)
    expect((await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 1.5 })).status).toBe(400)
    // Zero opening is valid.
    const zeroOpen = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 0 })
    expect(zeroOpen.status).toBe(200)
    const zeroShiftId = zeroOpen.body.shift.id as string

    // Negative count rejected.
    expect((await request(h.app).post(`/api/shifts/${zeroShiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: -1, idempotencyKey: 'zero-close-neg' })).status).toBe(400)
    // Zero variance with no reason succeeds.
    const zeroClose = await request(h.app).post(`/api/shifts/${zeroShiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 0, idempotencyKey: 'zero-close-1' })
    expect(zeroClose.status).toBe(200)
    expect(zeroClose.body.variancePaise).toBe(0)
    expect(zeroClose.body.shift.varianceReason).toBeNull()

    // Variance with a reason on the next shift.
    const open2 = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 50000 })
    const shift2 = open2.body.shift.id as string
    const mismatchNoReason = await request(h.app).post(`/api/shifts/${shift2}/close`).set(authHeaders(owner)).send({ countedCashPaise: 49999, idempotencyKey: 'mismatch-noreason-1' })
    expect(mismatchNoReason.status).toBe(400)
    const mismatch = await request(h.app).post(`/api/shifts/${shift2}/close`).set(authHeaders(owner)).send({ countedCashPaise: 49999, varianceReason: 'One rupee short', idempotencyKey: 'mismatch-reason-1' })
    expect(mismatch.status).toBe(200)
    expect(mismatch.body.variancePaise).toBe(-1)
    expect(mismatch.body.shift.varianceReason).toBe('One rupee short')

    // Unknown shift close.
    expect((await request(h.app).post('/api/shifts/unknown-shift/close').set(authHeaders(owner)).send({ countedCashPaise: 0, idempotencyKey: 'unknown-close-1' })).status).toBe(404)
    // Invalid opening body.
    expect((await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({})).status).toBe(400)

    // Summary/list filters.
    const openList = await request(h.app).get('/api/shifts?status=open').set(authHeaders(owner))
    expect(openList.status).toBe(200)
    expect(openList.body.total).toBe(0)
    const closedByOwner = await request(h.app).get(`/api/shifts?openedBy=${ids.ownerId}`).set(authHeaders(owner))
    expect(closedByOwner.body.total).toBe(2)
    expect(closedByOwner.body.currentShiftId).toBeNull()
  })

  it('B5: expense postings are idempotent — a retry returns the original response and creates no duplicate expense or cash movement', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const seedShiftId = ids.openShiftId as string
    const count = (sql: string, ...params: unknown[]) => Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)

    const first = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Cleaning', amountPaise: 1200, note: 'Retry-safe expense', paidTo: 'Demo Vendor', idempotencyKey: 'exp-retry-1' })
    expect(first.status).toBe(200)
    const expenseId = first.body.expense.id as string
    expect(first.body.expense).toMatchObject({ category: 'Cleaning', amountPaise: 1200, shiftId: seedShiftId, note: 'Retry-safe expense', paidTo: 'Demo Vendor' })
    expect(first.body.expectedCashPaise).toBe(200000 - 1200)
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(1)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE reference_id = ?', expenseId)).toBe(1)

    // Identical retry: same response, no new expense row, no second negative cash movement.
    const retry = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Cleaning', amountPaise: 1200, note: 'Retry-safe expense', paidTo: 'Demo Vendor', idempotencyKey: 'exp-retry-1' })
    expect(retry.status).toBe(200)
    expect(retry.body.expense.id).toBe(expenseId)
    expect(retry.body.expectedCashPaise).toBe(200000 - 1200)
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(1)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(1)
    expect(count('SELECT COUNT(*) AS c FROM audit_events WHERE action = ? AND entity_id = ?', 'expense.created', expenseId)).toBe(1)

    // Same key with a different payload is an idempotency conflict and posts nothing.
    const conflict = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'Cleaning', amountPaise: 1300, note: 'Retry-safe expense', paidTo: 'Demo Vendor', idempotencyKey: 'exp-retry-1' })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(1)

    // The key is required for money postings (body or Idempotency-Key header).
    const noKey = await request(h.app).post('/api/expenses').set(authHeaders(owner)).send({ category: 'No key', amountPaise: 500 })
    expect(noKey.status).toBe(400)
    expect(noKey.body.error.code).toBe('VALIDATION_ERROR')
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(1)

    const viaHeader = await request(h.app)
      .post('/api/expenses')
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'exp-header-1' })
      .send({ category: 'Tea', amountPaise: 500 })
    expect(viaHeader.status).toBe(200)
    const headerExpenseId = viaHeader.body.expense.id as string
    const viaHeaderRetry = await request(h.app)
      .post('/api/expenses')
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'exp-header-1' })
      .send({ category: 'Tea', amountPaise: 500 })
    expect(viaHeaderRetry.status).toBe(200)
    expect(viaHeaderRetry.body.expense.id).toBe(headerExpenseId)
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(2)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(2)

    // Cash drawer reflects each expense exactly once: 2000 - 12 - 5 = 1983.
    const current = await request(h.app).get('/api/shifts/current').set(authHeaders(owner))
    expect(current.body.expectedCashPaise).toBe(200000 - 1200 - 500)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ? AND type = ?', seedShiftId, 'expense')).toBe(2)
    const listed = await request(h.app).get('/api/expenses').set(authHeaders(owner))
    expect(listed.body.total).toBe(2)
  })

  it('requires an idempotency key to close, supports header keys and open-shift retry keys, and enforces DB null/closed-shift guards', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const seedShiftId = ids.openShiftId as string
    const count = (sql: string, ...params: unknown[]) => Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)

    // A close without an idempotency key is rejected before anything is written.
    const noKeyClose = await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 200000 })
    expect(noKeyClose.status).toBe(400)
    expect(noKeyClose.body.error.code).toBe('VALIDATION_ERROR')
    expect((await request(h.app).get('/api/shifts/current').set(authHeaders(owner))).body.shift.id).toBe(seedShiftId)

    // Idempotency-Key header works for close; replay returns the same response, no second audit.
    const closeViaHeader = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/close`)
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'close-header-1' })
      .send({ countedCashPaise: 200000 })
    expect(closeViaHeader.status).toBe(200)
    const headerReplay = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/close`)
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'close-header-1' })
      .send({ countedCashPaise: 200000 })
    expect(headerReplay.status).toBe(200)
    expect(headerReplay.body.shift).toMatchObject({ id: seedShiftId, status: 'closed', closedAt: closeViaHeader.body.shift.closedAt })
    expect(count("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'shift.closed' AND entity_id = ?", seedShiftId)).toBe(1)

    // Open supports an optional retry key: replay returns the original shift, a different payload conflicts.
    const openBody = { openingCashPaise: 5000, notes: 'Open retry test', idempotencyKey: 'open-idem-1' }
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send(openBody)
    expect(opened.status).toBe(200)
    const openedId = opened.body.shift.id as string
    const openReplay = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send(openBody)
    expect(openReplay.status).toBe(200)
    expect(openReplay.body.shift.id).toBe(openedId)
    expect(count('SELECT COUNT(*) AS c FROM shifts')).toBe(2)
    const openConflict = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ ...openBody, openingCashPaise: 6000 })
    expect(openConflict.status).toBe(409)
    expect(openConflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    // A different open without a key still hits the single-open-shift guard.
    const secondOpen = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 7000 })
    expect(secondOpen.status).toBe(409)
    expect(secondOpen.body.error.code).toBe('SHIFT_ALREADY_OPEN')

    // ---- migration v3 DB guards: null-shift and closed-shift writes are rejected even outside the services ----
    const cashBefore = count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ?', seedShiftId)
    expect(() => insertCashMovement(h.db, { storeId: ids.storeId, shiftId: seedShiftId, type: 'receipt', amountPaise: 100, createdAt: '2026-12-22T20:00:00.000Z' })).toThrow(/SHIFT_CLOSED/)
    expect(() =>
      h.db
        .prepare('INSERT INTO expenses(id, store_id, shift_id, category, amount_paise, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('guard-exp-closed', ids.storeId, seedShiftId, 'Guard', 100, ids.ownerId, '2026-12-22T20:00:00.000Z'),
    ).toThrow(/SHIFT_CLOSED/)
    expect(() => h.db.prepare('UPDATE shifts SET opening_cash_paise = ? WHERE id = ?').run(1, seedShiftId)).toThrow(/SHIFT_CLOSED/)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(cashBefore)
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(0)

    expect(() =>
      insertCashMovement(h.db, { storeId: ids.storeId, shiftId: null as unknown as string, type: 'receipt', amountPaise: 100, createdAt: '2026-12-22T20:00:00.000Z' }),
    ).toThrow(/NO_OPEN_SHIFT/)
    expect(() =>
      h.db
        .prepare('INSERT INTO expenses(id, store_id, shift_id, category, amount_paise, created_by, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
        .run('guard-exp-null', ids.storeId, 'Guard', 100, ids.ownerId, '2026-12-22T20:00:00.000Z'),
    ).toThrow(/NO_OPEN_SHIFT/)
    expect(count('SELECT COUNT(*) AS c FROM expenses')).toBe(0)

    // The open shift accepts normal movements and closes with a key (replay still works).
    const closeOpenBody = { countedCashPaise: 5000, idempotencyKey: 'close-open-idem-1' }
    const closeOpen = await request(h.app).post(`/api/shifts/${openedId}/close`).set(authHeaders(owner)).send(closeOpenBody)
    expect(closeOpen.status).toBe(200)
    expect(closeOpen.body.variancePaise).toBe(0)
    const closeOpenReplay = await request(h.app).post(`/api/shifts/${openedId}/close`).set(authHeaders(owner)).send(closeOpenBody)
    expect(closeOpenReplay.status).toBe(200)
    expect(closeOpenReplay.body.shift.closedAt).toBe(closeOpen.body.shift.closedAt)
  })
})

describe('FIN-01 follow-up — owner variance acknowledgement + linked post-close corrections', () => {
  it('records an owner acknowledgement (who/when/note) for a closed variance, owner-only, idempotent and append-only; balanced/open shifts need none', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const seedShiftId = ids.openShiftId as string
    const count = (sql: string, ...params: unknown[]) => Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)

    // Cashier closes the seeded shift ₹10 short with a reason. The close stays final/immutable; the variance is
    // now explicitly pending owner acknowledgement.
    const closed = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/close`)
      .set(authHeaders(cashier))
      .send({ countedCashPaise: 199000, varianceReason: 'Short change given without a bill', idempotencyKey: 'ack-close-seed-1' })
    expect(closed.status).toBe(200)
    expect(closed.body).toMatchObject({
      variancePaise: -1000,
      expectedCashPaise: 200000,
      countedCashPaise: 199000,
      varianceStatus: 'pending_owner_acknowledgement',
      varianceAcknowledgement: null,
      adjustedExpectedCashPaise: 200000,
      adjustedVariancePaise: -1000,
      cashCorrectionNetPaise: 0,
      ledgerCorrectionNetPaise: 0,
      correctionsCount: 0,
    })
    expect(closed.body.shift).toMatchObject({ id: seedShiftId, status: 'closed', variancePaise: -1000, varianceStatus: 'pending_owner_acknowledgement', varianceAcknowledgement: null })

    // Pending queue: list filter + dashboard actionable count/drill-down (same numbers).
    const pending = await request(h.app).get('/api/shifts?varianceAck=pending').set(authHeaders(owner))
    expect(pending.status).toBe(200)
    expect(pending.body.total).toBe(1)
    expect(pending.body.items[0]).toMatchObject({ id: seedShiftId, varianceStatus: 'pending_owner_acknowledgement', varianceAcknowledgement: null, variancePaise: -1000 })
    expect((await request(h.app).get('/api/shifts?varianceAck=acknowledged').set(authHeaders(owner))).body.total).toBe(0)
    expect((await request(h.app).get('/api/shifts?varianceAck=not_required').set(authHeaders(owner))).body.total).toBe(0)
    expect((await request(h.app).get('/api/shifts?varianceAck=bogus').set(authHeaders(owner))).status).toBe(400)

    for (const session of [owner, cashier, accountant]) {
      const dash = await request(h.app).get('/api/reports/dashboard').set(authHeaders(session))
      expect(dash.status).toBe(200)
      expect(dash.body.pendingVarianceAcknowledgements).toMatchObject({ count: 1, scope: 'current', drillDown: '/api/shifts?varianceAck=pending' })
      expect(dash.body.pendingVarianceAcknowledgementCount).toBe(1)
      expect(dash.body.drillDowns.pendingVarianceAcknowledgements).toBe('/api/shifts?varianceAck=pending')
      const drill = await request(h.app).get(dash.body.drillDowns.pendingVarianceAcknowledgements).set(authHeaders(session))
      expect(drill.status).toBe(200)
      expect(drill.body.total).toBe(1)
      expect(drill.body.items[0].id).toBe(seedShiftId)
    }

    // Only the owner may acknowledge: cashier, pharmacist, accountant and stock clerk are refused 403.
    for (const [label, session] of [['cashier', cashier], ['pharmacist', pharmacist], ['accountant', accountant], ['stock', stock]] as const) {
      const denied = await request(h.app)
        .post(`/api/shifts/${seedShiftId}/acknowledge-variance`)
        .set(authHeaders(session))
        .send({ note: `Should not be accepted (${label})`, idempotencyKey: `ack-denied-${label}` })
      expect(denied.status, label).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    expect(count('SELECT COUNT(*) AS c FROM shift_variance_acknowledgements')).toBe(0)

    // Validation: non-empty note and idempotency key are required.
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/acknowledge-variance`).set(authHeaders(owner)).send({ note: '   ', idempotencyKey: 'ack-blank-1' })).status).toBe(400)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/acknowledge-variance`).set(authHeaders(owner)).send({ note: 'Valid note without key' })).status).toBe(400)
    expect(count('SELECT COUNT(*) AS c FROM shift_variance_acknowledgements')).toBe(0)

    const note = 'Cash shortfall reviewed against the counter log; change was given without a bill. Owner accepts the ₹10 variance.'
    const ackBody = { note, idempotencyKey: 'ack-seed-1' }
    const ack = await request(h.app).post(`/api/shifts/${seedShiftId}/acknowledge-variance`).set(authHeaders(owner)).send(ackBody)
    expect(ack.status).toBe(200)
    expect(ack.body.varianceStatus).toBe('acknowledged')
    expect(ack.body.acknowledgement).toMatchObject({ acknowledgedBy: ids.ownerId, acknowledgedByName: 'Demo Owner', note })
    expect(typeof ack.body.acknowledgement.id).toBe('string')
    expect(ack.body.acknowledgement.acknowledgedAt).toBe(h.now().toISOString())
    expect(ack.body.shift).toMatchObject({
      id: seedShiftId,
      status: 'closed',
      variancePaise: -1000,
      expectedCashPaise: 200000,
      countedCashPaise: 199000,
      varianceReason: 'Short change given without a bill',
      varianceStatus: 'acknowledged',
      varianceAcknowledgement: { id: ack.body.acknowledgement.id, acknowledgedBy: ids.ownerId, note, acknowledgedAt: h.now().toISOString() },
    })

    // Persisted exactly once with who/when/note; the closed shift snapshot is untouched.
    const ackRows = h.db.prepare('SELECT * FROM shift_variance_acknowledgements WHERE shift_id = ?').all(seedShiftId) as Array<Record<string, any>>
    expect(ackRows).toHaveLength(1)
    expect(ackRows[0]).toMatchObject({ id: ack.body.acknowledgement.id, store_id: ids.storeId, shift_id: seedShiftId, acknowledged_by: ids.ownerId, acknowledged_at: h.now().toISOString(), note })
    expect(h.db.prepare('SELECT status, counted_cash_paise, expected_cash_paise, variance_paise, variance_reason FROM shifts WHERE id = ?').get(seedShiftId)).toMatchObject({
      status: 'closed', counted_cash_paise: 199000, expected_cash_paise: 200000, variance_paise: -1000, variance_reason: 'Short change given without a bill',
    })

    // Audit event: actor, shift, note and the immutable variance snapshot.
    const auditRows = h.db.prepare("SELECT * FROM audit_events WHERE action = 'shift.variance.acknowledged'").all() as Array<Record<string, any>>
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]).toMatchObject({ actor_user_id: ids.ownerId, entity_type: 'shift', entity_id: seedShiftId, reason: note })
    expect(JSON.parse(auditRows[0].after_json)).toMatchObject({ acknowledgementId: ack.body.acknowledgement.id, shiftId: seedShiftId, note, variancePaise: -1000, expectedCashPaise: 200000, countedCashPaise: 199000, closedBy: ids.cashierId })

    // Idempotent replay returns the original ack; different payload conflicts; a second ack is refused.
    const replay = await request(h.app).post(`/api/shifts/${seedShiftId}/acknowledge-variance`).set(authHeaders(owner)).send(ackBody)
    expect(replay.status).toBe(200)
    expect(replay.body.acknowledgement.id).toBe(ack.body.acknowledgement.id)
    expect(count('SELECT COUNT(*) AS c FROM shift_variance_acknowledgements')).toBe(1)
    expect(count("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'shift.variance.acknowledged'")).toBe(1)
    const conflict = await request(h.app).post(`/api/shifts/${seedShiftId}/acknowledge-variance`).set(authHeaders(owner)).send({ note: 'Different note under the same key', idempotencyKey: 'ack-seed-1' })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    const secondAck = await request(h.app).post(`/api/shifts/${seedShiftId}/acknowledge-variance`).set(authHeaders(owner)).send({ note: 'Second acknowledgement attempt', idempotencyKey: 'ack-seed-2' })
    expect(secondAck.status).toBe(409)
    expect(secondAck.body.error.code).toBe('VARIANCE_ALREADY_ACKNOWLEDGED')
    expect(count('SELECT COUNT(*) AS c FROM shift_variance_acknowledgements')).toBe(1)

    // Append-only at the database layer.
    expect(() => h.db.prepare('UPDATE shift_variance_acknowledgements SET note = ? WHERE shift_id = ?').run('tampered', seedShiftId)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM shift_variance_acknowledgements WHERE shift_id = ?').run(seedShiftId)).toThrow(/append-only/)

    // Owner queue clears; the audit report exposes the acknowledgement event at this head.
    expect((await request(h.app).get('/api/shifts?varianceAck=pending').set(authHeaders(owner))).body.total).toBe(0)
    expect((await request(h.app).get('/api/shifts?varianceAck=acknowledged').set(authHeaders(owner))).body.total).toBe(1)
    const summary = await request(h.app).get(`/api/shifts/${seedShiftId}/summary`).set(authHeaders(owner))
    expect(summary.body).toMatchObject({ varianceStatus: 'acknowledged', varianceAcknowledgement: { id: ack.body.acknowledgement.id, acknowledgedBy: ids.ownerId, note } })
    expect((await request(h.app).get('/api/reports/dashboard').set(authHeaders(owner))).body.pendingVarianceAcknowledgements.count).toBe(0)

    const auditReport = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=shift.variance.acknowledged').set(authHeaders(owner))
    expect(auditReport.status).toBe(200)
    expect(auditReport.body.total).toBe(1)
    expect(auditReport.body.items[0]).toMatchObject({ source: 'audit', action: 'shift.variance.acknowledged', actorUserId: ids.ownerId, actorName: 'Demo Owner', entityType: 'shift', entityId: seedShiftId, reason: note })
    expect(auditReport.body.items[0].details.after).toMatchObject({ acknowledgementId: ack.body.acknowledgement.id, variancePaise: -1000 })
    expect(auditReport.body.actionValues).toEqual(expect.arrayContaining(['shift.variance.acknowledged', 'shift.correction.posted']))

    // An open shift cannot be acknowledged; a balanced close needs no acknowledgement.
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 100000, idempotencyKey: 'ack-open-1' })
    expect(opened.status).toBe(200)
    const openId = opened.body.shift.id as string
    const ackOpen = await request(h.app).post(`/api/shifts/${openId}/acknowledge-variance`).set(authHeaders(owner)).send({ note: 'Open shift is not a variance', idempotencyKey: 'ack-open-shift-1' })
    expect(ackOpen.status).toBe(409)
    expect(ackOpen.body.error.code).toBe('SHIFT_NOT_CLOSED')
    const balanced = await request(h.app).post(`/api/shifts/${openId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 100000, idempotencyKey: 'ack-close-balanced-1' })
    expect(balanced.status).toBe(200)
    expect(balanced.body.varianceStatus).toBe('not_required')
    expect(balanced.body.varianceAcknowledgement).toBeNull()
    const ackBalanced = await request(h.app).post(`/api/shifts/${openId}/acknowledge-variance`).set(authHeaders(owner)).send({ note: 'Balanced drawer needs no ack', idempotencyKey: 'ack-balanced-1' })
    expect(ackBalanced.status).toBe(409)
    expect(ackBalanced.body.error.code).toBe('VARIANCE_ACK_NOT_REQUIRED')
    expect((await request(h.app).get('/api/shifts?varianceAck=not_required').set(authHeaders(owner))).body.total).toBe(1)
  })

  it('posts cash post-close corrections only to an open effect shift, leaves the closed shift immutable, and reconciles adjusted vs effect cash', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const stock = await login(h.app, ...DEMO.stock)
    const seedShiftId = ids.openShiftId as string
    const count = (sql: string, ...params: unknown[]) => Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)

    const closed = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/close`)
      .set(authHeaders(cashier))
      .send({ countedCashPaise: 199000, varianceReason: 'Short change given without a bill', idempotencyKey: 'corr-close-seed-1' })
    expect(closed.status).toBe(200)
    const shiftBefore = h.db.prepare('SELECT status, opened_at, closed_at, opened_by, closed_by, opening_cash_paise, counted_cash_paise, expected_cash_paise, variance_paise, variance_reason, notes FROM shifts WHERE id = ?').get(seedShiftId)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(0)

    const cashBody = { kind: 'cash' as const, amountPaise: -500, reason: 'Late cleaning bill paid from the drawer after close', reference: 'BILL-778', idempotencyKey: 'corr-cash-1' }
    // No open shift: the cash effect has nowhere to post, so the correction is refused before any write.
    const noShift = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send(cashBody)
    expect(noShift.status).toBe(409)
    expect(noShift.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(0)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements')).toBe(0)

    // Open the next shift: the cash correction posts here; it stays attributed to the closed original shift.
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 50000, idempotencyKey: 'corr-open-1' })
    expect(opened.status).toBe(200)
    const newShiftId = opened.body.shift.id as string

    // RBAC: only owner/accountant hold shift.correction.manage.
    for (const [label, session] of [['cashier', cashier], ['pharmacist', pharmacist], ['stock', stock]] as const) {
      const denied = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(session)).send({ ...cashBody, idempotencyKey: `corr-denied-${label}` })
      expect(denied.status, label).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(0)

    // Owner records a cash-out correction of ₹5: SC-0001, linked to the closed shift, posted to the open shift.
    const corr1 = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send(cashBody)
    expect(corr1.status).toBe(200)
    const c1 = corr1.body.correction
    expect(c1).toMatchObject({
      correctionNo: 'SC-0001',
      originalShiftId: seedShiftId,
      kind: 'cash',
      amountPaise: -500,
      reason: cashBody.reason,
      reference: 'BILL-778',
      effectShiftId: newShiftId,
      cashMovementId: expect.any(String),
      ledgerEntryId: null,
      partyType: null,
      partyId: null,
      partyName: null,
      createdBy: ids.ownerId,
      createdByName: 'Demo Owner',
    })
    expect(corr1.body.effectShift).toMatchObject({ id: newShiftId, status: 'open', expectedCashPaise: 49500 })
    expect(corr1.body.originalShift).toMatchObject({ id: seedShiftId, status: 'closed', expectedCashPaise: 200000, countedCashPaise: 199000, variancePaise: -1000 })

    const movement = h.db.prepare('SELECT * FROM cash_movements WHERE id = ?').get(c1.cashMovementId) as Record<string, any>
    expect(movement).toMatchObject({ store_id: ids.storeId, shift_id: newShiftId, type: 'shift_correction', amount_paise: -500, reference_type: 'shift_correction', reference_id: c1.id, created_by: ids.ownerId })
    expect(movement.note).toContain('SC-0001')
    expect(movement.note).toContain('Short change'.replace('Short change', 'SC-0001'))
    expect(h.db.prepare('SELECT * FROM shift_corrections WHERE id = ?').get(c1.id)).toMatchObject({ correction_no: 'SC-0001', original_shift_id: seedShiftId, kind: 'cash', amount_paise: -500, effect_shift_id: newShiftId, cash_movement_id: c1.cashMovementId, ledger_entry_id: null, created_by: ids.ownerId })

    // Original closed shift: recorded snapshot untouched; analytical adjusted view includes the cash correction.
    const originalAfter = await request(h.app).get(`/api/shifts/${seedShiftId}/summary`).set(authHeaders(owner))
    expect(originalAfter.status).toBe(200)
    expect(originalAfter.body).toMatchObject({
      expectedCashPaise: 200000,
      computedExpectedCashPaise: 200000,
      countedCashPaise: 199000,
      variancePaise: -1000,
      cashCorrectionNetPaise: -500,
      ledgerCorrectionNetPaise: 0,
      adjustedExpectedCashPaise: 199500,
      adjustedVariancePaise: -500,
      correctionsCount: 1,
      effectCorrections: [],
      cashMovementsTotalPaise: 0,
    })
    expect(originalAfter.body.corrections).toHaveLength(1)
    expect(originalAfter.body.corrections[0]).toMatchObject({ correctionNo: 'SC-0001', originalShiftId: seedShiftId, effectShiftId: newShiftId, kind: 'cash', amountPaise: -500 })
    expect(originalAfter.body.reconciliation).toMatchObject({ cashCorrectionNetPaise: -500, adjustedExpectedCashPaise: 199500, postCloseChangeDetected: false })
    expect(h.db.prepare('SELECT status, opened_at, closed_at, opened_by, closed_by, opening_cash_paise, counted_cash_paise, expected_cash_paise, variance_paise, variance_reason, notes FROM shifts WHERE id = ?').get(seedShiftId)).toEqual(shiftBefore)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id = ?', seedShiftId)).toBe(0)

    // Effect shift: the correction cash movement is in its drawer; analytical adjustment stays on the original.
    const effectAfter = await request(h.app).get(`/api/shifts/${newShiftId}/summary`).set(authHeaders(owner))
    expect(effectAfter.status).toBe(200)
    expect(effectAfter.body).toMatchObject({
      openingCashPaise: 50000,
      expectedCashPaise: 49500,
      netCashMovementsPaise: -500,
      cashCorrectionNetPaise: 0,
      adjustedExpectedCashPaise: 49500,
      adjustedVariancePaise: null,
      corrections: [],
      correctionsCount: 0,
    })
    expect(effectAfter.body.effectCorrections).toHaveLength(1)
    expect(effectAfter.body.effectCorrections[0]).toMatchObject({ correctionNo: 'SC-0001', originalShiftId: seedShiftId, effectShiftId: newShiftId, amountPaise: -500 })
    expect(effectAfter.body.cashByType).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'shift_correction', count: 1, amountPaise: -500 })]))
    // No double counting: adjusted original expected + effect-shift expected = counted original + opening of new shift.
    expect(originalAfter.body.adjustedExpectedCashPaise + effectAfter.body.expectedCashPaise).toBe(199000 + 50000)

    // Audit event for the correction.
    const auditRows = h.db.prepare("SELECT * FROM audit_events WHERE action = 'shift.correction.posted'").all() as Array<Record<string, any>>
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]).toMatchObject({ actor_user_id: ids.ownerId, entity_type: 'shift_correction', entity_id: c1.id, reason: cashBody.reason })
    expect(JSON.parse(auditRows[0].after_json)).toMatchObject({
      correctionNo: 'SC-0001', originalShiftId: seedShiftId, kind: 'cash', amountPaise: -500, reason: cashBody.reason, reference: 'BILL-778', effectShiftId: newShiftId, cashMovementId: c1.cashMovementId, ledgerEntryId: null,
    })

    // Accountant (also shift.correction.manage) records a cash-in correction with an explicit effect shift.
    const corr2 = await request(h.app)
      .post(`/api/shifts/${seedShiftId}/corrections`)
      .set(authHeaders(accountant))
      .send({ kind: 'cash', amountPaise: 300, reason: 'Late cash sale found in the drawer', reference: 'LATE-SALE-14', effectShiftId: newShiftId, idempotencyKey: 'corr-cash-2' })
    expect(corr2.status).toBe(200)
    expect(corr2.body.correction).toMatchObject({ correctionNo: 'SC-0002', kind: 'cash', amountPaise: 300, effectShiftId: newShiftId, createdBy: ids.accountantId, createdByName: 'Demo Accountant' })

    const original2 = await request(h.app).get(`/api/shifts/${seedShiftId}/summary`).set(authHeaders(owner))
    expect(original2.body.correctionsCount).toBe(2)
    expect(original2.body.cashCorrectionNetPaise).toBe(-200)
    expect(original2.body.adjustedExpectedCashPaise).toBe(199800)
    expect(original2.body.adjustedVariancePaise).toBe(-800)
    const effect2 = await request(h.app).get(`/api/shifts/${newShiftId}/summary`).set(authHeaders(owner))
    expect(effect2.body).toMatchObject({ expectedCashPaise: 49800, netCashMovementsPaise: -200 })
    expect(effect2.body.effectCorrections).toHaveLength(2)
    expect(effect2.body.cashByType).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'shift_correction', count: 2, amountPaise: -200 })]))

    // Idempotent replay of the first correction + payload conflict; second explicit key would duplicate (append-only).
    const replay = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send(cashBody)
    expect(replay.status).toBe(200)
    expect(replay.body.correction.id).toBe(c1.id)
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(2)
    expect(count('SELECT COUNT(*) AS c FROM cash_movements WHERE reference_type = ?', 'shift_correction')).toBe(2)
    const conflict = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, amountPaise: -600 })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')

    // Corrections list endpoint (readable by shift.close/report.financial; stock clerk denied).
    const list = await request(h.app).get(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(cashier))
    expect(list.status).toBe(200)
    expect(list.body).toMatchObject({ shiftId: seedShiftId, total: 2, cashCorrectionNetPaise: -200, ledgerCorrectionNetPaise: 0 })
    expect(list.body.items.map((c: { correctionNo: string }) => c.correctionNo)).toEqual(['SC-0001', 'SC-0002'])
    expect((await request(h.app).get(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(stock))).status).toBe(403)
    const effectList = await request(h.app).get(`/api/shifts/${newShiftId}/corrections`).set(authHeaders(accountant))
    expect(effectList.body).toMatchObject({ total: 0 })
    expect(effectList.body.effectItems).toHaveLength(2)

    // Audit report surfaces both corrections; actor filter works.
    const auditReport = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=shift.correction.posted').set(authHeaders(owner))
    expect(auditReport.status).toBe(200)
    expect(auditReport.body.total).toBe(2)
    const ownerCorrections = (await request(h.app).get(`/api/reports/audit?from=2026-12-22&to=2026-12-22&action=shift.correction.posted&actorUserId=${ids.ownerId}`).set(authHeaders(owner))).body
    expect(ownerCorrections.total).toBe(1)
    expect(ownerCorrections.items[0].details.after).toMatchObject({ correctionNo: 'SC-0001', effectShiftId: newShiftId, cashMovementId: c1.cashMovementId })

    // Validation + immutability.
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, amountPaise: 0, idempotencyKey: 'corr-bad-zero' })).status).toBe(400)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'cash', amountPaise: 100, reason: 'No reference', idempotencyKey: 'corr-bad-ref' })).status).toBe(400)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, partyType: 'customer', partyId: ids.customer1Id, idempotencyKey: 'corr-bad-party' })).status).toBe(400)
    const onOpen = await request(h.app).post(`/api/shifts/${newShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, idempotencyKey: 'corr-on-open' })
    expect(onOpen.status).toBe(409)
    expect(onOpen.body.error.code).toBe('ORIGINAL_SHIFT_NOT_CLOSED')
    const effectClosed = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, effectShiftId: seedShiftId, idempotencyKey: 'corr-effect-closed' })
    expect(effectClosed.status).toBe(409)
    expect(effectClosed.body.error.code).toBe('SHIFT_CLOSED')
    const effectMissing = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, effectShiftId: 'no-such-shift', idempotencyKey: 'corr-effect-missing' })
    expect(effectMissing.status).toBe(404)
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(2)

    expect(() => h.db.prepare('UPDATE shift_corrections SET amount_paise = ? WHERE id = ?').run(1, c1.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM shift_corrections WHERE id = ?').run(c1.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('UPDATE shifts SET variance_paise = ? WHERE id = ?').run(0, seedShiftId)).toThrow(/SHIFT_CLOSED/)

    // Closing the effect shift: expected 49800 → counted 49800; subsequent cash corrections need a new open shift.
    const closeNew = await request(h.app).post(`/api/shifts/${newShiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 49800, idempotencyKey: 'corr-close-new-1' })
    expect(closeNew.status).toBe(200)
    expect(closeNew.body).toMatchObject({ expectedCashPaise: 49800, countedCashPaise: 49800, variancePaise: 0, varianceStatus: 'not_required' })
    const noShiftAgain = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ ...cashBody, idempotencyKey: 'corr-cash-3' })
    expect(noShiftAgain.status).toBe(409)
    expect(noShiftAgain.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(2)
  })

  it('posts ledger corrections through the party ledger (charge/credit), leaves cash untouched and attributes them to the closed shift', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    const seedShiftId = ids.openShiftId as string
    const count = (sql: string, ...params: unknown[]) => Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)

    // Balanced close (no acknowledgement needed) + a new open shift.
    const closed = await request(h.app).post(`/api/shifts/${seedShiftId}/close`).set(authHeaders(owner)).send({ countedCashPaise: 200000, idempotencyKey: 'lc-close-seed-1' })
    expect(closed.status).toBe(200)
    expect(closed.body.varianceStatus).toBe('not_required')
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 50000, idempotencyKey: 'lc-open-1' })
    expect(opened.status).toBe(200)
    const newShiftId = opened.body.shift.id as string
    expect(count('SELECT COUNT(*) AS c FROM cash_movements')).toBe(1)

    // Corrections require a closed original shift; a balanced or open shift cannot be corrected this way.
    const onOpen = await request(h.app).post(`/api/shifts/${newShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: 1000, partyType: 'customer', partyId: ids.customer1Id, reason: 'Wrong target', reference: 'X-1', idempotencyKey: 'lc-on-open-1' })
    expect(onOpen.status).toBe(409)
    expect(onOpen.body.error.code).toBe('ORIGINAL_SHIFT_NOT_CLOSED')

    // RBAC: cashier/pharmacist cannot post ledger corrections; accountant can (no shift.close needed).
    const ledgerBody = { kind: 'ledger' as const, amountPaise: 25000, partyType: 'customer' as const, partyId: ids.customer1Id, reason: 'Late delivery charge recovered from the customer', reference: 'ADJ-REF-1', idempotencyKey: 'corr-ledger-1' }
    for (const session of [cashier, pharmacist]) {
      expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(session)).send({ ...ledgerBody, idempotencyKey: `lc-denied-${session === cashier ? 'cashier' : 'pharmacist'}` })).status).toBe(403)
    }

    const c1 = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(accountant)).send(ledgerBody)
    expect(c1.status).toBe(200)
    expect(c1.body.correction).toMatchObject({
      correctionNo: 'SC-0001', originalShiftId: seedShiftId, kind: 'ledger', amountPaise: 25000, reason: ledgerBody.reason, reference: 'ADJ-REF-1',
      effectShiftId: null, cashMovementId: null, ledgerEntryId: expect.any(String), partyType: 'customer', partyId: ids.customer1Id, partyName: 'Demo Customer', createdBy: ids.accountantId, createdByName: 'Demo Accountant',
    })
    expect(c1.body.effectShift).toBeNull()
    const ledgerEntryId = c1.body.correction.ledgerEntryId as string
    const entryRow = h.db.prepare('SELECT * FROM ledger_entries WHERE id = ?').get(ledgerEntryId) as Record<string, any>
    expect(entryRow).toMatchObject({
      store_id: ids.storeId, party_type: 'customer', party_id: ids.customer1Id, entry_type: 'shift_correction', doc_type: 'shift_correction', doc_id: c1.body.correction.id, doc_no: 'ADJ-REF-1', doc_date: '2026-12-22', amount_paise: 25000, created_by: ids.accountantId,
    })
    expect(entryRow.description).toContain('SC-0001')
    expect(entryRow.description).toContain(seedShiftId.slice(0, 8))
    // Cash untouched: still only the opening movement of the new shift; ledger correction needs no open-shift change.
    expect(count('SELECT COUNT(*) AS c FROM cash_movements')).toBe(1)
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(1)

    // Customer ledger + aging reflect the charge; the closed shift snapshot is unchanged.
    const customerLedger = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(accountant))
    expect(customerLedger.status).toBe(200)
    expect(customerLedger.body).toMatchObject({ totalBalancePaise: 25000, totalOutstandingPaise: 25000, totalUnappliedPaise: 0, reconciles: true })
    expect(customerLedger.body.entries).toHaveLength(1)
    expect(customerLedger.body.entries[0]).toMatchObject({ id: ledgerEntryId, entryType: 'shift_correction', docType: 'shift_correction', docNo: 'ADJ-REF-1', amountPaise: 25000, outstandingPaise: 25000 })
    const aging = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-22').set(authHeaders(accountant))
    expect(aging.body.totals).toEqual({ '0-30': 25000, '31-60': 0, '61-90': 0, '90+': 0 })

    // Supplies credit: a second, negative ledger correction reduces the customer balance (unapplied credit).
    const c2 = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: -5000, partyType: 'customer', partyId: ids.customer1Id, reason: 'Goodwill credit for the late delivery', reference: 'CR-1', idempotencyKey: 'corr-ledger-2' })
    expect(c2.status).toBe(200)
    expect(c2.body.correction).toMatchObject({ correctionNo: 'SC-0002', kind: 'ledger', amountPaise: -5000, partyType: 'customer', partyId: ids.customer1Id, createdBy: ids.ownerId })
    const afterCredit = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(accountant))
    expect(afterCredit.body).toMatchObject({ totalBalancePaise: 20000, totalOutstandingPaise: 25000, totalUnappliedPaise: 5000, totalUnappliedCreditsPaise: 5000, totalUnappliedPaymentsPaise: 0, reconciles: true })
    expect(afterCredit.body.unappliedCredits).toHaveLength(1)
    expect(afterCredit.body.unappliedCredits[0]).toMatchObject({ entryId: c2.body.correction.ledgerEntryId, entryType: 'shift_correction', amountPaise: -5000, unappliedPaise: 5000 })
    // Aging is about positive bills only: the charge remains 0-30; the unapplied credit reduces the net balance.
    expect((await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-22').set(authHeaders(accountant))).body.totals).toEqual({ '0-30': 25000, '31-60': 0, '61-90': 0, '90+': 0 })

    // Supplier ledger charge (+ increases payable), same link/audit behaviour.
    const c3 = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: 2000, partyType: 'supplier', partyId: ids.supplier1Id, reason: 'Late freight payable confirmed after close', reference: 'SUP-ADJ-1', idempotencyKey: 'corr-ledger-3' })
    expect(c3.status).toBe(200)
    expect(c3.body.correction).toMatchObject({ correctionNo: 'SC-0003', kind: 'ledger', amountPaise: 2000, partyType: 'supplier', partyId: ids.supplier1Id, partyName: 'Demo Distributors' })
    const supplierLedger = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(supplierLedger.body).toMatchObject({ totalBalancePaise: 2000, totalOutstandingPaise: 2000, reconciles: true })
    expect(supplierLedger.body.entries[0]).toMatchObject({ entryType: 'shift_correction', docType: 'shift_correction', docNo: 'SUP-ADJ-1', amountPaise: 2000 })

    // Original shift summary: ledger corrections are attributed but never change cash/adjusted cash.
    const original = await request(h.app).get(`/api/shifts/${seedShiftId}/summary`).set(authHeaders(owner))
    expect(original.body).toMatchObject({
      expectedCashPaise: 200000, countedCashPaise: 200000, variancePaise: 0,
      cashCorrectionNetPaise: 0, ledgerCorrectionNetPaise: 22000, adjustedExpectedCashPaise: 200000, adjustedVariancePaise: 0, correctionsCount: 3,
    })
    expect(original.body.corrections.filter((c: { kind: string }) => c.kind === 'ledger')).toHaveLength(3)
    const effect = await request(h.app).get(`/api/shifts/${newShiftId}/summary`).set(authHeaders(owner))
    expect(effect.body).toMatchObject({ expectedCashPaise: 50000, cashCorrectionNetPaise: 0, effectCorrections: [] })
    expect(count('SELECT COUNT(*) AS c FROM cash_movements')).toBe(1)

    // Idempotent replay: same response, no extra ledger entry / correction / audit row.
    const replay = await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(accountant)).send(ledgerBody)
    expect(replay.status).toBe(200)
    expect(replay.body.correction.id).toBe(c1.body.correction.id)
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(3)
    expect(count('SELECT COUNT(*) AS c FROM audit_events WHERE action = ?', 'shift.correction.posted')).toBe(3)
    expect(count('SELECT COUNT(*) AS c FROM ledger_entries WHERE entry_type = ?', 'shift_correction')).toBe(3)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(accountant)).send({ ...ledgerBody, amountPaise: 26000 })).status).toBe(409)

    // Corrections endpoint + audit report for ledger corrections.
    const list = await request(h.app).get(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(accountant))
    expect(list.body).toMatchObject({ total: 3, cashCorrectionNetPaise: 0, ledgerCorrectionNetPaise: 22000 })
    expect(list.body.items.map((c: { correctionNo: string }) => c.correctionNo)).toEqual(['SC-0001', 'SC-0002', 'SC-0003'])
    const auditReport = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=shift.correction.posted').set(authHeaders(owner))
    expect(auditReport.body.total).toBe(3)
    const ledgerAudit = (auditReport.body.items as Array<Record<string, any>>).find((i) => i.entityId === c1.body.correction.id)!
    expect(ledgerAudit).toMatchObject({ source: 'audit', actorUserId: ids.accountantId, actorName: 'Demo Accountant', reason: ledgerBody.reason, entityType: 'shift_correction' })
    expect(ledgerAudit.details.after).toMatchObject({ correctionNo: 'SC-0001', kind: 'ledger', amountPaise: 25000, partyType: 'customer', partyId: ids.customer1Id, partyName: 'Demo Customer', ledgerEntryId, effectShiftId: null, cashMovementId: null, reference: 'ADJ-REF-1' })

    // Validation: party/amount/reference required; unknown party refused.
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: 100, reason: 'No party', reference: 'R-1', idempotencyKey: 'lc-noparty-1' })).status).toBe(400)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: 100, partyType: 'customer', partyId: 'no-such-customer', reason: 'Unknown party', reference: 'R-1', idempotencyKey: 'lc-unknown-1' })).status).toBe(404)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: 100, partyType: 'customer', partyId: ids.customer1Id, reason: 'No reference', idempotencyKey: 'lc-noref-1' })).status).toBe(400)
    expect((await request(h.app).post(`/api/shifts/${seedShiftId}/corrections`).set(authHeaders(owner)).send({ kind: 'ledger', amountPaise: 100, partyType: 'customer', partyId: ids.customer1Id, reason: 'Has effect shift', reference: 'R-1', effectShiftId: newShiftId, idempotencyKey: 'lc-badeffect-1' })).status).toBe(400)
    expect(count('SELECT COUNT(*) AS c FROM shift_corrections')).toBe(3)

    // Append-only: corrections and ledger entries cannot be edited/deleted; the closed shift stays immutable.
    expect(() => h.db.prepare('UPDATE ledger_entries SET amount_paise = ? WHERE id = ?').run(1, ledgerEntryId)).toThrow(/append-only/)
    expect(() => h.db.prepare('UPDATE shift_corrections SET reason = ? WHERE id = ?').run('tampered', c1.body.correction.id)).toThrow(/append-only/)
    expect(() => h.db.prepare('DELETE FROM shift_corrections WHERE id = ?').run(c1.body.correction.id)).toThrow(/append-only/)
  })
})
