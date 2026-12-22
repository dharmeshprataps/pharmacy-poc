import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { closeOpenShifts, insertLedgerEntry, seedLookup } from './finance-fixtures'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function count(db: Parameters<typeof insertLedgerEntry>[0], sql: string, ...params: unknown[]): number {
  return Number((db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

describe('FIN-02 supplier ledger, payments and bill-wise allocations', () => {
  it('reconciles purchase ₹1000 - payment ₹400 - credit ₹100 = ₹500 and rejects bad/duplicate/excess allocations', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)

    const purchaseEntryId = insertLedgerEntry(h.db, {
      storeId: ids.storeId,
      partyType: 'supplier',
      partyId: ids.supplier1Id,
      entryType: 'purchase',
      docType: 'purchase',
      docNo: 'SUP-INV-1001',
      docDate: '2026-12-01',
      amountPaise: 100000,
      description: 'Fixture purchase invoice',
      createdBy: ids.ownerId,
    })

    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 40000, mode: 'bank', reference: 'NEFT-0001', idempotencyKey: 'sup-pay-1' })
    expect(pay.status).toBe(200)
    expect(pay.body.unappliedPaise).toBe(0)
    expect(pay.body.allocations).toEqual([{ entryId: purchaseEntryId, amountPaise: 40000 }])
    expect(pay.body.payment).toMatchObject({ partyType: 'supplier', amountPaise: 40000, allocatedPaise: 40000, unappliedPaise: 0, mode: 'bank', status: 'confirmed', shiftId: null })
    expect(pay.body.ledgerBalancePaise).toBe(60000)
    const paymentId = pay.body.payment.id as string

    // Credit note reduces the payable without an allocation.
    const creditEntryId = insertLedgerEntry(h.db, {
      storeId: ids.storeId,
      partyType: 'supplier',
      partyId: ids.supplier1Id,
      entryType: 'credit_note',
      docType: 'credit_note',
      docNo: 'CN-1001',
      docDate: '2026-12-05',
      amountPaise: -10000,
      description: 'Fixture supplier credit note',
      createdBy: ids.ownerId,
    })

    const ledger = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(ledger.status).toBe(200)
    expect(ledger.body.party).toMatchObject({ partyType: 'supplier', id: ids.supplier1Id, name: 'Demo Distributors' })
    expect(ledger.body.totalBalancePaise).toBe(50000)
    expect(ledger.body.totalOutstandingPaise).toBe(60000)
    expect(ledger.body.totalUnappliedPaise).toBe(10000)
    expect(ledger.body.totalUnappliedPaymentsPaise).toBe(0)
    expect(ledger.body.totalUnappliedCreditsPaise).toBe(10000)
    expect(ledger.body.reconciles).toBe(true)
    expect(ledger.body.totalEntries).toBe(3)
    const entries = ledger.body.entries as Array<Record<string, any>>
    const purchaseEntry = entries.find((e) => e.id === purchaseEntryId)!
    expect(purchaseEntry).toMatchObject({ amountPaise: 100000, allocatedPaise: 40000, outstandingPaise: 60000, unappliedPaise: 0 })
    expect(purchaseEntry.allocations).toHaveLength(1)
    expect(purchaseEntry.allocations[0]).toMatchObject({ paymentId, amountPaise: 40000, mode: 'bank', reference: 'NEFT-0001' })
    const paymentEntry = entries.find((e) => e.id === pay.body.entryId)!
    expect(paymentEntry).toMatchObject({ amountPaise: -40000, allocatedPaise: 40000, outstandingPaise: 0, unappliedPaise: 0 })
    const creditEntry = entries.find((e) => e.id === creditEntryId)!
    expect(creditEntry).toMatchObject({ amountPaise: -10000, outstandingPaise: 0, unappliedPaise: 10000 })
    expect(ledger.body.unappliedCredits).toHaveLength(1)
    expect(ledger.body.unappliedCredits[0]).toMatchObject({ entryId: creditEntryId, unappliedPaise: 10000 })

    // Idempotent retry returns the original result without posting again.
    const retry = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 40000, mode: 'bank', reference: 'NEFT-0001', idempotencyKey: 'sup-pay-1' })
    expect(retry.status).toBe(200)
    expect(retry.body.payment.id).toBe(paymentId)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(3)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM allocations')).toBe(1)

    // Same key with a different payload is an idempotency conflict.
    const conflict = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 40001, mode: 'bank', reference: 'NEFT-0001', idempotencyKey: 'sup-pay-1' })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')

    // A money posting without an idempotency key is rejected.
    const noKey = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 100, mode: 'bank' })
    expect(noKey.status).toBe(400)
    expect(noKey.body.error.code).toBe('VALIDATION_ERROR')

    // Header idempotency key is accepted too.
    const viaHeader = await request(h.app)
      .post('/api/payments')
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'sup-pay-header-1' })
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'bank' })
    expect(viaHeader.status).toBe(200)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(2)

    // Over-allocation against the bill, exceeding the payment amount, unknown bill, duplicate bill.
    const overBill = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 10000, mode: 'bank', allocations: [{ entryId: purchaseEntryId, amountPaise: 999999 }], idempotencyKey: 'over-bill-1' })
    expect(overBill.status).toBe(409)
    expect(overBill.body.error.code).toBe('OVER_ALLOCATION')

    const overAmount = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'bank', allocations: [{ entryId: purchaseEntryId, amountPaise: 6000 }], idempotencyKey: 'over-amount-1' })
    expect(overAmount.status).toBe(409)
    expect(overAmount.body.error.code).toBe('OVER_ALLOCATION')

    const unknownBill = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'bank', allocations: [{ entryId: 'no-such-entry', amountPaise: 100 }], idempotencyKey: 'bad-bill-1' })
    expect(unknownBill.status).toBe(400)
    expect(unknownBill.body.error.code).toBe('INVALID_ALLOCATION')

    const duplicateBill = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'bank', allocations: [{ entryId: purchaseEntryId, amountPaise: 100 }, { entryId: purchaseEntryId, amountPaise: 100 }], idempotencyKey: 'dup-bill-1' })
    expect(duplicateBill.status).toBe(409)
    expect(duplicateBill.body.error.code).toBe('DUPLICATE_ALLOCATION')

    // Rejected attempts must not have posted anything.
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(2)

    // Cashier can post payments but cannot read the ledger.
    const cashierPost = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(cashier))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'bank', idempotencyKey: 'cashier-pay-1' })
    expect(cashierPost.status).toBe(200)
    expect((await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(cashier))).status).toBe(403)
    // ...while accountant and pharmacist can read it.
    expect((await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))).status).toBe(200)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    expect((await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(pharmacist))).status).toBe(200)

    // The supplier balance moved with the extra payments: 50000 - 5000 - 5000 = 40000.
    const finalLedger = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(finalLedger.body.totalBalancePaise).toBe(40000)
    expect(finalLedger.body.reconciles).toBe(true)
  })

  it('reconciles a claims-style partially allocated supplier credit note carried on an adjustment payment', async () => {
    // The claims code allocates supplier credit notes by inserting an `adjustment` payment whose amount is only
    // the allocated slice (entry_id = the negative credit-note ledger entry) plus allocation rows. The unallocated
    // remainder must stay visible as an unapplied credit, and dues must still reconcile to SUM(ledger entries).
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)

    const purchaseEntryId = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'supplier', partyId: ids.supplier1Id, entryType: 'purchase', docType: 'purchase', docNo: 'CLAIMS-PUR-1', docDate: '2026-12-01', amountPaise: 100000 })
    const creditEntryId = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'supplier', partyId: ids.supplier1Id, entryType: 'credit_note', docType: 'supplier_return', docNo: 'CLAIMS-SR-1', docDate: '2026-12-05', amountPaise: -10000 })

    // Claims coder shape: adjustment payment amount = allocated slice (6000 of the 10000 credit note).
    h.db
      .prepare(
        `INSERT INTO payments(id, store_id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, shift_id, created_by, created_at)
         VALUES ('claims-pay-1', ?, 'supplier', ?, ?, 6000, 'adjustment', 'Credit note CLAIMS-SR-1', 'confirmed', '2026-12-05', NULL, ?, '2026-12-05T10:00:00.000Z')`,
      )
      .run(ids.storeId, ids.supplier1Id, creditEntryId, ids.ownerId)
    h.db
      .prepare("INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES ('claims-alloc-1', 'claims-pay-1', ?, 6000, '2026-12-05T10:00:00.000Z')")
      .run(purchaseEntryId)

    const ledger = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(ledger.status).toBe(200)
    // 100000 purchase - 6000 allocated = 94000 outstanding bills; credit note 10000 with 6000 applied -> 4000 credit.
    expect(ledger.body.totalBalancePaise).toBe(90000)
    expect(ledger.body.totalOutstandingPaise).toBe(94000)
    expect(ledger.body.totalUnappliedCreditsPaise).toBe(4000)
    expect(ledger.body.totalUnappliedPaymentsPaise).toBe(0)
    expect(ledger.body.totalUnappliedPaise).toBe(4000)
    expect(ledger.body.reconciles).toBe(true)
    expect(ledger.body.unappliedPayments).toHaveLength(0)
    expect(ledger.body.unappliedCredits).toHaveLength(1)
    expect(ledger.body.unappliedCredits[0]).toMatchObject({ entryId: creditEntryId, entryType: 'credit_note', amountPaise: -10000, unappliedPaise: 4000 })
    const entries = ledger.body.entries as Array<Record<string, any>>
    expect(entries.find((e) => e.id === purchaseEntryId)).toMatchObject({ allocatedPaise: 6000, outstandingPaise: 94000 })
    expect(entries.find((e) => e.id === creditEntryId)).toMatchObject({ amountPaise: -10000, allocatedPaise: 6000, unappliedPaise: 4000 })

    // Dashboard dues use the same classification: gross 94000 - unapplied credit 4000 = 90000 = ledger balance.
    const dash = await request(h.app).get('/api/reports/dashboard').set(authHeaders(accountant))
    expect(dash.status).toBe(200)
    expect(dash.body.supplierDues).toMatchObject({ totalPaise: 90000, grossOutstandingPaise: 94000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 4000, ledgerBalancePaise: 90000, reconciles: true })

    // A later adjustment payment for the remaining 4000 clears the credit entirely.
    h.db
      .prepare(
        `INSERT INTO payments(id, store_id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, shift_id, created_by, created_at)
         VALUES ('claims-pay-2', ?, 'supplier', ?, ?, 4000, 'adjustment', 'Credit note CLAIMS-SR-1 remainder', 'confirmed', '2026-12-06', NULL, ?, '2026-12-06T10:00:00.000Z')`,
      )
      .run(ids.storeId, ids.supplier1Id, creditEntryId, ids.ownerId)
    h.db
      .prepare("INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES ('claims-alloc-2', 'claims-pay-2', ?, 4000, '2026-12-06T10:00:00.000Z')")
      .run(purchaseEntryId)

    const cleared = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(cleared.body.totalBalancePaise).toBe(90000)
    expect(cleared.body.totalOutstandingPaise).toBe(90000)
    expect(cleared.body.totalUnappliedPaise).toBe(0)
    expect(cleared.body.unappliedCredits).toHaveLength(0)
    expect(cleared.body.reconciles).toBe(true)
  })

  it('rejects payment postings from roles without payment.manage and unknown parties', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const stock = await login(h.app, ...DEMO.stock)
    const owner = await login(h.app, ...DEMO.owner)

    const forbidden = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(stock))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 1000, mode: 'bank', idempotencyKey: 'stock-pay-1' })
    expect(forbidden.status).toBe(403)

    const missingParty = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: 'missing-customer', amountPaise: 1000, mode: 'bank', idempotencyKey: 'missing-party-1' })
    expect(missingParty.status).toBe(404)

    const invalidAmount = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 0, mode: 'bank', idempotencyKey: 'zero-amount-1' })
    expect(invalidAmount.status).toBe(400)

    const invalidMode = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 100, mode: 'cheque', idempotencyKey: 'bad-mode-1' })
    expect(invalidMode.status).toBe(400)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(0)
  })

  it('restricts public mode=adjustment postings to owner/accountant and requires a reference/reason', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)

    // A supplier bill of 1000 that an adjustment write-off would reduce.
    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'supplier', partyId: ids.supplier1Id, entryType: 'purchase', docType: 'purchase', docNo: 'ADJ-PUR-1', docDate: '2026-12-01', amountPaise: 10000 })

    // Cashier holds payment.manage but adjustment mode writes off dues without cash: restricted to owner/accountant.
    const cashierAdj = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(cashier))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'adjustment', reference: 'Write-off request', idempotencyKey: 'adj-cashier-1' })
    expect(cashierAdj.status).toBe(403)
    expect(cashierAdj.body.error.code).toBe('FORBIDDEN')
    expect(cashierAdj.body.error.details).toMatchObject({ mode: 'adjustment', requiredPermissions: ['claim.settle', 'report.financial'] })
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(0)

    // Owner/accountant still need a non-empty reference/reason.
    const noReason = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'adjustment', idempotencyKey: 'adj-owner-noref-1' })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('ADJUSTMENT_REASON_REQUIRED')
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(0)

    // Owner adjustment with a reason: no cash movement, writes the bill down, ledger reconciles.
    const ownerAdj = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 5000, mode: 'adjustment', reference: 'Damaged stock write-off approved by owner', idempotencyKey: 'adj-owner-1' })
    expect(ownerAdj.status).toBe(200)
    expect(ownerAdj.body.payment).toMatchObject({ mode: 'adjustment', amountPaise: 5000, shiftId: null, allocatedPaise: 5000, unappliedPaise: 0 })
    expect(ownerAdj.body.ledgerBalancePaise).toBe(5000)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM cash_movements')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(1)

    // Accountant (report.financial + payment.manage) may also post an adjustment with a reason.
    const accountantAdj = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(accountant))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 1000, mode: 'adjustment', reference: 'Rounding write-off', idempotencyKey: 'adj-accountant-1' })
    expect(accountantAdj.status).toBe(200)
    expect(accountantAdj.body.ledgerBalancePaise).toBe(4000)

    // The bill is written down via allocations, and the ledger snapshot still reconciles.
    const ledger = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(accountant))
    expect(ledger.body.totalBalancePaise).toBe(4000)
    expect(ledger.body.totalOutstandingPaise).toBe(4000)
    expect(ledger.body.totalUnappliedPaise).toBe(0)
    expect(ledger.body.reconciles).toBe(true)
    expect(count(h.db, "SELECT COUNT(*) AS c FROM cash_movements")).toBe(0)
  })
})

