import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { authHeaders, DEMO, login, makeHarness, type TestHarness } from '../helpers/app'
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
let pharmacist: Awaited<ReturnType<typeof login>>
let cashier: Awaited<ReturnType<typeof login>>
let accountant: Awaited<ReturnType<typeof login>>
let stock: Awaited<ReturnType<typeof login>>

beforeEach(async () => {
  h = makeHarness()
  owner = await login(h.app, ...DEMO.owner)
  pharmacist = await login(h.app, ...DEMO.pharmacist)
  cashier = await login(h.app, ...DEMO.cashier)
  accountant = await login(h.app, ...DEMO.accountant)
  stock = await login(h.app, ...DEMO.stock)
})

afterEach(() => {
  h.close()
})

function supplierPayable(supplierId: string): number {
  return Number(
    (h.db.prepare("SELECT COALESCE(SUM(amount_paise), 0) AS b FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND party_id = ?").get(storeIdOf(h), supplierId) as { b: number }).b,
  )
}

function supplierLedgerEntries(supplierId: string): Array<{ id: string; entry_type: string; amount_paise: number; doc_type: string; doc_id: string | null; doc_no: string | null }> {
  return h.db
    .prepare("SELECT id, entry_type, amount_paise, doc_type, doc_id, doc_no FROM ledger_entries WHERE store_id = ? AND party_type = 'supplier' AND party_id = ? ORDER BY rowid")
    .all(storeIdOf(h), supplierId) as Array<{ id: string; entry_type: string; amount_paise: number; doc_type: string; doc_id: string | null; doc_no: string | null }>
}

interface DispatchedReturnSetup {
  supplierId: string
  productId: string
  lotId: string
  purchaseId: string
  returnId: string
  returnNo: string
  qtyBase: number
}

async function dispatchedReturn(o: { sku: string; supplierCode?: string; qtyBase?: number; costPaisePerBase?: number; purchaseTotalPaise?: number }): Promise<DispatchedReturnSetup> {
  const qtyBase = o.qtyBase ?? 10
  const cost = o.costPaisePerBase ?? 5000
  const supplierId = createSupplier(h, { code: o.supplierCode ?? `C-SUP-${o.sku}`, name: `Claim Supplier ${o.sku}`, leadTimeDays: 2, returnWindowDays: 30, termsVerified: true })
  const productId = createProduct(h, { sku: o.sku, name: `Claim Product ${o.sku}`, packSize: 10, purchaseFactor: 10 })
  const purchase = addPurchase(h, {
    supplierId,
    totalPaise: o.purchaseTotalPaise ?? qtyBase * cost,
    lines: [{ productId, qtyBase, batchNo: `${o.sku}-B1`, expiryDate: '2027-06-30' }],
  })
  const lotId = addLot(h, {
    productId,
    supplierId,
    purchaseId: purchase.purchaseId,
    purchaseLineId: purchase.lineIds[0],
    batchNo: `${o.sku}-B1`,
    expiryDate: '2027-06-30',
    qtyBase,
    costPaisePerBase: cost,
  })
  const created = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId, qtyBase, reason: 'expiry' })
  expect(created.status).toBe(200)
  const dispatched = await request(h.app).post(`/api/supplier-returns/${created.body.id}/dispatch`).set(authHeaders(stock))
  expect(dispatched.status).toBe(200)
  return { supplierId, productId, lotId, purchaseId: purchase.purchaseId, returnId: created.body.id, returnNo: created.body.returnNo, qtyBase }
}

async function event(returnId: string, body: Record<string, unknown>, session = owner) {
  return request(h.app).post(`/api/supplier-returns/${returnId}/events`).set(authHeaders(session)).send(body)
}