describe('FIN-02 customer receipts and multi-bill allocation', () => {
  it('auto-allocates oldest bills first, conserves the total and records a cash receipt in the open shift', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)

    const inv1 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-1', docDate: '2026-12-01', amountPaise: 100000 })
    const inv2 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-2', docDate: '2026-12-10', amountPaise: 50000 })

    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 120000, mode: 'cash', idempotencyKey: 'cust-pay-cash-1' })
    expect(pay.status).toBe(200)
    expect(pay.body.allocations).toEqual([
      { entryId: inv1, amountPaise: 100000 },
      { entryId: inv2, amountPaise: 20000 },
    ])
    expect(pay.body.unappliedPaise).toBe(0)
    expect(pay.body.payment).toMatchObject({ mode: 'cash', shiftId: ids.openShiftId, amountPaise: 120000, allocatedPaise: 120000 })
    expect(pay.body.ledgerBalancePaise).toBe(30000)

    // Cash receipt is attached to the current open shift exactly once.
    const cash = h.db.prepare("SELECT * FROM cash_movements WHERE reference_id = ?").all(pay.body.payment.id) as Array<Record<string, any>>
    expect(cash).toHaveLength(1)
    expect(cash[0]).toMatchObject({ shift_id: ids.openShiftId, type: 'receipt', amount_paise: 120000, reference_type: 'payment' })

    const ledger = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(accountant))
    expect(ledger.status).toBe(200)
    expect(ledger.body.totalBalancePaise).toBe(30000)
    expect(ledger.body.totalOutstandingPaise).toBe(30000)
    expect(ledger.body.totalUnappliedPaise).toBe(0)
    expect(ledger.body.reconciles).toBe(true)
    const entries = ledger.body.entries as Array<Record<string, any>>
    expect(entries.find((e) => e.id === inv1)).toMatchObject({ outstandingPaise: 0, allocatedPaise: 100000 })
    expect(entries.find((e) => e.id === inv2)).toMatchObject({ outstandingPaise: 30000, allocatedPaise: 20000 })

    // The shift summary sees the cash receipt and the expected drawer increases.
    const summary = await request(h.app).get(`/api/shifts/${ids.openShiftId}/summary`).set(authHeaders(owner))
    expect(summary.status).toBe(200)
    expect(summary.body.openingCashPaise).toBe(200000)
    expect(summary.body.netCashMovementsPaise).toBe(120000)
    expect(summary.body.expectedCashPaise).toBe(320000)
    // The seeded shift stores opening cash on the shift row (no opening movement row).
    expect(summary.body.cashByType).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'receipt', count: 1, amountPaise: 120000 })]))
    expect(summary.body.pendingDigitalPaise).toBe(0)

    // Payments list filters and exposes allocations.
    const listed = await request(h.app).get('/api/payments?partyType=customer&mode=cash').set(authHeaders(owner))
    expect(listed.status).toBe(200)
    expect(listed.body.total).toBe(1)
    expect(listed.body.items[0]).toMatchObject({ id: pay.body.payment.id, amountPaise: 120000, allocatedPaise: 120000, unappliedPaise: 0 })
    expect(listed.body.items[0].allocations).toHaveLength(2)
    const filteredOut = await request(h.app).get('/api/payments?partyType=supplier').set(authHeaders(owner))
    expect(filteredOut.body.total).toBe(0)
  })

  it('leaves unapplied money, applies further allocations, rejects duplicate/excess and fully-allocated postings', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const inv1 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-1', docDate: '2026-12-01', amountPaise: 50000 })
    const inv2 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-2', docDate: '2026-12-05', amountPaise: 30000 })
    const inv3 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-3', docDate: '2026-12-08', amountPaise: 20000 })
    const inv4 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-4', docDate: '2026-12-10', amountPaise: 20000 })

    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 40000, mode: 'bank', reference: 'UPI-REF-1', allocations: [{ entryId: inv1, amountPaise: 10000 }], idempotencyKey: 'partial-pay-1' })
    expect(pay.status).toBe(200)
    expect(pay.body.allocations).toEqual([{ entryId: inv1, amountPaise: 10000 }])
    expect(pay.body.unappliedPaise).toBe(30000)
    expect(pay.body.payment).toMatchObject({ allocatedPaise: 10000, unappliedPaise: 30000 })
    const paymentId = pay.body.payment.id as string

    const allocate = (allocations: Array<{ entryId: string; amountPaise: number }>) =>
      request(h.app).post(`/api/payments/${paymentId}/allocations`).set(authHeaders(owner)).send({ allocations })

    const first = await allocate([{ entryId: inv2, amountPaise: 20000 }])
    expect(first.status).toBe(200)
    expect(first.body.unappliedPaise).toBe(10000)
    expect(first.body.payment).toMatchObject({ allocatedPaise: 30000, unappliedPaise: 10000 })

    // Already allocated from this payment.
    const duplicate = await allocate([{ entryId: inv1, amountPaise: 1000 }])
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('DUPLICATE_ALLOCATION')

    // More than the remaining unapplied amount.
    const excess = await allocate([{ entryId: inv3, amountPaise: 15000 }])
    expect(excess.status).toBe(409)
    expect(excess.body.error.code).toBe('OVER_ALLOCATION')

    // More than the bill's outstanding.
    const overBill = await allocate([{ entryId: inv4, amountPaise: 25000 }])
    expect(overBill.status).toBe(409)
    expect(overBill.body.error.code).toBe('OVER_ALLOCATION')

    const second = await allocate([{ entryId: inv3, amountPaise: 5000 }])
    expect(second.status).toBe(200)
    expect(second.body.unappliedPaise).toBe(5000)

    const third = await allocate([{ entryId: inv4, amountPaise: 5000 }])
    expect(third.status).toBe(200)
    expect(third.body.unappliedPaise).toBe(0)
    expect(third.body.payment).toMatchObject({ allocatedPaise: 40000, unappliedPaise: 0 })
    expect(third.body.allocations).toHaveLength(4)

    const fully = await allocate([{ entryId: inv2, amountPaise: 100 }])
    expect(fully.status).toBe(409)
    expect(fully.body.error.code).toBe('PAYMENT_FULLY_ALLOCATED')

    const missingPayment = await request(h.app)
      .post('/api/payments/does-not-exist/allocations')
      .set(authHeaders(owner))
      .send({ allocations: [{ entryId: inv1, amountPaise: 100 }] })
    expect(missingPayment.status).toBe(404)

    const empty = await allocate([])
    expect(empty.status).toBe(400)

    // Total conservation: bills 120000 - payment 40000 = unapplied 0 + outstanding 80000.
    const ledger = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(owner))
    expect(ledger.body.totalBalancePaise).toBe(80000)
    expect(ledger.body.totalOutstandingPaise).toBe(80000)
    expect(ledger.body.totalUnappliedPaise).toBe(0)
    expect(ledger.body.reconciles).toBe(true)
    const entries = ledger.body.entries as Array<Record<string, any>>
    expect(entries.find((e) => e.id === inv1)).toMatchObject({ allocatedPaise: 10000, outstandingPaise: 40000 })
    expect(entries.find((e) => e.id === inv2)).toMatchObject({ allocatedPaise: 20000, outstandingPaise: 10000 })
    expect(entries.find((e) => e.id === inv3)).toMatchObject({ allocatedPaise: 5000, outstandingPaise: 15000 })
    expect(entries.find((e) => e.id === inv4)).toMatchObject({ allocatedPaise: 5000, outstandingPaise: 15000 })
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(1)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM allocations')).toBe(4)
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM audit_events WHERE action = ?', 'payment.allocated')).toBe(3)
  })
})

describe('FIN-02 aging and cash-shift requirements for payments', () => {
  it('buckets positive outstanding bills by doc_date into 0-30 / 31-60 / 61-90 / 90+', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)
    const cashier = await login(h.app, ...DEMO.cashier)

    const mk = (docDate: string, amountPaise: number, docNo: string) =>
      insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo, docDate, amountPaise })
    const e1 = mk('2026-11-22', 10000, 'INV-30')
    mk('2026-11-21', 20000, 'INV-31')
    mk('2026-10-23', 30000, 'INV-60')
    mk('2026-10-22', 40000, 'INV-61')
    mk('2026-09-23', 50000, 'INV-90')
    mk('2026-09-22', 60000, 'INV-91')
    mk('2026-12-30', 70000, 'INV-FUTURE')
    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'supplier', partyId: ids.supplier1Id, entryType: 'purchase', docType: 'purchase', docNo: 'SUP-1', docDate: '2026-12-01', amountPaise: 8000 })

    // Partially settle the 30-day-old bill.
    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 5000, mode: 'bank', allocations: [{ entryId: e1, amountPaise: 5000 }], idempotencyKey: 'aging-pay-1' })
    expect(pay.status).toBe(200)

    const aging = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-22').set(authHeaders(accountant))
    expect(aging.status).toBe(200)
    expect(aging.body.asOf).toBe('2026-12-22')
    expect(aging.body.buckets).toEqual(['0-30', '31-60', '61-90', '90+'])
    expect(aging.body.totals).toEqual({ '0-30': 5000, '31-60': 50000, '61-90': 90000, '90+': 60000 })
    expect(aging.body.totalOutstandingPaise).toBe(205000)
    expect(aging.body.parties).toHaveLength(1)
    expect(aging.body.parties[0]).toMatchObject({
      partyType: 'customer',
      partyId: ids.customer1Id,
      partyName: 'Demo Customer',
      totalOutstandingPaise: 205000,
      entryCount: 6,
      maxDaysOverdue: 91,
      oldestDocDate: '2026-09-22',
      drillDown: `/api/ledger/customer/${ids.customer1Id}`,
    })

    // One day later the age buckets shift by a day.
    const nextDay = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-23').set(authHeaders(accountant))
    expect(nextDay.body.totals).toEqual({ '0-30': 0, '31-60': 25000, '61-90': 70000, '90+': 110000 })
    expect(nextDay.body.totalOutstandingPaise).toBe(205000)

    // Supplier filter keeps supplier bills only.
    const supplierAging = await request(h.app).get('/api/ledger/aging?partyType=supplier').set(authHeaders(accountant))
    expect(supplierAging.status).toBe(200)
    expect(supplierAging.body.totals).toEqual({ '0-30': 8000, '31-60': 0, '61-90': 0, '90+': 0 })
    expect(supplierAging.body.parties[0]).toMatchObject({ partyType: 'supplier', partyId: ids.supplier1Id })

    // Across both party types.
    const combined = await request(h.app).get('/api/ledger/aging').set(authHeaders(accountant))
    expect(combined.body.totalOutstandingPaise).toBe(213000)
    expect(combined.body.parties).toHaveLength(2)

    // Validation and permissions.
    expect((await request(h.app).get('/api/ledger/aging?asOf=not-a-date').set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/ledger/aging?partyId=' + ids.customer1Id).set(authHeaders(accountant))).status).toBe(400)
    expect((await request(h.app).get('/api/ledger/aging').set(authHeaders(cashier))).status).toBe(403)
  })

  it('requires an open shift for cash payments and records supplier payments as negative cash movements', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const cashier = await login(h.app, ...DEMO.cashier)
    expect(ids.openShiftId).toBeTruthy()
    closeOpenShifts(h.db)

    insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'invoice', docType: 'sale', docNo: 'INV-1', docDate: '2026-12-01', amountPaise: 50000 })

    // Cash needs an open shift...
    const noShift = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 10000, mode: 'cash', idempotencyKey: 'cash-no-shift-1' })
    expect(noShift.status).toBe(409)
    expect(noShift.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM payments')).toBe(0)

    // ...while bank/UPI payments do not touch the drawer.
    const bank = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 10000, mode: 'bank', idempotencyKey: 'bank-no-shift-1' })
    expect(bank.status).toBe(200)
    expect(bank.body.payment.shiftId).toBeNull()
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM cash_movements')).toBe(0)

    // Explicitly targeting the closed seed shift is rejected.
    const closedShift = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 10000, mode: 'cash', shiftId: ids.openShiftId, idempotencyKey: 'cash-closed-shift-1' })
    expect(closedShift.status).toBe(409)
    expect(closedShift.body.error.code).toBe('SHIFT_CLOSED')
    expect(count(h.db, 'SELECT COUNT(*) AS c FROM cash_movements')).toBe(0)

    // Open a fresh shift and post both customer and supplier cash payments.
    const opened = await request(h.app).post('/api/shifts/open').set(authHeaders(owner)).send({ openingCashPaise: 100000, notes: 'Payment test shift' })
    expect(opened.status).toBe(200)
    const shiftId = opened.body.shift.id as string

    const supplierPay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'supplier', partyId: ids.supplier1Id, amountPaise: 30000, mode: 'cash', reference: 'CASH-SUP-1', idempotencyKey: 'supplier-cash-1' })
    expect(supplierPay.status).toBe(200)
    expect(supplierPay.body.payment.shiftId).toBe(shiftId)
    expect(supplierPay.body.unappliedPaise).toBe(30000)

    const customerPay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(cashier))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 20000, mode: 'cash', idempotencyKey: 'customer-cash-1' })
    expect(customerPay.status).toBe(200)
    expect(customerPay.body.payment.shiftId).toBe(shiftId)
    expect(customerPay.body.unappliedPaise).toBe(0)

    const cashRows = h.db.prepare('SELECT * FROM cash_movements WHERE shift_id = ? ORDER BY created_at, rowid').all(shiftId) as Array<Record<string, any>>
    expect(cashRows).toHaveLength(3)
    expect(cashRows.map((r) => [r.type, r.amount_paise])).toEqual([
      ['opening', 100000],
      ['supplier_payment', -30000],
      ['receipt', 20000],
    ])

    const current = await request(h.app).get('/api/shifts/current').set(authHeaders(cashier))
    expect(current.status).toBe(200)
    expect(current.body.shift.id).toBe(shiftId)
    expect(current.body.expectedCashPaise).toBe(90000)

    const supplierLedger = await request(h.app).get(`/api/ledger/supplier/${ids.supplier1Id}`).set(authHeaders(owner))
    expect(supplierLedger.body.totalBalancePaise).toBe(-30000)
    expect(supplierLedger.body.totalOutstandingPaise).toBe(0)
    expect(supplierLedger.body.totalUnappliedPaymentsPaise).toBe(30000)
    expect(supplierLedger.body.unappliedPayments).toHaveLength(1)
    expect(supplierLedger.body.unappliedPayments[0]).toMatchObject({ amountPaise: 30000, unappliedPaise: 30000, mode: 'cash', shiftId })
    expect(supplierLedger.body.reconciles).toBe(true)

    const customerLedger = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(owner))
    // Invoice 50000 - bank 10000 - cash 20000 = 20000.
    expect(customerLedger.body.totalBalancePaise).toBe(20000)
    expect(customerLedger.body.totalOutstandingPaise).toBe(20000)
    expect(customerLedger.body.reconciles).toBe(true)

    const cashPayments = await request(h.app).get(`/api/payments?shiftId=${shiftId}`).set(authHeaders(owner))
    expect(cashPayments.status).toBe(200)
    expect(cashPayments.body.total).toBe(2)
    const supplierPayments = await request(h.app).get('/api/payments?partyType=supplier&mode=cash').set(authHeaders(owner))
    expect(supplierPayments.body.total).toBe(1)
    expect(supplierPayments.body.items[0].partyId).toBe(ids.supplier1Id)
  })
})