describe('EXP-03 supplier return claim tracking', () => {
  it('records acknowledgement, accepted 6 / rejected 2 / pending 2, blocks over-allocation and duplicate acknowledgement double-count', async () => {
    const setup = await dispatchedReturn({ sku: 'C-RECON-1' })
    // Events are not allowed before dispatch.
    const draftLot = addLot(h, { productId: setup.productId, supplierId: setup.supplierId, purchaseId: setup.purchaseId, batchNo: 'C-DRAFT-B', expiryDate: '2027-06-30', qtyBase: 5, costPaisePerBase: 5000 })
    const draft = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId: draftLot, qtyBase: 2, reason: 'expiry' })
    const early = await event(draft.body.id, { type: 'accepted', qtyBase: 1 })
    expect(early.status).toBe(409)
    expect(early.body.error.code).toBe('RETURN_NOT_DISPATCHED')

    // Permission split: pharmacist can record supplier decisions but not settle credits.
    expect((await event(setup.returnId, { type: 'accepted', qtyBase: 1 }, cashier)).status).toBe(403)
    expect((await event(setup.returnId, { type: 'accepted', qtyBase: 1 }, accountant)).status).toBe(403)
    const ack = await event(setup.returnId, { type: 'acknowledged', reference: 'SUP-ACK-001', note: 'Supplier acknowledged return' }, pharmacist)
    expect(ack.status).toBe(200)
    expect(ack.body.status).toBe('dispatched')
    expect(ack.body.reconciliation).toMatchObject({ acknowledgedCount: 1, acceptedQty: 0, rejectedQty: 0, pendingQty: 10, acceptedValuePaise: 0, claimableValuePaise: 50000 })

    // Repeating acknowledgement is a no-op and never changes accepted/rejected/pending quantities.
    const ackAgain = await event(setup.returnId, { type: 'acknowledged', reference: 'SUP-ACK-001' })
    expect(ackAgain.status).toBe(200)
    expect(ackAgain.body.duplicate).toBe(true)
    expect(ackAgain.body.events.filter((e: any) => e.type === 'acknowledged')).toHaveLength(1)
    expect(ackAgain.body.reconciliation).toMatchObject({ acknowledgedCount: 1, acceptedQty: 0, rejectedQty: 0, pendingQty: 10 })

    const badQty = await event(setup.returnId, { type: 'accepted', qtyBase: 0 })
    expect(badQty.status).toBe(400)

    const accepted6 = await event(setup.returnId, { type: 'accepted', qtyBase: 6, reference: 'SUP-ACK-001' })
    expect(accepted6.status).toBe(200)
    expect(accepted6.body.reconciliation).toMatchObject({
      qtyTotal: 10, acceptedQty: 6, rejectedQty: 0, pendingQty: 4, acceptedValuePaise: 30000, rejectedValuePaise: 0, pendingValuePaise: 20000, claimableValuePaise: 30000, creditedPaise: 0, settledValuePaise: 0, outstandingClaimPaise: 50000,
    })
    expect(accepted6.body.status).toBe('partially_settled')

    const rejected2 = await event(setup.returnId, { type: 'rejected', qtyBase: 2, note: 'Damaged seal' })
    expect(rejected2.status).toBe(200)
    expect(rejected2.body.reconciliation).toMatchObject({
      acceptedQty: 6, rejectedQty: 2, pendingQty: 2, acceptedValuePaise: 30000, rejectedValuePaise: 10000, pendingValuePaise: 10000, claimableValuePaise: 30000, outstandingClaimPaise: 50000,
    })
    expect(rejected2.body.status).toBe('partially_settled')

    // Accepted + rejected can never exceed the dispatched quantity.
    const rejectTooMany = await event(setup.returnId, { type: 'rejected', qtyBase: 5 })
    expect(rejectTooMany.status).toBe(409)
    expect(rejectTooMany.body.error.code).toBe('QTY_EXCEEDS_RETURN')
    expect(rejectTooMany.body.error.details.remainingQty).toBe(2)
    const acceptTooMany = await event(setup.returnId, { type: 'accepted', qtyBase: 3 })
    expect(acceptTooMany.status).toBe(409)
    expect(acceptTooMany.body.error.code).toBe('QTY_EXCEEDS_RETURN')

    // The rejected 2 + accepted 6 reconcile with 2 pending, and duplicate ack did not change anything.
    const detail = await request(h.app).get(`/api/supplier-returns/${setup.returnId}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.events.map((e: any) => e.type)).toEqual(['acknowledged', 'accepted', 'rejected'])
    expect(detail.body.reconciliation).toMatchObject({ acceptedQty: 6, rejectedQty: 2, pendingQty: 2, acknowledgedCount: 1 })

    // No ledger/credit was created by quantity decisions.
    expect(supplierLedgerEntries(setup.supplierId)).toHaveLength(1)
    expect(supplierPayable(setup.supplierId)).toBe(50000)

    // Audit trail retained for every recorded event.
    const audit = h.db.prepare("SELECT action FROM audit_events WHERE entity_type = 'supplier_return' AND entity_id = ? ORDER BY rowid").all(setup.returnId) as Array<{ action: string }>
    expect(audit.map((a) => a.action)).toEqual([
      'supplier_return.created',
      'supplier_return.dispatched',
      'supplier_return.acknowledged',
      'supplier_return.accepted',
      'supplier_return.rejected',
    ])
  })

  it('settles proportional credit (₹300 of a ₹500 claim), reduces supplier payable only by the recorded credit, rejects duplicates/excess and writes off the remainder', async () => {
    const setup = await dispatchedReturn({ sku: 'C-CREDIT-1' })
    expect(supplierPayable(setup.supplierId)).toBe(50000)
    const purchaseEntry = supplierLedgerEntries(setup.supplierId)[0]

    // Accept 8, reject 2 => accepted value 40000, claimable 40000.
    expect((await event(setup.returnId, { type: 'accepted', qtyBase: 6 })).status).toBe(200)
    expect((await event(setup.returnId, { type: 'rejected', qtyBase: 2 })).status).toBe(200)
    const acceptedMore = await event(setup.returnId, { type: 'accepted', qtyBase: 2 })
    expect(acceptedMore.status).toBe(200)
    expect(acceptedMore.body.reconciliation).toMatchObject({ acceptedQty: 8, rejectedQty: 2, pendingQty: 0, acceptedValuePaise: 40000, claimableValuePaise: 40000 })

    // Claim.settle is owner-only in the matrix; pharmacist can manage claims but not settle credits.
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 30000 }, pharmacist)).status).toBe(403)
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 30000 }, cashier)).status).toBe(403)

    const invalidAmount = await event(setup.returnId, { type: 'credit_note', amountPaise: 0 })
    expect(invalidAmount.status).toBe(400)
    const excessive = await event(setup.returnId, { type: 'credit_note', amountPaise: 50000 })
    expect(excessive.status).toBe(409)
    expect(excessive.body.error.code).toBe('CREDIT_EXCEEDS_CLAIM')
    expect(excessive.body.error.details.remainingClaimablePaise).toBe(40000)

    const credit300 = await event(setup.returnId, { type: 'credit_note', amountPaise: 30000, reference: 'CN-2026-001', note: 'Partial credit note received' })
    expect(credit300.status).toBe(200)
    expect(credit300.body.reconciliation).toMatchObject({
      expectedValuePaise: 50000, acceptedQty: 8, rejectedQty: 2, acceptedValuePaise: 40000, creditedPaise: 30000,
      replacementQty: 0, replacementValuePaise: 0, writtenOffPaise: 0, settledValuePaise: 30000, outstandingClaimPaise: 20000,
    })
    expect(credit300.body.status).toBe('partially_settled')
    expect(credit300.body.ledgerEntryIds).toHaveLength(1)

    // Exactly one negative supplier ledger entry of 30000 and one adjustment payment/allocations row set.
    const entriesAfter300 = supplierLedgerEntries(setup.supplierId)
    expect(entriesAfter300).toHaveLength(2)
    expect(entriesAfter300[1]).toMatchObject({ entry_type: 'credit_note', amount_paise: -30000, doc_type: 'supplier_return', doc_id: setup.returnId, doc_no: setup.returnNo })
    expect(supplierPayable(setup.supplierId)).toBe(20000) // 50000 - 30000: payable reduced only by the recorded credit
    const payments = h.db
      .prepare("SELECT id, entry_id, amount_paise, mode, status, reference FROM payments WHERE store_id = ? AND party_type = 'supplier' AND party_id = ? ORDER BY rowid")
      .all(storeIdOf(h), setup.supplierId) as Array<{ id: string; entry_id: string; amount_paise: number; mode: string; status: string; reference: string | null }>
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({ entry_id: entriesAfter300[1].id, amount_paise: 30000, mode: 'adjustment', status: 'confirmed' })
    const allocations = h.db.prepare('SELECT entry_id, amount_paise FROM allocations WHERE payment_id = ? ORDER BY rowid').all(payments[0].id) as Array<{ entry_id: string; amount_paise: number }>
    expect(allocations).toEqual([{ entry_id: purchaseEntry.id, amount_paise: 30000 }])

    // Duplicate/excess credit: remaining claimable is 10000, so another 30000 or 10001 is rejected without ledger writes.
    const duplicate = await event(setup.returnId, { type: 'credit_note', amountPaise: 30000, reference: 'CN-2026-001' })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('CREDIT_EXCEEDS_CLAIM')
    expect(duplicate.body.error.details.remainingClaimablePaise).toBe(10000)
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 10001 })).status).toBe(409)
    expect(supplierLedgerEntries(setup.supplierId)).toHaveLength(2)
    expect(supplierPayable(setup.supplierId)).toBe(20000)

    // Remaining 10000 credit moves payable to 10000 and leaves 10000 claim outstanding, then write_off closes it.
    const credit100 = await event(setup.returnId, { type: 'credit_note', amountPaise: 10000, reference: 'CN-2026-002' })
    expect(credit100.status).toBe(200)
    expect(credit100.body.reconciliation).toMatchObject({ creditedPaise: 40000, settledValuePaise: 40000, outstandingClaimPaise: 10000 })
    expect(credit100.body.status).toBe('partially_settled')
    expect(supplierPayable(setup.supplierId)).toBe(10000)
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 1 })).status).toBe(409)

    const writeOffTooMuch = await event(setup.returnId, { type: 'write_off', amountPaise: 10001 })
    expect(writeOffTooMuch.status).toBe(409)
    expect(writeOffTooMuch.body.error.code).toBe('WRITE_OFF_EXCEEDS_OUTSTANDING')
    const writeOff = await event(setup.returnId, { type: 'write_off', amountPaise: 10000, note: 'Rejected quantity written off' })
    expect(writeOff.status).toBe(200)
    expect(writeOff.body.status).toBe('settled')
    expect(writeOff.body.reconciliation).toMatchObject({ creditedPaise: 40000, writtenOffPaise: 10000, settledValuePaise: 50000, outstandingClaimPaise: 0 })
    // Write-off records the loss but does not reduce the supplier payable further.
    expect(supplierPayable(setup.supplierId)).toBe(10000)

    // Settled returns are closed to further claim events.
    const afterSettled = await event(setup.returnId, { type: 'accepted', qtyBase: 1 })
    expect(afterSettled.status).toBe(409)
    expect(afterSettled.body.error.code).toBe('RETURN_SETTLED')
    const ackAfterSettled = await event(setup.returnId, { type: 'acknowledged' })
    expect(ackAfterSettled.status).toBe(409)
  })
})

describe('EXP-04 supplier credit note and replacement settlement', () => {
  it('leaves a credit larger than the open supplier payable unapplied and preserves the finance ledger reconciliation identity', async () => {
    // Purchase payable is only 10000, while the claim (10 units at 5000) is 50000.
    const supplierId = createSupplier(h, { code: 'C-UNALLOC-SUP', termsVerified: true })
    const productId = createProduct(h, { sku: 'C-UNALLOC-1', packSize: 10, purchaseFactor: 10 })
    const purchase = addPurchase(h, { supplierId, totalPaise: 10000, lines: [{ productId, qtyBase: 10, batchNo: 'C-UNALLOC-B', expiryDate: '2027-06-30' }] })
    const lotId = addLot(h, { productId, supplierId, purchaseId: purchase.purchaseId, purchaseLineId: purchase.lineIds[0], batchNo: 'C-UNALLOC-B', expiryDate: '2027-06-30', qtyBase: 10, costPaisePerBase: 5000 })
    const created = await request(h.app).post('/api/supplier-returns').set(authHeaders(owner)).send({ lotId, qtyBase: 10, reason: 'expiry' })
    await request(h.app).post(`/api/supplier-returns/${created.body.id}/dispatch`).set(authHeaders(stock))
    expect(supplierPayable(supplierId)).toBe(10000)

    const credit = await event(created.body.id, { type: 'credit_note', amountPaise: 30000, reference: 'CN-UNALLOC-1' })
    expect(credit.status).toBe(200)
    expect(credit.body.reconciliation).toMatchObject({ creditedPaise: 30000, settledValuePaise: 30000, outstandingClaimPaise: 20000 })

    // Credit exceeds the open payable: no adjustment payment/allocations are created, the full credit is unapplied.
    expect(supplierLedgerEntries(supplierId).map((e) => ({ entry_type: e.entry_type, amount_paise: e.amount_paise }))).toEqual([
      { entry_type: 'purchase', amount_paise: 10000 },
      { entry_type: 'credit_note', amount_paise: -30000 },
    ])
    expect(supplierPayable(supplierId)).toBe(-20000)
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM payments WHERE store_id = ? AND party_type = 'supplier'").get(storeIdOf(h)) as { c: number }).c).toBe(0)
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM allocations').get() as { c: number }).c).toBe(0)

    // Finance report identity: gross bills - unapplied payments - unapplied credits == SUM(ledger entries).
    const gross = Number((h.db.prepare("SELECT COALESCE(SUM(e.amount_paise - COALESCE((SELECT SUM(a.amount_paise) FROM allocations a WHERE a.entry_id = e.id), 0)), 0) AS v FROM ledger_entries e WHERE e.store_id = ? AND e.party_type = 'supplier' AND e.amount_paise > 0").get(storeIdOf(h)) as { v: number }).v)
    const unappliedPayments = Number((h.db.prepare("SELECT COALESCE(SUM(p.amount_paise - COALESCE((SELECT SUM(a.amount_paise) FROM allocations a WHERE a.payment_id = p.id), 0)), 0) AS v FROM payments p WHERE p.store_id = ? AND p.party_type = 'supplier' AND p.status = 'confirmed'").get(storeIdOf(h)) as { v: number }).v)
    const unappliedCredits = Number((h.db.prepare("SELECT COALESCE(SUM(-e.amount_paise), 0) AS v FROM ledger_entries e WHERE e.store_id = ? AND e.party_type = 'supplier' AND e.amount_paise < 0 AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.entry_id = e.id)").get(storeIdOf(h)) as { v: number }).v)
    expect(gross).toBe(10000)
    expect(unappliedPayments).toBe(0)
    expect(unappliedCredits).toBe(30000)
    expect(gross - unappliedPayments - unappliedCredits).toBe(supplierPayable(supplierId))

    // The remaining 20000 of the claim can still be credited; the whole credit stays unapplied.
    expect((await event(created.body.id, { type: 'credit_note', amountPaise: 20001 })).status).toBe(409)
    const rest = await event(created.body.id, { type: 'credit_note', amountPaise: 20000, reference: 'CN-UNALLOC-2' })
    expect(rest.status).toBe(200)
    expect(rest.body.status).toBe('settled')
    expect(rest.body.reconciliation).toMatchObject({ creditedPaise: 50000, outstandingClaimPaise: 0 })
    expect(supplierPayable(supplierId)).toBe(-40000)
    expect((h.db.prepare("SELECT COUNT(*) AS c FROM payments WHERE store_id = ? AND party_type = 'supplier'").get(storeIdOf(h)) as { c: number }).c).toBe(0)
  })

  it('allows a credit note against the full expected claim before quantity decisions, then caps further credits after accepted qty is recorded', async () => {
    const setup = await dispatchedReturn({ sku: 'C-CREDIT-2' })
    // No accepted/rejected qty yet: claimable = expected 50000.
    const credit = await event(setup.returnId, { type: 'credit_note', amountPaise: 30000 })
    expect(credit.status).toBe(200)
    expect(credit.body.reconciliation).toMatchObject({ acceptedQty: 0, claimableValuePaise: 50000, creditedPaise: 30000, outstandingClaimPaise: 20000 })
    expect(credit.body.status).toBe('partially_settled')

    // Recording accepted qty later must not invalidate the already-recorded credit; accepted 6 => 30000.
    const accept6 = await event(setup.returnId, { type: 'accepted', qtyBase: 6 })
    expect(accept6.status).toBe(200)
    expect(accept6.body.reconciliation).toMatchObject({ acceptedQty: 6, acceptedValuePaise: 30000, claimableValuePaise: 30000, creditedPaise: 30000, outstandingClaimPaise: 20000 })
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 100 })).status).toBe(409)

    // Accept the remaining 4: accepted value 50000, claimable 50000 - 30000 credited = 20000.
    const accept4 = await event(setup.returnId, { type: 'accepted', qtyBase: 4 })
    expect(accept4.status).toBe(200)
    expect(accept4.body.reconciliation).toMatchObject({ acceptedQty: 10, rejectedQty: 0, pendingQty: 0, acceptedValuePaise: 50000, claimableValuePaise: 50000, creditedPaise: 30000, outstandingClaimPaise: 20000 })
    const finalCredit = await event(setup.returnId, { type: 'credit_note', amountPaise: 20000 })
    expect(finalCredit.status).toBe(200)
    expect(finalCredit.body.status).toBe('settled')
    expect(finalCredit.body.reconciliation).toMatchObject({ creditedPaise: 50000, outstandingClaimPaise: 0 })
    expect(supplierPayable(setup.supplierId)).toBe(0)
  })

  it('records a replacement against a posted purchase receipt without creating stock or credit, consumes accepted value and rejects invalid receipts', async () => {
    const setup = await dispatchedReturn({ sku: 'C-REPL-1' })
    const otherSupplier = createSupplier(h, { code: 'C-REPL-OTHER', termsVerified: true })
    const otherProduct = createProduct(h, { sku: 'C-REPL-OTHER-P', packSize: 10, purchaseFactor: 10 })
    const otherPurchase = addPurchase(h, { supplierId: otherSupplier, totalPaise: 0, lines: [{ productId: otherProduct, qtyBase: 2 }] })
    const draftPurchase = addPurchase(h, { supplierId: setup.supplierId, status: 'draft', totalPaise: 0, lines: [{ productId: setup.productId, qtyBase: 4 }] })
    const noLinePurchase = addPurchase(h, { supplierId: setup.supplierId, totalPaise: 0, lines: [] })
    // Replacement receipt posted by the purchasing module: 4 units received into a new lot.
    const receipt = addPurchase(h, { supplierId: setup.supplierId, totalPaise: 0, lines: [{ productId: setup.productId, qtyBase: 4, batchNo: 'C-REPL-B1', expiryDate: '2027-08-31' }] })
    const replacementLot = addLot(h, { productId: setup.productId, supplierId: setup.supplierId, purchaseId: receipt.purchaseId, purchaseLineId: receipt.lineIds[0], batchNo: 'C-REPL-B1', expiryDate: '2027-08-31', qtyBase: 4, costPaisePerBase: 5000 })
    expect(saleableOf(h, replacementLot)).toBe(4)

    const accept4 = await event(setup.returnId, { type: 'accepted', qtyBase: 4, note: 'Supplier accepted 4 for replacement' })
    expect(accept4.status).toBe(200)
    expect(accept4.body.reconciliation).toMatchObject({ acceptedQty: 4, acceptedValuePaise: 20000, claimableValuePaise: 20000, replacementQty: 0 })

    // Replacement validation: needs a posted receipt from the same supplier that contains the product.
    const missingPurchase = await event(setup.returnId, { type: 'replacement', qtyBase: 4 })
    expect(missingPurchase.status).toBe(400)
    expect(missingPurchase.body.error.code).toBe('PURCHASE_REQUIRED')
    const draftReceipt = await event(setup.returnId, { type: 'replacement', qtyBase: 4, purchaseId: draftPurchase.purchaseId })
    expect(draftReceipt.status).toBe(409)
    expect(draftReceipt.body.error.code).toBe('PURCHASE_NOT_POSTED')
    const wrongSupplier = await event(setup.returnId, { type: 'replacement', qtyBase: 4, purchaseId: otherPurchase.purchaseId })
    expect(wrongSupplier.status).toBe(409)
    expect(wrongSupplier.body.error.code).toBe('SUPPLIER_MISMATCH')
    const wrongProduct = await event(setup.returnId, { type: 'replacement', qtyBase: 4, purchaseId: noLinePurchase.purchaseId })
    expect(wrongProduct.status).toBe(409)
    expect(wrongProduct.body.error.code).toBe('REPLACEMENT_PRODUCT_MISMATCH')
    const tooMany = await event(setup.returnId, { type: 'replacement', qtyBase: 5, purchaseId: receipt.purchaseId })
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error.code).toBe('REPLACEMENT_EXCEEDS_ACCEPTED_QTY')

    const movementsBefore = Number((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c)
    const lotsBefore = Number((h.db.prepare('SELECT COUNT(*) AS c FROM lots WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c)
    const replacement = await event(setup.returnId, { type: 'replacement', qtyBase: 4, purchaseId: receipt.purchaseId, reference: 'REPL-ACK-001', note: 'Replacement received on posted invoice' })
    expect(replacement.status).toBe(200)
    expect(replacement.body.reconciliation).toMatchObject({
      acceptedQty: 4, pendingQty: 6, acceptedValuePaise: 20000, creditedPaise: 0, replacementQty: 4, replacementValuePaise: 20000, settledValuePaise: 20000, outstandingClaimPaise: 30000,
    })
    expect(replacement.body.status).toBe('partially_settled')
    expect(replacement.body.events.at(-1)).toMatchObject({ type: 'replacement', qtyBase: 4, amountPaise: 0, purchaseId: receipt.purchaseId })
    // Replacement is only a claim record: claims never posts stock or creates a supplier credit.
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c)).toBe(movementsBefore)
    expect(Number((h.db.prepare('SELECT COUNT(*) AS c FROM lots WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c)).toBe(lotsBefore)
    expect(saleableOf(h, replacementLot)).toBe(4)
    expect(supplierPayable(setup.supplierId)).toBe(50000)
    expect(supplierLedgerEntries(setup.supplierId)).toHaveLength(1)

    // Replacement consumed the accepted value: no credit may be claimed against those same 4 units.
    const blockedCredit = await event(setup.returnId, { type: 'credit_note', amountPaise: 1 })
    expect(blockedCredit.status).toBe(409)
    expect(blockedCredit.body.error.code).toBe('CREDIT_EXCEEDS_CLAIM')
    // Another replacement is also rejected (accepted qty already fully replaced).
    expect((await event(setup.returnId, { type: 'replacement', qtyBase: 1, purchaseId: receipt.purchaseId })).status).toBe(409)

    // Accept the remaining 6: accepted value 50000, replacement consumed 20000 => 30000 claimable credit.
    expect((await event(setup.returnId, { type: 'accepted', qtyBase: 6 })).status).toBe(200)
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 30001 })).status).toBe(409)
    const credit = await event(setup.returnId, { type: 'credit_note', amountPaise: 30000, reference: 'CN-REPL-001' })
    expect(credit.status).toBe(200)
    expect(credit.body.reconciliation).toMatchObject({ acceptedQty: 10, replacementQty: 4, replacementValuePaise: 20000, creditedPaise: 30000, settledValuePaise: 50000, outstandingClaimPaise: 0 })
    expect(credit.body.status).toBe('settled')
    // Only the 30000 credit reduces payable; the replacement did not.
    expect(supplierPayable(setup.supplierId)).toBe(20000)
    expect(supplierLedgerEntries(setup.supplierId)).toHaveLength(2)
    // A settled return keeps its replacement link and cannot receive more credit/replacement events.
    expect((await event(setup.returnId, { type: 'credit_note', amountPaise: 1 })).body.error.code).toBe('RETURN_SETTLED')
    expect((await event(setup.returnId, { type: 'replacement', qtyBase: 1, purchaseId: receipt.purchaseId })).status).toBe(409)
  })

  it('fully rejected claim cannot receive credit; disposition keeps rejected stock out of saleable; write_off settles the loss', async () => {
    const setup = await dispatchedReturn({ sku: 'C-REJECT-1' })
    const rejectAll = await event(setup.returnId, { type: 'rejected', qtyBase: 10, note: 'Supplier rejected full return' })
    expect(rejectAll.status).toBe(200)
    expect(rejectAll.body.status).toBe('rejected')
    expect(rejectAll.body.reconciliation).toMatchObject({ acceptedQty: 0, rejectedQty: 10, pendingQty: 0, acceptedValuePaise: 0, rejectedValuePaise: 50000, claimableValuePaise: 0, outstandingClaimPaise: 50000 })
    const credit = await event(setup.returnId, { type: 'credit_note', amountPaise: 1 })
    expect(credit.status).toBe(409)
    expect(credit.body.error.code).toBe('CREDIT_EXCEEDS_CLAIM')

    // Rejection disposition moves returned -> disposed and never back to saleable.
    const disposition = await event(setup.returnId, { type: 'disposition', qtyBase: 4, note: 'Destroyed per rejection' })
    expect(disposition.status).toBe(200)
    expect(stateBalance(h, setup.lotId, 'returned')).toBe(6)
    expect(stateBalance(h, setup.lotId, 'disposed')).toBe(4)
    expect(saleableOf(h, setup.lotId)).toBe(0)
    const tooMuchDisposition = await event(setup.returnId, { type: 'disposition', qtyBase: 7 })
    expect(tooMuchDisposition.status).toBe(409)
    expect(tooMuchDisposition.body.error.code).toBe('INSUFFICIENT_RETURNED_STOCK')

    // Write off the rejected balance: claim settles, supplier payable is not reduced by a write-off.
    const writeOff = await event(setup.returnId, { type: 'write_off', amountPaise: 50000, note: 'Rejected stock written off' })
    expect(writeOff.status).toBe(200)
    expect(writeOff.body.status).toBe('settled')
    expect(writeOff.body.reconciliation).toMatchObject({ writtenOffPaise: 50000, settledValuePaise: 50000, outstandingClaimPaise: 0, creditedPaise: 0 })
    expect(supplierPayable(setup.supplierId)).toBe(50000)
    expect(supplierLedgerEntries(setup.supplierId)).toHaveLength(1)
    // The already-disposed remaining returned units can still be disposed after settlement (physical action only).
    const rest = await event(setup.returnId, { type: 'disposition', qtyBase: 6 })
    expect(rest.status).toBe(200)
    expect(stateBalance(h, setup.lotId, 'disposed')).toBe(10)
    expect(stateBalance(h, setup.lotId, 'returned')).toBe(0)
    expect(saleableOf(h, setup.lotId)).toBe(0)
  })
})