describe('FIN-02 as-of snapshot contract (B3/Q1): entries by doc_date, payments/allocations by business_date', () => {
  it('rejects future-dated payments; a payment dated after asOf does not reduce that snapshot and every asOf reconciles (Repro A)', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)

    const bill = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'B3-INV-1', docDate: '2026-12-22', amountPaise: 100000 })

    // Store business date is 2026-12-22: a payment dated 2026-12-23 is rejected (no future-dated payments, Q1).
    const future = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 100000, mode: 'bank', businessDate: '2026-12-23', idempotencyKey: 'b3-future-pay-1' })
    expect(future.status).toBe(400)
    expect(future.body.error.code).toBe('FUTURE_BUSINESS_DATE')
    expect(future.body.error.details).toMatchObject({ businessDate: '2026-12-23', storeBusinessDate: '2026-12-22' })
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM payments').get() as { c: number }).c)).toBe(0)
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM ledger_entries').get() as { c: number }).c)).toBe(1)

    // Advance the store business date to 2026-12-23 so the 12-23 payment is valid; it auto-allocates the 12-22 bill.
    const moved = await request(h.app).put('/api/store').set(authHeaders(owner)).send({ businessDate: '2026-12-23' })
    expect(moved.status).toBe(200)
    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 100000, mode: 'bank', businessDate: '2026-12-23', idempotencyKey: 'b3-later-pay-1' })
    expect(pay.status).toBe(200)
    expect(pay.body.allocations).toEqual([{ entryId: bill, amountPaise: 100000 }])
    expect(pay.body.ledgerBalancePaise).toBe(0)

    // Every asOf reconciles: before the bill (12-21), bill day (12-22, payment/allocation excluded), payment day (12-23).
    const asOf21 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-21`).set(authHeaders(accountant))
    expect(asOf21.body.totalBalancePaise).toBe(0)
    expect(asOf21.body.totalOutstandingPaise).toBe(0)
    expect(asOf21.body.totalUnappliedPaise).toBe(0)
    expect(asOf21.body.totalEntries).toBe(0)
    expect(asOf21.body.reconciles).toBe(true)

    const asOf22 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-22`).set(authHeaders(accountant))
    expect(asOf22.status).toBe(200)
    expect(asOf22.body.asOf).toBe('2026-12-22')
    expect(asOf22.body.totalBalancePaise).toBe(100000)
    expect(asOf22.body.totalOutstandingPaise).toBe(100000)
    expect(asOf22.body.totalUnappliedPaise).toBe(0)
    expect(asOf22.body.reconciles).toBe(true)
    expect(asOf22.body.totalEntries).toBe(1)
    expect((asOf22.body.entries as Array<Record<string, any>>)[0]).toMatchObject({ id: bill, amountPaise: 100000, allocatedPaise: 0, outstandingPaise: 100000 })
    expect(asOf22.body.unappliedPayments).toHaveLength(0)
    expect(typeof asOf22.body.definitions.asOf).toBe('string')

    const asOf23 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-23`).set(authHeaders(accountant))
    expect(asOf23.status).toBe(200)
    expect(asOf23.body.totalBalancePaise).toBe(0)
    expect(asOf23.body.totalOutstandingPaise).toBe(0)
    expect(asOf23.body.totalUnappliedPaise).toBe(0)
    expect(asOf23.body.reconciles).toBe(true)
    expect(asOf23.body.totalEntries).toBe(2)
    const entries23 = asOf23.body.entries as Array<Record<string, any>>
    expect(entries23.find((e) => e.id === bill)).toMatchObject({ allocatedPaise: 100000, outstandingPaise: 0 })
    expect(entries23.find((e) => e.id === pay.body.entryId)).toMatchObject({ amountPaise: -100000, unappliedPaise: 0 })

    // Current (no asOf) matches the latest snapshot.
    const current = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}`).set(authHeaders(accountant))
    expect(current.body.totalBalancePaise).toBe(0)
    expect(current.body.totalOutstandingPaise).toBe(0)
    expect(current.body.reconciles).toBe(true)

    // Aging follows the same contract: 12-21 none; 12-22 has the 100000 bill; 12-23 has nothing outstanding.
    const aging21 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-21').set(authHeaders(accountant))
    expect(aging21.body.totalOutstandingPaise).toBe(0)
    expect(aging21.body.parties).toHaveLength(0)
    const aging22 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-22').set(authHeaders(accountant))
    expect(aging22.body.totals).toEqual({ '0-30': 100000, '31-60': 0, '61-90': 0, '90+': 0 })
    expect(aging22.body.totalOutstandingPaise).toBe(100000)
    expect(aging22.body.parties).toHaveLength(1)
    const aging23 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-23').set(authHeaders(accountant))
    expect(aging23.body.totalOutstandingPaise).toBe(0)
    expect(aging23.body.parties).toHaveLength(0)
    expect(typeof aging22.body.definitions.asOf).toBe('string')

    // Dashboard dues use the SAME as-of helper at asOf = dashboard date: 12-22 still shows the bill; 12-23 shows 0.
    const dash22 = await request(h.app).get('/api/reports/dashboard?date=2026-12-22').set(authHeaders(accountant))
    expect(dash22.status).toBe(200)
    expect(dash22.body.customerDues).toMatchObject({ asOf: '2026-12-22', scope: 'as-of-date', totalPaise: 100000, grossOutstandingPaise: 100000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 0, ledgerBalancePaise: 100000, reconciles: true })
    expect(dash22.body.scopes.customerDues).toMatch(/as-of-date/)
    const dash23 = await request(h.app).get('/api/reports/dashboard?date=2026-12-23').set(authHeaders(accountant))
    expect(dash23.body.customerDues).toMatchObject({ asOf: '2026-12-23', totalPaise: 0, grossOutstandingPaise: 0, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 0, ledgerBalancePaise: 0, reconciles: true })
  })

  it('aging asOf before the payment date shows the bill outstanding (Repro B); same-day payment counts', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)

    const bill = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'B3-INV-2', docDate: '2026-12-01', amountPaise: 100000 })
    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 100000, mode: 'bank', businessDate: '2026-12-20', idempotencyKey: 'b3-pay-1220' })
    expect(pay.status).toBe(200)
    expect(pay.body.ledgerBalancePaise).toBe(0)

    // Aging as of 2026-12-10: the 12-20 payment has not happened yet -> the 12-01 bill is 9 days old and outstanding.
    const aging10 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-10').set(authHeaders(accountant))
    expect(aging10.status).toBe(200)
    expect(aging10.body.totals).toEqual({ '0-30': 100000, '31-60': 0, '61-90': 0, '90+': 0 })
    expect(aging10.body.totalOutstandingPaise).toBe(100000)
    expect(aging10.body.parties).toHaveLength(1)
    expect(aging10.body.parties[0]).toMatchObject({ partyId: ids.customer1Id, totalOutstandingPaise: 100000, entryCount: 1, maxDaysOverdue: 9 })

    // Day before the payment: still outstanding, aged 18 days.
    const aging19 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-19').set(authHeaders(accountant))
    expect(aging19.body.totals).toEqual({ '0-30': 100000, '31-60': 0, '61-90': 0, '90+': 0 })
    expect(aging19.body.parties[0]).toMatchObject({ maxDaysOverdue: 18 })

    // On the payment's business_date (12-20) the allocation counts and nothing is outstanding.
    const aging20 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-20').set(authHeaders(accountant))
    expect(aging20.body.totalOutstandingPaise).toBe(0)
    expect(aging20.body.parties).toHaveLength(0)

    // Ledger asOf 12-19: only the bill exists in the snapshot (payment dated later is excluded).
    const ledger19 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-19`).set(authHeaders(accountant))
    expect(ledger19.body.totalBalancePaise).toBe(100000)
    expect(ledger19.body.totalOutstandingPaise).toBe(100000)
    expect(ledger19.body.totalUnappliedPaise).toBe(0)
    expect(ledger19.body.reconciles).toBe(true)
    expect(ledger19.body.totalEntries).toBe(1)
    expect((ledger19.body.entries as Array<Record<string, any>>)[0]).toMatchObject({ id: bill, outstandingPaise: 100000, allocatedPaise: 0 })

    // Ledger asOf 12-20: payment + its allocation are both in the snapshot; bill settled, nothing unapplied.
    const ledger20 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-20`).set(authHeaders(accountant))
    expect(ledger20.body.totalBalancePaise).toBe(0)
    expect(ledger20.body.totalOutstandingPaise).toBe(0)
    expect(ledger20.body.totalUnappliedPaise).toBe(0)
    expect(ledger20.body.reconciles).toBe(true)
    expect(ledger20.body.totalEntries).toBe(2)
    const e20 = ledger20.body.entries as Array<Record<string, any>>
    expect(e20.find((e) => e.id === bill)).toMatchObject({ outstandingPaise: 0, allocatedPaise: 100000 })
    expect(e20.find((e) => e.id === bill)!.allocations).toHaveLength(1)

    // Dashboard dues at asOf 12-10 follow the same historical snapshot (bill still 100000 due).
    const dash10 = await request(h.app).get('/api/reports/dashboard?date=2026-12-10').set(authHeaders(accountant))
    expect(dash10.status).toBe(200)
    expect(dash10.body.customerDues).toMatchObject({ asOf: '2026-12-10', totalPaise: 100000, grossOutstandingPaise: 100000, unappliedPaymentsPaise: 0, unappliedCreditsPaise: 0, reconciles: true })
  })

  it('only allocates a payment to bills dated on/before its business date (auto and explicit)', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)
    const accountant = await login(h.app, ...DEMO.accountant)

    const billEarly = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'B3-EARLY', docDate: '2026-12-01', amountPaise: 10000 })
    const billLate = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'B3-LATE', docDate: '2026-12-22', amountPaise: 50000 })

    // Payment dated 2026-12-10: auto-allocation may only settle the 12-01 bill; the 12-22 bill is not eligible and
    // the 50000 remainder stays unapplied.
    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 60000, mode: 'bank', businessDate: '2026-12-10', idempotencyKey: 'b3-bill-date-pay-1' })
    expect(pay.status).toBe(200)
    expect(pay.body.allocations).toEqual([{ entryId: billEarly, amountPaise: 10000 }])
    expect(pay.body.unappliedPaise).toBe(50000)
    expect(pay.body.payment).toMatchObject({ allocatedPaise: 10000, unappliedPaise: 50000 })

    // Explicit allocation to a bill dated after the payment business date is rejected (create and top-up paths).
    const explicitLate = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 5000, mode: 'bank', businessDate: '2026-12-10', allocations: [{ entryId: billLate, amountPaise: 5000 }], idempotencyKey: 'b3-late-explicit-1' })
    expect(explicitLate.status).toBe(400)
    expect(explicitLate.body.error.code).toBe('BILL_AFTER_PAYMENT_DATE')
    expect(explicitLate.body.error.details).toMatchObject({ entryId: billLate, billDocDate: '2026-12-22', paymentBusinessDate: '2026-12-10' })

    const topUpLate = await request(h.app)
      .post(`/api/payments/${pay.body.payment.id}/allocations`)
      .set(authHeaders(owner))
      .send({ allocations: [{ entryId: billLate, amountPaise: 1000 }] })
    expect(topUpLate.status).toBe(400)
    expect(topUpLate.body.error.code).toBe('BILL_AFTER_PAYMENT_DATE')
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM allocations WHERE payment_id = ?').get(pay.body.payment.id) as { c: number }).c)).toBe(1)
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM payments').get() as { c: number }).c)).toBe(1)

    // Snapshot at 12-22: early bill settled, late bill 50000 outstanding, 50000 payment unapplied -> balance 0, reconciles.
    const ledger22 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-22`).set(authHeaders(accountant))
    expect(ledger22.body.totalBalancePaise).toBe(0)
    expect(ledger22.body.totalOutstandingPaise).toBe(50000)
    expect(ledger22.body.totalUnappliedPaymentsPaise).toBe(50000)
    expect(ledger22.body.totalUnappliedCreditsPaise).toBe(0)
    expect(ledger22.body.reconciles).toBe(true)
    const e22 = ledger22.body.entries as Array<Record<string, any>>
    expect(e22.find((e) => e.id === billEarly)).toMatchObject({ outstandingPaise: 0, allocatedPaise: 10000 })
    expect(e22.find((e) => e.id === billLate)).toMatchObject({ outstandingPaise: 50000, allocatedPaise: 0 })
    expect(ledger22.body.unappliedPayments).toHaveLength(1)
    expect(ledger22.body.unappliedPayments[0]).toMatchObject({ entryId: pay.body.entryId, amountPaise: 60000, unappliedPaise: 50000 })

    // Snapshot at 12-02: only the early bill exists (payment dated 12-10 and the 12-22 bill are excluded), reconciles.
    const ledger02 = await request(h.app).get(`/api/ledger/customer/${ids.customer1Id}?asOf=2026-12-02`).set(authHeaders(accountant))
    expect(ledger02.body.totalBalancePaise).toBe(10000)
    expect(ledger02.body.totalOutstandingPaise).toBe(10000)
    expect(ledger02.body.totalUnappliedPaise).toBe(0)
    expect(ledger02.body.totalEntries).toBe(1)
    expect(ledger02.body.reconciles).toBe(true)
    const aging02 = await request(h.app).get('/api/ledger/aging?partyType=customer&asOf=2026-12-02').set(authHeaders(accountant))
    expect(aging02.body.totals).toEqual({ '0-30': 10000, '31-60': 0, '61-90': 0, '90+': 0 })
  })

  it('supports an optional idempotency key on payment allocations: an exact retry replays instead of 409 duplicate', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const ids = seedLookup(h.db)
    const owner = await login(h.app, ...DEMO.owner)

    const bill1 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'ALLOC-IDEM-1', docDate: '2026-12-01', amountPaise: 10000 })
    const bill2 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'ALLOC-IDEM-2', docDate: '2026-12-02', amountPaise: 10000 })
    const bill3 = insertLedgerEntry(h.db, { storeId: ids.storeId, partyType: 'customer', partyId: ids.customer1Id, entryType: 'sale', docType: 'sale', docNo: 'ALLOC-IDEM-3', docDate: '2026-12-03', amountPaise: 10000 })

    const pay = await request(h.app)
      .post('/api/payments')
      .set(authHeaders(owner))
      .send({ partyType: 'customer', partyId: ids.customer1Id, amountPaise: 20000, mode: 'bank', allocations: [{ entryId: bill1, amountPaise: 5000 }], idempotencyKey: 'alloc-idem-pay-1' })
    expect(pay.status).toBe(200)
    const paymentId = pay.body.payment.id as string
    expect(pay.body.unappliedPaise).toBe(15000)

    const allocBody = { allocations: [{ entryId: bill2, amountPaise: 5000 }], idempotencyKey: 'alloc-idem-1' }
    const first = await request(h.app).post(`/api/payments/${paymentId}/allocations`).set(authHeaders(owner)).send(allocBody)
    expect(first.status).toBe(200)
    expect(first.body.unappliedPaise).toBe(10000)
    expect(first.body.allocations).toHaveLength(2)

    // Exact retry with the same key returns the original body and posts no second allocation.
    const replay = await request(h.app).post(`/api/payments/${paymentId}/allocations`).set(authHeaders(owner)).send(allocBody)
    expect(replay.status).toBe(200)
    expect(replay.body.unappliedPaise).toBe(10000)
    expect(replay.body.allocations).toHaveLength(2)
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM allocations WHERE payment_id = ?').get(paymentId) as { c: number }).c)).toBe(2)

    // Same key with a different payload conflicts; a retry without a key is still state-safe 409 DUPLICATE.
    const conflict = await request(h.app).post(`/api/payments/${paymentId}/allocations`).set(authHeaders(owner)).send({ allocations: [{ entryId: bill2, amountPaise: 1000 }], idempotencyKey: 'alloc-idem-1' })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    const duplicateNoKey = await request(h.app).post(`/api/payments/${paymentId}/allocations`).set(authHeaders(owner)).send({ allocations: [{ entryId: bill2, amountPaise: 5000 }] })
    expect(duplicateNoKey.status).toBe(409)
    expect(duplicateNoKey.body.error.code).toBe('DUPLICATE_ALLOCATION')

    // Header key also works (new bill: a bill can only be allocated once per payment).
    const viaHeader = await request(h.app)
      .post(`/api/payments/${paymentId}/allocations`)
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'alloc-idem-header-1' })
      .send({ allocations: [{ entryId: bill3, amountPaise: 1000 }] })
    expect(viaHeader.status).toBe(200)
    expect(viaHeader.body.unappliedPaise).toBe(9000)
    const viaHeaderReplay = await request(h.app)
      .post(`/api/payments/${paymentId}/allocations`)
      .set({ ...authHeaders(owner), 'Idempotency-Key': 'alloc-idem-header-1' })
      .send({ allocations: [{ entryId: bill3, amountPaise: 1000 }] })
    expect(viaHeaderReplay.status).toBe(200)
    expect(viaHeaderReplay.body.unappliedPaise).toBe(9000)
    expect(viaHeaderReplay.body.allocations).toHaveLength(3)
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM allocations WHERE payment_id = ?').get(paymentId) as { c: number }).c)).toBe(3)
  })
})
